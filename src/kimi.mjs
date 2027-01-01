import { config, httpRequest, sleep } from "./env.mjs";
import { reserveLlmBudget, settleLlmTokenReservation, refundLlmHttpReservation, peekReceipt, reserveReceipt, releaseReceiptHold, settleReceiptDispatch, rejectReceiptOutput } from "./db.mjs";
import crypto from "node:crypto";

export class LlmError extends Error {
  constructor(message, code = "LLM_ERROR", { retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

class UnusableOutputError extends LlmError {
  constructor(message, rawContent) {
    super(message, "UNUSABLE_OUTPUT", { retryable: true });
    this.rawContent = rawContent;
  }
}

const circuits = {
  crawl: { openUntil: 0, reason: "" },
  search: { openUntil: 0, reason: "" },
};

export function getLaneCircuitState(laneName = "crawl") {
  const c = circuits[laneName] || circuits.crawl;
  return { open: c.openUntil > Date.now(), reason: c.openUntil > Date.now() ? c.reason : "", openUntil: c.openUntil > Date.now() ? c.openUntil : null };
}

// Non-content model outages must pause queued work rather than consuming task attempts.
const MODEL_PAUSE_CODES = new Set([
  "CIRCUIT_OPEN", "BUDGET_EXCEEDED", "QUEUE_FULL", "QUEUE_TIMEOUT",
  "NO_KEY", "HTTP_429_QUOTA", "HTTP_401_REFUSED", "HTTP_402_REFUSED", "HTTP_403_REFUSED",
]);

export function isModelPauseError(err) {
  if (!err) return false;
  return MODEL_PAUSE_CODES.has(err.code) || err.circuitTrip === true;
}

function tripCircuit(lane, reason, durationMs = 5 * 60_000) {
  const c = circuits[lane] || circuits.crawl;
  c.openUntil = Date.now() + durationMs;
  c.reason = reason;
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
  if (status === 429 && /insufficient|balance|credit|spend_limit|organization_usage_limit|credit_balance_exhausted/i.test(combined)) {
    return { code: "HTTP_429_QUOTA", retryable: false, circuitTrip: true };
  }
  if (status === 401 || status === 402 || status === 403 || /insufficient|balance|quota_exceeded|spend_limit|usage_limit|credit/i.test(combined)) {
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
    return Promise.reject(new LlmError("AI service busy", "QUEUE_FULL", { retryable: true }));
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
      reject(new LlmError("AI queue timeout", "QUEUE_TIMEOUT", { retryable: true }));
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

class UnknownOutcomeError extends LlmError {
  constructor(message = "Model request outcome unknown after dispatch") {
    super(message, "TIMEOUT_UNKNOWN");
  }
}

async function sendHttpOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort, signal, laneName, jsonMode }) {
  if (signal?.aborted) throw makeAbortError();
  // Budget is enforced on BOTH per-lane HTTP attempts and a shared global HTTP + token pool
  // so public AI search can never spend the crawler's budget and vice versa.
  const budgetLane = laneName === "search" ? "search" : "crawl";
  const budgetLimit = budgetLane === "search"
    ? config.searchLlmDailyBudget
    : config.crawlLlmDailyBudget;
  const globalHttpLimit = config.llmGlobalDailyHttpBudget;
  const globalTokenLimit = config.llmGlobalDailyTokenBudget;
  // Conservative pre-dispatch token estimate: prompt characters (CJK-heavy -> ~1 token per 1.2 chars)
  // plus maxTokens completion reservation; settled upward against provider usage if reported.
  const promptChars = String(systemPrompt || "").length + String(userPrompt || "").length;
  const estimatedTokens = Math.min(160000, Math.ceil(promptChars / 1.5) + Math.min(maxTokens || 4000, 16000));
  const budgetRes = reserveLlmBudget({
    lane: budgetLane, maxCalls: budgetLimit, globalMaxHttp: globalHttpLimit,
    estimatedTokens, globalMaxTokens: globalTokenLimit,
  });
  if (!budgetRes.ok) {
    tripCircuit(laneName, "budget_exceeded", 10 * 60_000);
    throw new LlmError("Daily LLM budget exceeded", "BUDGET_EXCEEDED");
  }
  if (signal?.aborted) {
    settleLlmTokenReservation(budgetRes, 0);
    refundLlmHttpReservation(budgetLane);
    throw makeAbortError();
  }
  const timeoutController = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => timeoutController.abort(), timeoutMs) : null;
  const combinedSignal = signal
    ? (AbortSignal.any ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal)
    : timeoutController.signal;

  let res;
  try {
    res = await httpRequest(`${config.kimiBaseUrl}/chat/completions`, {
      proxy: false,
      timeoutMs: 0,
      signal: combinedSignal,
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${laneName === "search" && config.kimiSearchApiKey ? config.kimiSearchApiKey : config.kimiApiKey}`,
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
    const text = await res.text();
    if (!res.ok) {
      const cls = classifyHttpFailure(res.status, text);
      if (cls.circuitTrip) tripCircuit(laneName, "provider_refused");
      throw new LlmError(`Kimi HTTP ${res.status}`, cls.code, { retryable: cls.retryable });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new UnknownOutcomeError("Provider returned non-JSON HTTP 200 body");
    }
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new UnusableOutputError("Kimi returned empty content", text.slice(0, 2000));
    }
    if (Number.isFinite(Number(data.usage?.total_tokens))) {
      settleLlmTokenReservation(budgetRes, Number(data.usage.total_tokens));
    }
    return content;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (signal?.aborted) throw makeAbortError();
    if (timeoutController.signal.aborted || e.name === "TimeoutError" || e.name === "AbortError") {
      throw new UnknownOutcomeError();
    }
    const causeCode = String(e.cause?.code || e.code || "");
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(causeCode)) {
      throw new LlmError("Model connection failed before dispatch", "CONNECT_FAILED", { retryable: true });
    }
    throw new UnknownOutcomeError("Connection reset or closed during model request");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const inflightLocal = new Map();
const LOCAL_HOLD_CODES = new Set([
  "USER_QUOTA_EXCEEDED", "ABORTED", "BUDGET_EXCEEDED",
  "QUEUE_FULL", "QUEUE_TIMEOUT", "CIRCUIT_OPEN", "CONNECT_FAILED",
]);

const API_PROTOCOL = "openai-chat-completions-v1";

function normalizeBaseUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return String(url || "").replace(/\/+$/, "").toLowerCase();
  }
}

export function logicalReceiptKey({ lane, maxTokens, reasoningEffort, systemPrompt, identity }) {
  return crypto.createHash("sha256")
    .update(JSON.stringify([API_PROTOCOL, normalizeBaseUrl(config.kimiBaseUrl), lane, config.kimiModel, maxTokens, reasoningEffort, identity || "", systemPrompt]))
    .digest("hex");
}

async function runWithReceipt({ receiptKey, lane, timeoutMs, maxTokens, reasoningEffort, signal, jsonMode, sysForSend, userForSend, allowRetry, beforeDispatch }) {
  const peek = peekReceipt(receiptKey);
  if (peek?.kind === "received") return { content: peek.content, reused: true };
  if (peek?.kind === "inflight") {
    throw new LlmError("Identical model request already in flight", "RECEIPT_BUSY", { retryable: true });
  }
  if (peek?.kind === "unknown") {
    throw new LlmError("Previous identical request outcome is unknown; not auto-resent to avoid double billing", "RECEIPT_UNKNOWN");
  }

  const release = await acquireLane(lane, signal);
  try {
    const reservation = reserveReceipt(receiptKey, lane, config.kimiModel, { allowRetry });
    if (reservation.kind === "received") return { content: reservation.content, reused: true };
    if (reservation.kind === "inflight") {
      throw new LlmError("Identical model request already in flight", "RECEIPT_BUSY", { retryable: true });
    }
    if (reservation.kind === "unknown") {
      throw new LlmError("Previous identical request outcome is unknown; not auto-resent to avoid double billing", "RECEIPT_UNKNOWN");
    }
    if (reservation.kind !== "send") {
      throw new LlmError("Previous request was refused", reservation.code || "LLM_ERROR", { retryable: reservation.retryable === true });
    }

    try {
      if (typeof beforeDispatch === "function" && beforeDispatch() === false) {
        releaseReceiptHold(receiptKey, reservation.attempt);
        throw new LlmError("Per-user AI daily quota exhausted", "USER_QUOTA_EXCEEDED", { retryable: false });
      }
      const content = await sendHttpOnce(sysForSend, userForSend, { timeoutMs, maxTokens, reasoningEffort, signal, laneName: lane, jsonMode });
      settleReceiptDispatch(receiptKey, reservation.attempt, "received", { content });
      return { content, reused: false };
    } catch (e) {
      if (e instanceof UnusableOutputError) {
        settleReceiptDispatch(receiptKey, reservation.attempt, "received", { content: e.rawContent || e.message });
        rejectReceiptOutput(receiptKey, "UNUSABLE_OUTPUT");
      } else if (LOCAL_HOLD_CODES.has(e.code)) {
        releaseReceiptHold(receiptKey, reservation.attempt);
      } else if (e.code === "TIMEOUT_UNKNOWN") {
        settleReceiptDispatch(receiptKey, reservation.attempt, "unknown", { code: e.code });
      } else if (e.retryable === false && e.code?.startsWith("HTTP_")) {
        // Provider/account refusal (401/402/403/quota): circuit breaker handles lane protection.
        releaseReceiptHold(receiptKey, reservation.attempt);
      } else {
        settleReceiptDispatch(receiptKey, reservation.attempt, "failed", {
          code: e.code || "LLM_ERROR",
          retryable: e.retryable !== false,
        });
      }
      throw e;
    }
  } finally {
    release();
  }
}

function sharedExecution(key, fn) {
  const existing = inflightLocal.get(key);
  if (existing) return existing;
  const p = fn().finally(() => {
    if (inflightLocal.get(key) === p) inflightLocal.delete(key);
  });
  inflightLocal.set(key, p);
  return p;
}

export async function chatText(systemPrompt, userPrompt, opts = {}) {
  const keyForLane = opts.lane === "search" ? (config.kimiSearchApiKey || config.kimiApiKey) : config.kimiApiKey;
  if (!keyForLane) throw new LlmError("KIMI_API_KEY is not configured", "NO_KEY");
  const {
    timeoutMs = 60000,
    maxTokens = 4000,
    reasoningEffort = "low",
    lane = "crawl",
    signal,
    maxRetries,
    jsonMode = false,
  } = opts;
  const useReceipt = opts.receipt !== false;
  const retries = maxRetries ?? (lane === "search" ? 0 : 2);
  const maxAttempts = retries + 1;
  const breaker = circuits[lane] || circuits.crawl;
  const receiptKey = logicalReceiptKey({ lane, maxTokens, reasoningEffort, systemPrompt: systemPrompt + (jsonMode ? "|json" : ""), identity: userPrompt + "|" + (opts.identity || "") });
  if (useReceipt) {
    const cached = peekReceipt(receiptKey);
    if (cached?.kind === "received") return cached.content;
  }
  if (breaker.openUntil > Date.now()) throw new LlmError("Model circuit open", "CIRCUIT_OPEN");

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw makeAbortError();
    try {
      if (!useReceipt) {
        const release = await acquireLane(lane, signal);
        try {
          if (typeof opts.beforeDispatch === "function" && opts.beforeDispatch() === false) {
            throw new LlmError("Per-user AI daily quota exhausted", "USER_QUOTA_EXCEEDED", { retryable: false });
          }
          return await sendHttpOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort, signal, laneName: lane, jsonMode });
        } finally {
          release();
        }
      }
      const res = await sharedExecution(`${receiptKey}|r${attempt}`, () => runWithReceipt({
        receiptKey, lane, timeoutMs, maxTokens, reasoningEffort, signal, jsonMode,
        sysForSend: systemPrompt, userForSend: userPrompt, allowRetry: attempt > 0,
        beforeDispatch: opts.beforeDispatch,
      }));
      return res.content;
    } catch (e) {
      const code = e.code || "";
      const canRetry = e.retryable === true || code === "CONNECT_FAILED" || code === "HTTP_429" || (code.startsWith("HTTP_5") && e.retryable !== false);
      if (!canRetry || attempt === maxAttempts - 1 || signal?.aborted) throw e;
      await new Promise((resolve) => {
        const timer = setTimeout(done, 800 * Math.pow(2, attempt));
        function done() {
          if (signal) signal.removeEventListener("abort", done);
          clearTimeout(timer);
          resolve();
        }
        if (signal) signal.addEventListener("abort", done, { once: true });
      });
    }
  }
  throw new LlmError("Model request failed", "LLM_ERROR");
}

export async function chatJson(systemPrompt, userPrompt, opts = {}) {
  const lane = opts.lane || "crawl";
  const { maxTokens = 4000, timeoutMs = 60000, reasoningEffort = "low", signal, jsonMode = false } = opts;
  const maxAttempts = opts.maxAttempts ?? (lane === "search" ? 2 : 4);
  const useReceipt = opts.receipt !== false;
  const fullSystem = systemPrompt + "\n严格只输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或任何解释文字。";
  const receiptKey = logicalReceiptKey({
    lane, maxTokens, reasoningEffort,
    systemPrompt: fullSystem + (jsonMode ? "|json" : ""),
    identity: userPrompt + "|json|" + (opts.identity || ""),
  });

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw makeAbortError();
    if (useReceipt) {
      const cached = peekReceipt(receiptKey);
      if (cached?.kind === "received") {
        try {
          return parseJsonLoose(cached.content);
        } catch {
          rejectReceiptOutput(receiptKey, "UNUSABLE_JSON");
        }
      }
    }
    const breaker = circuits[lane] || circuits.crawl;
    if (breaker.openUntil > Date.now()) throw new LlmError("Model circuit open", "CIRCUIT_OPEN");

    try {
      const effectiveSys = attempt > 0
        ? fullSystem + "\n上次输出无法解析，这次请只输出紧凑的合法 JSON。"
        : fullSystem;
      const call = useReceipt ? () => runWithReceipt({
        receiptKey, lane, timeoutMs, maxTokens, reasoningEffort, signal, jsonMode,
        sysForSend: effectiveSys,
        userForSend: userPrompt,
        allowRetry: attempt > 0,
        beforeDispatch: opts.beforeDispatch,
      }) : (async () => {
        const release = await acquireLane(lane, signal);
        try {
          if (typeof opts.beforeDispatch === "function" && opts.beforeDispatch() === false) {
            throw new LlmError("Per-user AI daily quota exhausted", "USER_QUOTA_EXCEEDED", { retryable: false });
          }
          const content = await sendHttpOnce(effectiveSys, userPrompt, { timeoutMs, maxTokens, reasoningEffort, signal, laneName: lane, jsonMode });
          return { content };
        } finally {
          release();
        }
      });
      const sharedKey = opts.beforeDispatch ? `${receiptKey}|q:${opts.quotaIdentity || "anon"}|j${attempt}` : `${receiptKey}|j${attempt}`;
      const { content } = useReceipt ? await sharedExecution(sharedKey, call) : await call();
      try {
        return parseJsonLoose(content);
      } catch (parseErr) {
        if (useReceipt) rejectReceiptOutput(receiptKey, "UNUSABLE_JSON");
        lastErr = new LlmError("Model returned invalid JSON", "UNUSABLE_OUTPUT", { retryable: true });
      }
    } catch (e) {
      lastErr = e;
      const stopNow = [
        "ABORTED", "BUDGET_EXCEEDED", "QUEUE_FULL", "QUEUE_TIMEOUT", "NO_KEY", "CIRCUIT_OPEN",
        "RECEIPT_UNKNOWN", "RECEIPT_BUSY", "USER_QUOTA_EXCEEDED",
      ].includes(e.code) || (e.retryable === false);
      if (stopNow) throw e;
    }
    if (attempt + 1 < maxAttempts && !signal?.aborted) {
      await sleep(400, signal);
    }
  }
  throw lastErr || new LlmError("Model JSON request failed", "LLM_ERROR");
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
