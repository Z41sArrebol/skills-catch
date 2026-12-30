import { config, httpRequest } from "./env.mjs";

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
    const repaired = s.replace(/,\s*([}\]])/g, "$1");
    return JSON.parse(repaired);
  }
}

export async function chatText(systemPrompt, userPrompt, opts = {}) {
  if (!config.kimiApiKey) throw new Error("KIMI_API_KEY is not configured");
  const { timeoutMs = 60000, maxTokens = 4000, reasoningEffort = "low" } = opts;
  await acquireSlot();
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await chatOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort });
      } catch (e) {
        lastErr = e;
        const retryable = /HTTP 429|HTTP 5\d\d|timeout|fetch failed|empty content/i.test(e.message);
        if (!retryable || attempt === 3) throw e;
        await new Promise((r) => setTimeout(r, 3000 * Math.pow(2, attempt)));
      }
    }
    throw lastErr;
  } finally {
    releaseSlot();
  }
}

const MAX_CONCURRENCY = Number(process.env.KIMI_CONCURRENCY || 3);
let activeSlots = 0;
const slotQueue = [];

function acquireSlot() {
  if (activeSlots < MAX_CONCURRENCY) {
    activeSlots++;
    return Promise.resolve();
  }
  return new Promise((resolve) => slotQueue.push(resolve)).then(() => {
    activeSlots++;
  });
}

function releaseSlot() {
  activeSlots = Math.max(0, activeSlots - 1);
  const next = slotQueue.shift();
  if (next) next();
}

async function chatOnce(systemPrompt, userPrompt, { timeoutMs, maxTokens, reasoningEffort }) {
  const res = await httpRequest(`${config.kimiBaseUrl}/chat/completions`, {
    proxy: false,
    timeoutMs,
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.kimiApiKey}`,
    },
    body: JSON.stringify({
      model: config.kimiModel,
      reasoning_effort: reasoningEffort,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      max_tokens: maxTokens,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Kimi HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("Kimi returned empty content");
  return content;
}

export async function chatJson(systemPrompt, userPrompt, opts = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await chatText(
        systemPrompt + "\n严格只输出一个合法 JSON 对象，不要输出 Markdown 代码围栏或任何解释文字。",
        userPrompt + (attempt > 0 ? "\n\n注意：上次输出无法解析，请只输出紧凑的合法 JSON。" : ""),
        opts
      );
      return parseJsonLoose(raw);
    } catch (e) {
      lastErr = e;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1200));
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
