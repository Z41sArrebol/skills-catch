import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";

export function consumeLlmBudget(lane, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT INTO llm_usage (day, calls) VALUES (?, 0) ON CONFLICT(day) DO NOTHING").run(day + ":" + lane);
  const info = db.prepare("UPDATE llm_usage SET calls = calls + 1 WHERE day = ? AND calls < ?").run(day + ":" + lane, maxCalls);
  return info.changes > 0;
}

export function consumeDailyQuota(scope, identity, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${scope}:${identity}`;
  db.prepare("INSERT INTO daily_counters (day_key, count) VALUES (?, 0) ON CONFLICT(day_key) DO NOTHING").run(key);
  const info = db.prepare("UPDATE daily_counters SET count = count + 1 WHERE day_key = ? AND count < ?").run(key, maxCalls);
  return info.changes > 0;
}

export function consumeRateLimitBucket(key, capacity, refillPerSec, now = Date.now()) {
  return inTransaction(() => {
    const row = db.prepare("SELECT tokens, updated_at FROM rate_limit_buckets WHERE key = ?").get(key);
    let tokens = capacity;
    let last = now;
    if (row) {
      tokens = Math.min(capacity, row.tokens + ((now - row.updated_at) / 1000) * refillPerSec);
    }
    if (tokens < 1) {
      db.prepare(`
        INSERT INTO rate_limit_buckets (key, tokens, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at
      `).run(key, tokens, now);
      return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - tokens) / refillPerSec)) };
    }
    tokens -= 1;
    db.prepare(`
      INSERT INTO rate_limit_buckets (key, tokens, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at
    `).run(key, tokens, now);
    return { ok: true, remaining: Math.floor(tokens) };
  });
}

const RECEIPT_STALE_MS = 10 * 60 * 1000;
const RECEIPT_AUTO_RELEASE_MS = 30 * 60 * 1000;
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function settlePendingAsUnknown(receiptKey, now, note) {
  db.prepare(`
    UPDATE llm_receipt_attempts SET status = 'unknown', error_code = ?, finished_at = ?
    WHERE receipt_key = ? AND status = 'pending'
  `).run(note, now, receiptKey);
  db.prepare(`
    UPDATE llm_receipts SET status = 'unknown', error_code = ?, retryable = 0, updated_at = ?
    WHERE receipt_key = ? AND status = 'pending'
  `).run(note, now, receiptKey);
}

export function markStaleReceipts(now = Date.now()) {
  const stale = db.prepare("SELECT receipt_key FROM llm_receipts WHERE status = 'pending' AND updated_at < ?")
    .all(now - RECEIPT_STALE_MS);
  for (const r of stale) settlePendingAsUnknown(r.receipt_key, now, "stale_pending");
  return stale.length;
}

export function peekReceipt(receiptKey) {
  const r = db.prepare("SELECT * FROM llm_receipts WHERE receipt_key = ?").get(receiptKey);
  if (!r) return null;
  const now = Date.now();
  if (r.status === "received") return { kind: "received", content: r.content };
  if (r.status === "pending") {
    if (now - r.updated_at < RECEIPT_STALE_MS) return { kind: "inflight" };
    settlePendingAsUnknown(receiptKey, now, "stale_pending");
    return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
  }
  if (r.status === "unknown") {
    if (!r.auto_released && now - r.updated_at >= RECEIPT_AUTO_RELEASE_MS) {
      return { kind: "auto_release", attempts: r.attempts };
    }
    return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
  }
  return { kind: "retryable_error", retryable: !!r.retryable, code: r.error_code, autoReleased: !!r.auto_released };
}

export function reserveReceipt(receiptKey, lane, model, { allowRetry = true } = {}) {
  return inTransaction(() => {
    const now = Date.now();
    const r = db.prepare("SELECT * FROM llm_receipts WHERE receipt_key = ?").get(receiptKey);
    if (r) {
      if (r.status === "received") return { kind: "received", content: r.content };
      if (r.status === "pending") {
        if (now - r.updated_at < RECEIPT_STALE_MS) return { kind: "inflight" };
        settlePendingAsUnknown(receiptKey, now, "stale_pending");
        return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
      }
      if (r.status === "unknown") {
        const canAutoRelease = !r.auto_released && now - r.updated_at >= RECEIPT_AUTO_RELEASE_MS;
        if (!canAutoRelease) return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
      } else if (!allowRetry) {
        return { kind: "retryable_error", code: r.error_code || "LLM_ERROR" };
      }
      const nextAttempt = (r.attempts || 0) + 1;
      const autoReleased = r.status === "unknown" ? 1 : (r.auto_released || 0);
      db.prepare(`
        UPDATE llm_receipts SET status = 'pending', error_code = '', retryable = 1, auto_released = ?,
          attempts = ?, updated_at = ? WHERE receipt_key = ?
      `).run(autoReleased, nextAttempt, now, receiptKey);
      db.prepare(`
        INSERT INTO llm_receipt_attempts (receipt_key, attempt, lane, model, status, started_at)
        VALUES (?, ?, ?, ?, 'pending', ?)
      `).run(receiptKey, nextAttempt, lane, model, now);
      return { kind: "send", attempt: nextAttempt, autoReleased };
    }
    db.prepare(`
      INSERT INTO llm_receipts (receipt_key, lane, model, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 1, ?, ?)
    `).run(receiptKey, lane, model, now, now);
    db.prepare(`
      INSERT INTO llm_receipt_attempts (receipt_key, attempt, lane, model, status, started_at)
      VALUES (?, 1, ?, ?, 'pending', ?)
    `).run(receiptKey, lane, model, now);
    return { kind: "send", attempt: 1, autoReleased: false };
  }, { immediate: true });
}

export function settleReceiptDispatch(receiptKey, attempt, kind, { content = "", code = "", retryable = false } = {}) {
  const now = Date.now();
  inTransaction(() => {
    if (kind === "received") {
      db.prepare(`
        UPDATE llm_receipts SET status = 'received', content = ?, error_code = '', retryable = 1, updated_at = ?
        WHERE receipt_key = ?
      `).run(content, now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'received', finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(now, receiptKey, attempt);
    } else if (kind === "unknown") {
      db.prepare(`
        UPDATE llm_receipts SET status = 'unknown', error_code = ?, retryable = 0, updated_at = ?
        WHERE receipt_key = ?
      `).run(code || "TIMEOUT_UNKNOWN", now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'unknown', error_code = ?, finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(code || "TIMEOUT_UNKNOWN", now, receiptKey, attempt);
    } else {
      db.prepare(`
        UPDATE llm_receipts SET status = 'failed', error_code = ?, retryable = ?, updated_at = ?
        WHERE receipt_key = ?
      `).run(code || "LLM_ERROR", retryable ? 1 : 0, now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'failed', error_code = ?, finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(code || "LLM_ERROR", now, receiptKey, attempt);
    }
    db.prepare("DELETE FROM llm_receipts WHERE updated_at < ?").run(now - RECEIPT_TTL_MS);
  });
}

export function rejectReceiptOutput(receiptKey, code = "UNUSABLE_OUTPUT") {
  const now = Date.now();
  db.prepare(`
    UPDATE llm_receipts SET status = 'failed', error_code = ?, retryable = 1, updated_at = ?
    WHERE receipt_key = ? AND status = 'received'
  `).run(code, now, receiptKey);
  db.prepare(`
    UPDATE llm_receipt_attempts SET status = 'unusable', error_code = ?
    WHERE receipt_key = ? AND status = 'received'
  `).run(code, receiptKey);
}
