import { config, httpRequest } from "./env.mjs";
import { consumeLlmBudget } from "./db.mjs";

export class LlmError extends Error {
  constructor(message, code = "LLM_ERROR") {
    super(message);
    this.code = code;
  }
}

const circuits = {
  crawl: { openUntil: 0, reason: "" },
  search: { openUntil: 0, reason: "" },
};

function tripCircuit(lane, reason, durationMs = 5 * 60_000) {
  const c = circuits[lane] || circuits.crawl;
  c.openUntil = Date.now() + durationMs;
  c.reason = reason;
}

export function getCircuitState() {
  const now = Date.now();
  const out = {};
  for (const [k, v] of Object.entries(circuits)) out[k] = v.openUntil > now ? { open: true, reason: v.reason, retryAfterSec: Math.ceil((v.openUntil - now) / 1000) } : { open: false };
  return out;
}

function classifyHttpFailure(status, bodyText) {
  let code = "";
  let msg = "";
  try {
    const j = JSON.parse(bodyText || "{}");
    code = String(j?.error?.code || j?.error?.type || "");
    msg = String(j?.error?.message || "");
  } catch {}
  const combined = `${code} ${msg}`;
  if (status === 401 || status === 402 || status === 403 || /insufficient|balance|quota_exceeded|spend_limit|usage_limit|credit/i.test(combined)) {
    if (status === 429 && !/insufficient|balance|credit|spend_limit|organization_usage_limit/i.test(combined)) {
      return { code: "HTTP_429", retryable: true, circuitTrip: false };
    }
    return { code: `HTTP_${status}_REFUSED`, retryable: false, circuitTrip: true };
  }
  if (status === 429 || status >= 500) return { code: `HTTP_${status}`, retryable: true, circuitTrip: false };
  return { code: `HTTP_${status}`, retryable: false, circuitTrip: false };
}

export class RefusedError extends LlmError {}

export function escapeControlCharsInStrings(json) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of json) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (ch < " ") {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

export function parseJsonLoose(text) {
  if (!text) throw new Error("Empty model response");
  let s = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    const a = s.indexOf("[");
    const b = s.lastIndexOf("]");
    if (a !== -1 && b > a) s = s.slice(a, b + 1);
    else throw new Error("No JSON object in model response");
  } else {
    s = s.slice(start, end + 1);
  }
  try {
    return JSON.parse(s);
  } catch {
    const escaped = escapeControlCharsInStrings(s);
    try {
      return JSON.parse(escaped);
    } catch {
      return JSON.parse(escaped.replace(/,\s*([}\]])/g, "$1"));
    }
  }
}

const LANES = {
  crawl: {
    concurrency: Number(process.env.KIMI_CONCURRENCY || 3),
    maxQueue: 200,
    queueTimeoutMs: 120000,
    active: 0,
    queue: [],
  },
  search: {
    concurrency: Number(process.env.KIMI_SEARCH_CONCURRENCY || 2),
    maxQueue: Number(process.env.KIMI_SEARCH_MAX_QUEUE || 8),
    queueTimeoutMs: Number(process.env.KIMI_SEARCH_QUEUE_TIMEOUT_MS || 5000),
    active: 0,
    queue: [],
  },
};

function acquireLane(laneName, signal) {
  const lane = LANES[laneName] || LANES.crawl;
  if (signal?.aborted) return Promise.reject(new LlmError("Request aborted", "ABORTED"));
  if (lane.active < lane.concurrency) {
    lane.active++;
    return Promise.resolve(() => releaseLane(lane));
  }
  if (lane.queue.length >= lane.maxQueue) {
    return Promise.reject(new LlmError("AI service busy", "QUEUE_FULL"));
  }
  return new Promise((resolve, reject) => {
    const entry = { grant: null, timer: null, onAbort: null };
    const cleanup = () => {
      clearTimeout(entry.timer);
      if (signal) signal.removeEventListener("abort", entry.onAbort);
      const idx = lane.queue.indexOf(entry);
      if (idx !== -1) lane.queue.splice(idx, 1);
    };
    entry.grant = () => {
      cleanup();
      lane.active++;
      resolve(() => releaseLane(lane));
    };
    entry.timer = setTimeout(() => {
      cleanup();
      reject(new LlmError("AI queue timeout", "QUEUE_TIMEOUT"));
    }, lane.queueTimeoutMs);
    entry.onAbort = () => {
      cleanup();
      reject(new LlmError("Request aborted", "ABORTED"));
    };
    if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
    lane.queue.push(entry);
  });
}

function releaseLane(lane) {
  lane.active = Math.max(0, lane.active - 1);
  const next = lane.queue.shift();
  if (next) next.grant();
}

function makeAbortError() {
  return new LlmError("Request aborted", "ABORTED");
}

class TimeoutAfterDispatchError extends LlmError {
  constructor() {
    super("Model request timed out after dispatch", "TIMEOUT_UNKNOWN");
  }
}

