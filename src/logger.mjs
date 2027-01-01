import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "./db.mjs";

const logsDir = path.join(DATA_DIR, "logs");
const logFile = path.join(logsDir, "events.jsonl");
const MAX_QUEUE_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

let pending = [];
let pendingBytes = 0;
let flushTimer = null;
let flushing = false;

const SENSITIVE_KEY_RE = /authorization|cookie|api[-_]?key|token|secret|password|prompt|skill_md|content|body|query|text$/i;

function redactValue(value, depth = 0) {
  if (depth > 4) return "[redacted]";
  if (typeof value === "string") {
    return value
      .replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]")
      .replace(/gh[pousr]_[A-Za-z0-9]{16,}/g, "[redacted]")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
      .replace(/([?&](?:api[_-]?key|access_token|token|key|secret|auth)=)[^&\s]+/gi, "$1[redacted]")
      .replace(/(Authorization["'\s:=]+)[^\s,"'}]+/gi, "$1[redacted]")
      .slice(0, 300);
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      out[k] = k !== "queryHash" && SENSITIVE_KEY_RE.test(k) ? "[redacted]" : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function redactFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (k !== "queryHash" && SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[redacted]";
      continue;
    }
    out[k] = redactValue(v);
  }
  return out;
}

async function flushQueue() {
  if (flushing || !pending.length) return;
  flushing = true;
  const batch = pending.join("");
  pending = [];
  pendingBytes = 0;
  try {
    await fsp.mkdir(logsDir, { recursive: true, mode: 0o700 });
    try {
      const st = await fsp.stat(logFile);
      if (st.size > MAX_FILE_BYTES) {
        const prev = logFile + ".1";
        await fsp.rm(prev, { force: true }).catch(() => {});
        await fsp.rename(logFile, prev).catch(() => {});
      }
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    await fsp.appendFile(logFile, batch, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging must never throw into request handling.
  } finally {
    flushing = false;
    if (pending.length && !flushTimer) {
      flushTimer = setTimeout(() => { flushTimer = null; flushQueue(); }, 200);
      flushTimer.unref?.();
    }
  }
}

// Non-blocking structured event log. Writes are batched on a timer via async fs APIs
// and redact secrets, tokens, prompts and raw bodies before touching disk.
export function logEvent(event, fields = {}) {
  const clean = redactFields(fields);
  const entry = { ts: new Date().toISOString(), event: String(event || "event").slice(0, 64), ...clean };
  try {
    const line = JSON.stringify(entry) + "\n";
    if (pendingBytes + line.length <= MAX_QUEUE_BYTES) {
      pending.push(line);
      pendingBytes += line.length;
      if (!flushTimer && !flushing) {
        flushTimer = setTimeout(() => { flushTimer = null; flushQueue(); }, 150);
        flushTimer.unref?.();
      }
    }
  } catch {}
  return entry;
}

export async function flushLogsNow() {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  await flushQueue();
}
