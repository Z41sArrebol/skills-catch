import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";

export function consumeLlmBudget(lane, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT INTO llm_usage (day, calls) VALUES (?, 0) ON CONFLICT(day) DO NOTHING").run(day + ":" + lane);
  const info = db.prepare("UPDATE llm_usage SET calls = calls + 1 WHERE day = ? AND calls < ?").run(day + ":" + lane, maxCalls);
  return info.changes > 0;
}

// Atomically check lane, global shared HTTP-attempt budget and estimated token budget,
// then reserve all three in one transaction so search and crawl cannot overspend
// independently of each other. Returns a reservation object for settlement/refund.
export function reserveLlmBudget({ lane, maxCalls, globalMaxHttp, estimatedTokens = 0, globalMaxTokens }) {
  const day = new Date().toISOString().slice(0, 10);
  return inTransaction(() => {
    const readLane = (k) => db.prepare("SELECT COALESCE(calls, 0) AS c, COALESCE(tokens, 0) AS t FROM llm_usage WHERE day = ?").get(`${day}:${k}`) || { c: 0, t: 0 };
    const laneRow = readLane(lane);
    if (laneRow.c >= maxCalls) return { ok: false, reason: "lane_http", snapshot: { laneUsed: laneRow.c, laneLimit: maxCalls } };
    const globalRow = readLane("global");
    if (globalRow.c >= globalMaxHttp) return { ok: false, reason: "global_http", snapshot: { globalUsed: globalRow.c, globalLimit: globalMaxHttp } };
    const tokensAfter = globalRow.t + Math.max(0, estimatedTokens);
    if (estimatedTokens > 0 && globalMaxTokens > 0 && tokensAfter > globalMaxTokens) {
      return { ok: false, reason: "global_tokens", snapshot: { tokenUsed: globalRow.t, tokenLimit: globalMaxTokens } };
    }
    const bump = db.prepare(`
      INSERT INTO llm_usage (day, calls, tokens) VALUES (?, 1, ?)
      ON CONFLICT(day) DO UPDATE SET calls = calls + 1, tokens = tokens + excluded.tokens
    `);
    bump.run(`${day}:${lane}`, Math.max(0, estimatedTokens));
    bump.run(`${day}:global`, Math.max(0, estimatedTokens));
    return { ok: true, estimatedTokens: Math.max(0, estimatedTokens), day, lane };
  });
}

export function settleLlmTokenReservation(reservation, actualTotalTokens) {
  if (!reservation?.ok || !Number.isFinite(actualTotalTokens) || actualTotalTokens <= 0) return;
  // Settle reserved estimate up or down against provider-reported usage.
  const delta = Math.round(actualTotalTokens) - (reservation.estimatedTokens || 0);
  if (!delta) return;
  const day = reservation.day || new Date().toISOString().slice(0, 10);
  db.prepare("UPDATE llm_usage SET tokens = MAX(0, tokens + ?) WHERE day = ?").run(delta, `${day}:global`);
  if (reservation.lane) {
    db.prepare("UPDATE llm_usage SET tokens = MAX(0, tokens + ?) WHERE day = ?").run(delta, `${day}:${reservation.lane}`);
  }
}

