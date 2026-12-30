import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-receipts-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const { default: db } = await import("../src/db.mjs");
const { config } = await import("../src/env.mjs");
const { chatJson, chatText } = await import("../src/kimi.mjs");

const calls = [];
const handlers = [];
let behavior = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }) });

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    calls.push({ body, time: Date.now() });
    const fn = handlers.length > 1 ? handlers.shift() : handlers[0] || behavior;
    const out = fn(body);
    if (out.hang) {
      // Deliberately never respond; client timeout must fire.
      return;
    }
    res.writeHead(out.status || 200, { "content-type": "application/json" });
    res.end(out.body);
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
config.kimiBaseUrl = `http://127.0.0.1:${server.address().port}/v1`;
config.kimiApiKey = "test-key-for-mock-server";
config.kimiModel = "mock-model";
config.searchLlmDailyBudget = 10000;

test.after(() => {
  db.close();
  server.closeAllConnections?.();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("switching KIMI_BASE_URL isolates receipt identity and never reuses old provider result", async () => {
  calls.length = 0;
  handlers.length = 0;
  const origUrl = config.kimiBaseUrl;
  try {
    config.kimiBaseUrl = origUrl.replace(/\/v1$/, "/v1-provider-a");
    const a1 = await chatText("system endpoint isolation", "user endpoint isolation", { lane: "crawl", maxTokens: 64, receipt: true });
    assert.equal(calls.length, 1);
    assert.equal(typeof a1, "string");
    const a2 = await chatText("system endpoint isolation", "user endpoint isolation", { lane: "crawl", maxTokens: 64, receipt: true });
    assert.equal(calls.length, 1, "same baseUrl reuses receipt");
    assert.equal(a2, a1);

    config.kimiBaseUrl = origUrl.replace(/\/v1$/, "/v1-provider-b");
    const b1 = await chatText("system endpoint isolation", "user endpoint isolation", { lane: "crawl", maxTokens: 64, receipt: true });
    assert.equal(calls.length, 2, "different baseUrl must dispatch new HTTP request");
    assert.equal(typeof b1, "string");

    config.kimiBaseUrl = origUrl.replace(/\/v1$/, "/v1-provider-a");
    const a3 = await chatText("system endpoint isolation", "user endpoint isolation", { lane: "crawl", maxTokens: 64, receipt: true });
    assert.equal(calls.length, 2, "switching back hits original endpoint receipt");
    assert.equal(a3, a1);
  } finally {
    config.kimiBaseUrl = origUrl;
  }
});

const budgetCalls = () => {
  const day = new Date().toISOString().slice(0, 10) + ":crawl";
  return db.prepare("SELECT COALESCE(calls,0) AS c FROM llm_usage WHERE day = ?").get(day)?.c || 0;
};

test("same completed request is served from receipt ledger without a second HTTP call", async () => {
  calls.length = 0;
  handlers.length = 0;
  handlers.push(() => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "{\"cachedAnswer\":42}" } }] }) }));
  const before = budgetCalls();
  const a = await chatJson("sys-cache-1", "user-cache-1", { lane: "crawl", maxAttempts: 1 });
  const b = await chatJson("sys-cache-1", "user-cache-1", { lane: "crawl", maxAttempts: 1 });
  assert.deepEqual(a, { cachedAnswer: 42 });
  assert.deepEqual(b, { cachedAnswer: 42 });
  assert.equal(calls.length, 1, "second identical call must not hit HTTP");
  assert.equal(budgetCalls() - before, 1, "receipt reuse must not consume budget");
});

test("concurrent identical requests coalesce into one HTTP dispatch", async () => {
  calls.length = 0;
  handlers.length = 0;
  const out = await Promise.all(Array.from({ length: 10 }, () =>
    chatText("sys-concurrent", "user-concurrent", { lane: "crawl", maxRetries: 0 })
  ));
  assert.equal(out.length, 10);
  assert.ok(out.every((x) => x === out[0]));
  assert.equal(calls.length, 1, "10 concurrent calls must only send 1 HTTP request");
});

