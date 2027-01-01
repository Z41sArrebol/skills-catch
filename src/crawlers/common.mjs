import { sleep } from "../env.mjs";

export function makeAbortError(message = "Operation aborted") {
  return Object.assign(new Error(message), { code: "ABORTED", name: "AbortError" });
}

export function isBotAuthor(author) {
  const a = String(author || "").toLowerCase().trim();
  if (!a) return false;
  return a.endsWith("[bot]") || /^(github-actions|renovate|dependabot|codecov|vercel|netlify|mergify|sonarqubecloud|claude|copilot)(\[bot\])?$/.test(a);
}

export function isAbortError(e, signal) {
  if (signal?.aborted) return true;
  if (!e) return false;
  if (e.name === "TimeoutError" || e.code === "ETIMEDOUT" || e.code === "SOURCE_TIMEOUT" || e.code === "UND_ERR_CONNECT_TIMEOUT" || /timed?\s*out/i.test(String(e.message || ""))) return false;
  if (e.code === "ABORTED") return true;
  if (e.name === "AbortError") return true;
  return /\boperation was aborted\b/i.test(String(e.message || ""));
}

export function tweetCreatedAt(id, raw) {
  if (raw) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const digits = String(id || "").replace(/^x:/, "");
  if (!/^\d{15,22}$/.test(digits)) return null;
  const ms = Number((BigInt(digits) >> 22n) + 1288834974657n);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw makeAbortError();
}

export async function sleepOrAbort(ms, signal) {
  throwIfAborted(signal);
  await sleep(ms, signal);
  throwIfAborted(signal);
}

export function errorKind(e) {
  if (!e) return "unknown";
  if (isAbortError(e)) return "aborted";
  const status = Number(e.status || (String(e.message || "").match(/HTTP\s+(\d{3})/i)?.[1] || 0));
  if (status === 429) return "http_429";
  if (status === 403) return "http_403";
  if (status >= 500 && status < 600) return "http_5xx";
  if (status >= 400 && status < 500) return `http_${status}`;
  const code = String(e.code || e.cause?.code || "");
  const msg = String(e.message || "");
  if (e.code === "SOURCE_TIMEOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT" || /timeout|timed out/i.test(msg)) return "timeout";
  if (/SyntaxError|JSON|parse/i.test(e.name + " " + msg) && !/fetch failed/i.test(msg)) return "parse";
  if (code || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|socket|network/i.test(msg)) return "network";
  return "error";
}

// 404/422 are per-resource misses, not source-wide outages.
export function isTransportFailure(e) {
  if (isAbortError(e)) return false;
  const k = errorKind(e);
  return k === "http_429" || k === "http_403" || k === "http_5xx" || k === "timeout" || k === "network";
}

export function reportFailure(onLog, scope, label, e, signal) {
  if (isAbortError(e, signal)) throw (e?.code === "ABORTED" ? e : makeAbortError());
  const kind = errorKind(e);
  onLog?.(`${scope} failed [${kind}] ${label}: ${String(e?.message || e).slice(0, 160)}`);
  return kind;
}

export class SourceRequestTracker {
  constructor(sourceName) {
    this.sourceName = sourceName;
    this.transportAttempts = 0;
    this.transportFailures = 0;
    this.transportSuccesses = 0;
    this.lastTransportError = null;
    this.failureKinds = new Map();
  }

  ok() {
    this.transportAttempts++;
    this.transportSuccesses++;
  }

  fail(e) {
    if (isAbortError(e)) return;
    if (!isTransportFailure(e)) return;
    this.transportAttempts++;
    this.transportFailures++;
    this.lastTransportError = e;
    const kind = errorKind(e);
    this.failureKinds.set(kind, (this.failureKinds.get(kind) || 0) + 1);
  }

  summary() {
    if (!this.failureKinds.size) return "";
    return [...this.failureKinds.entries()].map(([k, n]) => `${k}:${n}`).join(", ");
  }

  throwIfAllFailed() {
    if (this.transportAttempts >= 1 && this.transportFailures === this.transportAttempts && this.transportSuccesses === 0) {
      const err = this.lastTransportError || new Error(`${this.sourceName} all requests failed`);
      throw Object.assign(new Error(`${this.sourceName} unreachable (${this.summary()}): ${err.message}`), {
        code: err.code || "SOURCE_UNREACHABLE",
        status: err.status,
      });
    }
  }
}