export function consumeDailyQuota(scope, identity, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${scope}:${identity}`;
  db.prepare("INSERT INTO daily_counters (day_key, count) VALUES (?, 0) ON CONFLICT(day_key) DO NOTHING").run(key);
  const info = db.prepare("UPDATE daily_counters SET count = count + 1 WHERE day_key = ? AND count < ?").run(key, maxCalls);
  return info.changes > 0;
}

export function refundLlmHttpReservation(lane) {
  const day = new Date().toISOString().slice(0, 10);
  db.prepare("UPDATE llm_usage SET calls = MAX(0, calls - 1) WHERE day = ?").run(`${day}:global`);
  if (lane) db.prepare("UPDATE llm_usage SET calls = MAX(0, calls - 1) WHERE day = ?").run(`${day}:${lane}`);
}

export function releaseDailyQuota(scope, identity) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${scope}:${identity}`;
  db.prepare("UPDATE daily_counters SET count = MAX(0, count - 1) WHERE day_key = ?").run(key);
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

export function applyRateLimitBucketDelta(key, count, capacity, refillPerSec, now = Date.now()) {
  if (count <= 0) return null;
  return inTransaction(() => {
    const row = db.prepare("SELECT tokens, updated_at FROM rate_limit_buckets WHERE key = ?").get(key);
    let tokens = row ? Math.min(capacity, row.tokens + ((now - row.updated_at) / 1000) * refillPerSec) : capacity;
    tokens = Math.max(0, tokens - count);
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
const RECEIPT_RETRY_COOLDOWN_MS = 10_000;
const HOLD_SNAPSHOT_PREFIX = "__prev__:";
const LOCAL_HOLD_CODES = new Set([
  "USER_QUOTA_EXCEEDED", "ABORTED", "BUDGET_EXCEEDED",
  "QUEUE_FULL", "QUEUE_TIMEOUT", "CIRCUIT_OPEN", "CONNECT_FAILED",
]);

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
      } else if (LOCAL_HOLD_CODES.has(r.error_code)) {
        // Legacy rows from local pre-dispatch holds must not block fresh callers.
      } else if (!r.retryable || (!allowRetry && now - r.updated_at < RECEIPT_RETRY_COOLDOWN_MS)) {
        return { kind: "retryable_error", retryable: !!r.retryable, code: r.error_code || "LLM_ERROR" };
      }
      const nextAttempt = (r.attempts || 0) + 1;
      const autoReleased = r.status === "unknown" ? 1 : (r.auto_released || 0);
      const prevSnapshot = HOLD_SNAPSHOT_PREFIX + Buffer.from(JSON.stringify({
        status: r.status,
        error_code: r.error_code || "",
        retryable: r.retryable ? 1 : 0,
        auto_released: r.auto_released ? 1 : 0,
        updated_at: r.updated_at,
      })).toString("base64url");
      db.prepare(`
        UPDATE llm_receipts SET status = 'pending', error_code = '', retryable = 1, auto_released = ?,
          attempts = ?, updated_at = ? WHERE receipt_key = ?
      `).run(autoReleased, nextAttempt, now, receiptKey);
      db.prepare(`
        INSERT INTO llm_receipt_attempts (receipt_key, attempt, lane, model, status, error_code, started_at)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)
      `).run(receiptKey, nextAttempt, lane, model, prevSnapshot, now);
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

// Release a pending receipt hold without marking it failed or resetting its
// cooldown / auto-release timer. Only the matching pending attempt can release it.
export function releaseReceiptHold(receiptKey, attempt) {
  inTransaction(() => {
    const hold = db.prepare("SELECT error_code FROM llm_receipt_attempts WHERE receipt_key = ? AND attempt = ? AND status = 'pending'").get(receiptKey, attempt);
    if (!hold) return;
    db.prepare("DELETE FROM llm_receipt_attempts WHERE receipt_key = ? AND attempt = ? AND status = 'pending'").run(receiptKey, attempt);
    const r = db.prepare("SELECT status FROM llm_receipts WHERE receipt_key = ?").get(receiptKey);
    if (!r || r.status !== "pending") return;
    if (hold.error_code.startsWith(HOLD_SNAPSHOT_PREFIX)) {
      const snap = JSON.parse(Buffer.from(hold.error_code.slice(HOLD_SNAPSHOT_PREFIX.length), "base64url").toString("utf8"));
      db.prepare(`
        UPDATE llm_receipts SET status = ?, error_code = ?, retryable = ?, auto_released = ?, updated_at = ?
        WHERE receipt_key = ? AND status = 'pending'
      `).run(snap.status, snap.error_code, snap.retryable, snap.auto_released, snap.updated_at, receiptKey);
      return;
    }
    const last = db.prepare("SELECT status, error_code, COALESCE(finished_at, started_at) AS ts FROM llm_receipt_attempts WHERE receipt_key = ? AND status != 'pending' ORDER BY attempt DESC LIMIT 1").get(receiptKey);
    if (!last) {
      db.prepare("DELETE FROM llm_receipts WHERE receipt_key = ? AND status = 'pending'").run(receiptKey);
      return;
    }
    const status = last.status === "received" ? "received" : last.status === "unknown" ? "unknown" : "failed";
    db.prepare("UPDATE llm_receipts SET status = ?, error_code = ?, retryable = ?, updated_at = ? WHERE receipt_key = ?")
      .run(status, last.error_code || "", status === "unknown" ? 0 : 1, last.ts, receiptKey);
  });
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