test("timeout marks outcome unknown and blocks immediate resend to prevent double billing", async () => {
  calls.length = 0;
  handlers.length = 0;
  handlers.push(() => ({ hang: true }));
  await assert.rejects(
    chatText("sys-timeout", "user-timeout", { lane: "crawl", timeoutMs: 250, maxRetries: 0 }),
    (err) => err.code === "TIMEOUT_UNKNOWN"
  );
  assert.equal(calls.length, 1);
  await assert.rejects(
    chatText("sys-timeout", "user-timeout", { lane: "crawl", timeoutMs: 250, maxRetries: 0 }),
    (err) => err.code === "RECEIPT_UNKNOWN"
  );
  assert.equal(calls.length, 1, "unknown outcome must not be auto-resent");
});

test("auto_release grants exactly one re-dispatch 30 minutes after unknown outcome", async () => {
  calls.length = 0;
  handlers.length = 0;
  handlers.push(() => ({ hang: true }));
  await assert.rejects(
    chatText("sys-autorelease", "user-autorelease", { lane: "crawl", timeoutMs: 250, maxRetries: 0 })
  );
  assert.equal(calls.length, 1);

  db.exec("UPDATE llm_receipts SET updated_at = updated_at - 31 * 60 * 1000 WHERE status = 'unknown'");
  handlers[0] = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "recovered-once" } }] }) });
  const out = await chatText("sys-autorelease", "user-autorelease", { lane: "crawl", maxRetries: 0 });
  assert.equal(out, "recovered-once");
  assert.equal(calls.length, 2, "auto release after cooldown should dispatch once");

  db.exec("UPDATE llm_receipts SET status = 'unknown', auto_released = 1, updated_at = updated_at - 60 * 60 * 1000 WHERE content = 'recovered-once'");
  await assert.rejects(
    chatText("sys-autorelease", "user-autorelease", { lane: "crawl", maxRetries: 0 }),
    (err) => err.code === "RECEIPT_UNKNOWN"
  );
  assert.equal(calls.length, 2, "auto_released receipts must never auto-release a second time");
});

test("HTTP 500 retries match one budget deduction and one attempt row per HTTP request", async () => {
  calls.length = 0;
  handlers.length = 0;
  handlers.push(
    () => ({ status: 500, body: JSON.stringify({ error: { message: "server error" } }) }),
    () => ({ status: 500, body: JSON.stringify({ error: { message: "server error again" } }) }),
    () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "ok-after-500" } }] }) }),
  );
  const beforeBudget = budgetCalls();
  const out = await chatText("sys-500-retry", "user-500-retry", { lane: "crawl", maxRetries: 2 });
  assert.equal(out, "ok-after-500");
  assert.equal(calls.length, 3);
  assert.equal(budgetCalls() - beforeBudget, 3);
});

test("invalid JSON outputs retry and retain attempt history as unusable", async () => {
  handlers.length = 0;
  handlers.push(
    () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "not json at all" } }] }) }),
    () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "{\"parsed\":true}" } }] }) }),
  );
  const res = await chatJson("sys-json-retry", "user-json-retry", { lane: "crawl", maxAttempts: 2 });
  assert.deepEqual(res, { parsed: true });
  const rows = db.prepare(`
    SELECT a.status FROM llm_receipt_attempts a
    JOIN llm_receipts r ON r.receipt_key = a.receipt_key
    WHERE r.content = ?
  `).all("{\"parsed\":true}");
  assert.equal(rows.length, 2);
  assert.ok(rows.some((r) => r.status === "unusable"));
  assert.ok(rows.some((r) => r.status === "received"));
});

test("stale pending receipts transition to unknown instead of being resent", async () => {
  const { markStaleReceipts, reserveReceipt } = await import("../src/db.mjs");
  const key = "test-stale-pending-key-1234567890";
  reserveReceipt(key, "crawl", "mock-model", { allowRetry: false });
  db.prepare("UPDATE llm_receipts SET updated_at = ? WHERE receipt_key = ?").run(Date.now() - 11 * 60 * 1000, key);
  const n = markStaleReceipts();
  assert.ok(n >= 1);
  const after = db.prepare("SELECT status FROM llm_receipts WHERE receipt_key = ?").get(key);
  assert.equal(after.status, "unknown");
  const res = reserveReceipt(key, "crawl", "mock-model", { allowRetry: true });
  assert.equal(res.kind, "unknown");
});