async function chatOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort, signal, laneName, jsonMode = false }) {
  if (signal?.aborted) throw makeAbortError();
  const budgetLimit = laneName === "search"
    ? config.searchLlmDailyBudget
    : Number(process.env.CRAWL_LLM_DAILY_BUDGET || 20000);
  if (!consumeLlmBudget(laneName, budgetLimit)) {
    tripCircuit(laneName, "budget_exceeded");
    throw new LlmError("Daily LLM budget exceeded", "BUDGET_EXCEEDED");
  }

  const timeoutController = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => timeoutController.abort(), timeoutMs) : null;
  const combinedSignal = signal
    ? (AbortSignal.any ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal)
    : (signal || timeoutController.signal);

  let res;
  try {
    res = await httpRequest(`${config.kimiBaseUrl}/chat/completions`, {
      proxy: false,
      signal: combinedSignal,
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.kimiApiKey}`,
      },
      body: JSON.stringify({
        model: config.kimiModel,
        reasoning_effort: reasoningEffort,
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: maxTokens,
      }),
    });
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (signal?.aborted) throw makeAbortError();
    if (timeoutController.signal.aborted || e.name === "TimeoutError" || e.name === "AbortError") {
      throw new TimeoutAfterDispatchError();
    }
    throw new LlmError("Model connection failed", "CONNECT_FAILED");
  }
  try {
    const text = await res.text();
    if (timer) clearTimeout(timer);
    if (!res.ok) {
      const cls = classifyHttpFailure(res.status, text);
      if (cls.circuitTrip) tripCircuit(laneName, "provider_refused");
      const err = new LlmError(`Kimi HTTP ${res.status}`, cls.code);
      err.retryable = cls.retryable;
      throw err;
    }
    const data = JSON.parse(text);
    const content = data.choices?.[0]?.message?.content;
    if (!content) throw new LlmError("Kimi returned empty content", "EMPTY_CONTENT");
    return content;
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (e instanceof LlmError) throw e;
    throw new LlmError("Model response parse error", "UNUSABLE_OUTPUT");
  }
}

export async function chatText(systemPrompt, userPrompt, opts = {}) {
  if (!config.kimiApiKey) throw new LlmError("KIMI_API_KEY is not configured", "NO_KEY");
  const {
    timeoutMs = 60000,
    maxTokens = 4000,
    reasoningEffort = "low",
    lane = "crawl",
    signal,
    maxRetries,
  } = opts;
  const retries = maxRetries ?? (lane === "search" ? 1 : 3);
  const maxAttempts = retries + 1;
  const breaker = circuits[lane] || circuits.crawl;
  if (breaker.openUntil > Date.now()) {
    throw new LlmError("Model circuit open", "CIRCUIT_OPEN");
  }
  const release = await acquireLane(lane, signal);
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) throw makeAbortError();
      try {
        return await chatOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort, signal, laneName: lane, jsonMode: opts.jsonMode === true });
      } catch (e) {
        lastErr = e;
        const code = e.code || "";
        const retryable = e.retryable === true || code === "CONNECT_FAILED" || code === "EMPTY_CONTENT";
        if (!retryable || attempt === maxAttempts - 1 || signal?.aborted) throw e;
        await new Promise((r) => {
          const timer = setTimeout(done, 800 * Math.pow(2, attempt));
          function done() {
            if (signal) signal.removeEventListener("abort", done);
            clearTimeout(timer);
            r();
          }
          if (signal) signal.addEventListener("abort", done, { once: true });
        });
      }
    }
    throw lastErr;
  } finally {
    release();
  }
}

export async function chatJson(systemPrompt, userPrompt, opts = {}) {
  const lane = opts.lane || "crawl";
  const { maxTokens = 4000, timeoutMs = 60000, reasoningEffort = "low", signal, jsonMode = false } = opts;
  const maxAttempts = opts.maxAttempts ?? (lane === "search" ? 2 : 4);
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw makeAbortError();
    const breaker = circuits[lane] || circuits.crawl;
    if (breaker.openUntil > Date.now()) throw new LlmError("Model circuit open", "CIRCUIT_OPEN");
    try {
      const raw = await chatText(
        systemPrompt + "\n严格只输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或任何解释文字。",
        userPrompt + (attempt > 0 ? "\n\n注意：上次输出无法解析，请只输出紧凑的合法 JSON。" : ""),
        { maxTokens, timeoutMs, reasoningEffort, lane, signal, maxRetries: 0, jsonMode }
      );
      return parseJsonLoose(raw);
    } catch (e) {
      lastErr = e;
      const stopNow = ["ABORTED", "BUDGET_EXCEEDED", "QUEUE_FULL", "QUEUE_TIMEOUT", "NO_KEY", "CIRCUIT_OPEN", "TIMEOUT_UNKNOWN"].includes(e.code) || (e.retryable === false);
      if (stopNow) throw e;
      if (attempt + 1 < maxAttempts && !(signal?.aborted)) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  throw lastErr;
}

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}
