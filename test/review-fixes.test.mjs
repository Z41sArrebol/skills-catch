import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";

process.env.NODE_ENV = "test";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-review-fixes-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
process.env.ADMIN_TOKEN = "review-fixes-admin-token-0123456789abcdef";
process.env.ALLOW_LOCAL_ADMIN = "0";
process.env.SEARCH_DAILY_PER_IP = "50";
process.env.RATE_API_GET_CAPACITY = "5000";
process.env.RATE_SEARCH_CAPACITY = "500";
process.env.SEARCH_HISTORY_ENABLED = "1";

const {
  default: db, getIndexEpoch, getVoteEpoch, getDataEpoch, toggleVote, querySkillList,
  lightTrustFields, upsertSkill, reserveReceipt, releaseReceiptHold, invalidateSkillCaches,
} = await import("../src/db.mjs");
const { config } = await import("../src/env.mjs");
const { chatText, chatJson, getLaneCircuitState, logicalReceiptKey } = await import("../src/kimi.mjs");
const { isAllowedHostHeader } = await import("../src/security.mjs");
const { recordSearchHistory, recordHistoryFeedback } = await import("../src/search-history.mjs");
const { createAppServer, validateProductionConfig } = await import("../src/server.mjs");

let httpCalls = 0;
let handler = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }) });
const mockServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    httpCalls++;
    const out = handler(body);
    res.writeHead(out.status || 200, { "content-type": "application/json" });
    res.end(out.body);
  });
});
await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
config.kimiBaseUrl = "http://127.0.0.1:" + mockServer.address().port + "/v1";
config.kimiApiKey = "mock-kimi-key";
config.kimiModel = "mock-model";
config.searchLlmDailyBudget = 10000;
config.crawlLlmDailyBudget = 10000;
config.llmGlobalDailyHttpBudget = 100000;

const appServer = createAppServer();
await new Promise((r) => appServer.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + appServer.address().port;

test.after(async () => {
  appServer.closeAllConnections?.();
  await new Promise((r) => appServer.close(r));
  mockServer.closeAllConnections?.();
  await new Promise((r) => mockServer.close(r));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("receipt ledger: user quota exhaustion never poisons shared receipts", async () => {
  httpCalls = 0;
  handler = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: "fresh-model-result" } }] }) });
  const opts = { lane: "crawl", maxTokens: 64, receipt: true, maxRetries: 0 };
  await assert.rejects(
    chatText("review-sys-quota", "review-user-quota", { ...opts, beforeDispatch: () => false }),
    (e) => e.code === "USER_QUOTA_EXCEEDED",
  );
  assert.equal(httpCalls, 0, "quota-blocked caller must not dispatch HTTP");
  const failedRows = db.prepare("SELECT status FROM llm_receipts WHERE status = 'failed'").all();
  assert.equal(failedRows.length, 0, "quota hold must not write a failed receipt");

  const second = await chatText("review-sys-quota", "review-user-quota", opts);
  assert.equal(second, "fresh-model-result", "another user with quota can immediately run the same prompt");
  assert.equal(httpCalls, 1);
});

test("receipt ledger: cached chatText and chatJson are served while circuit breaker is open", async () => {
  handler = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: '{"cachedJson":7}' } }] }) });
  const preText = await chatText("review-cached-sys", "review-cached-user", { lane: "crawl", maxTokens: 77, receipt: true, maxRetries: 0 });
  assert.equal(preText, '{"cachedJson":7}');
  const preJson = await chatJson("review-cached-json-sys", "review-cached-json-user", { lane: "crawl", maxTokens: 77, receipt: true, maxAttempts: 1 });
  assert.deepEqual(preJson, { cachedJson: 7 });

  handler = () => ({ status: 401, body: JSON.stringify({ error: { message: "unauthorized" } }) });
  await assert.rejects(chatText("review-401-sys", "review-401-user", { lane: "crawl", maxTokens: 78, receipt: true, maxRetries: 0 }));
  assert.ok(getLaneCircuitState("crawl").open, "401 trips crawl circuit breaker");

  const callsBefore = httpCalls;
  const duringText = await chatText("review-cached-sys", "review-cached-user", { lane: "crawl", maxTokens: 77, receipt: true, maxRetries: 0 });
  assert.equal(duringText, preText);
  const duringJson = await chatJson("review-cached-json-sys", "review-cached-json-user", { lane: "crawl", maxTokens: 77, receipt: true, maxAttempts: 1 });
  assert.deepEqual(duringJson, { cachedJson: 7 });
  assert.equal(httpCalls, callsBefore, "receipt cache hits must not dispatch HTTP or fail during breaker open");

  await assert.rejects(
    chatText("review-uncached-sys", "review-uncached-user", { lane: "crawl", maxTokens: 78, receipt: true, maxRetries: 0 }),
    (e) => e.code === "CIRCUIT_OPEN",
  );
});

test("receipt ledger: receipt:false bypasses ledger and dispatches HTTP every call", async () => {
  assert.equal(getLaneCircuitState("search").open, false, "search lane breaker is closed");
  handler = () => ({ status: 200, body: JSON.stringify({ choices: [{ message: { content: '{"nocache":true}' } }] }) });
  const callsBefore = httpCalls;
  const receiptsBefore = db.prepare("SELECT COUNT(*) AS c FROM llm_receipts").get().c;
  const first = await chatJson("review-noreceipt-sys", "review-noreceipt-user", { lane: "search", maxTokens: 79, receipt: false, maxAttempts: 1 });
  const second = await chatJson("review-noreceipt-sys", "review-noreceipt-user", { lane: "search", maxTokens: 79, receipt: false, maxAttempts: 1 });
  assert.deepEqual(first, { nocache: true });
  assert.deepEqual(second, { nocache: true });
  assert.equal(httpCalls - callsBefore, 2, "receipt:false must dispatch HTTP on every identical call");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM llm_receipts").get().c, receiptsBefore, "receipt:false must not write receipt ledger rows");
});

test("receipt hold release restores prior status, retryable and cooldown clock without extending them", () => {
  const model = config.kimiModel;
  const now = Date.now();

  const failedKey = "review-hold-failed-cooldown-clock";
  const failedUpdatedAt = now - 60_000;
  db.prepare(`
    INSERT INTO llm_receipts (receipt_key, lane, model, status, error_code, retryable, attempts, created_at, updated_at)
    VALUES (?, 'crawl', ?, 'failed', 'HTTP_500', 1, 1, ?, ?)
  `).run(failedKey, model, failedUpdatedAt - 1000, failedUpdatedAt);
  const r1 = reserveReceipt(failedKey, "crawl", model, { allowRetry: true });
  assert.equal(r1.kind, "send");
  releaseReceiptHold(failedKey, r1.attempt);
  const afterFailed = db.prepare("SELECT status, error_code, retryable, updated_at FROM llm_receipts WHERE receipt_key = ?").get(failedKey);
  assert.deepEqual({ ...afterFailed }, { status: "failed", error_code: "HTTP_500", retryable: 1, updated_at: failedUpdatedAt }, "cooldown clock must not restart at hold release time");

  const localHoldKey = "review-hold-legacy-nonretryable-code";
  const localHoldUpdatedAt = now - 60_000;
  db.prepare(`
    INSERT INTO llm_receipts (receipt_key, lane, model, status, error_code, retryable, attempts, created_at, updated_at)
    VALUES (?, 'crawl', ?, 'failed', 'CONNECT_FAILED', 0, 1, ?, ?)
  `).run(localHoldKey, model, localHoldUpdatedAt - 1000, localHoldUpdatedAt);
  const rLocal = reserveReceipt(localHoldKey, "crawl", model, { allowRetry: false });
  assert.equal(rLocal.kind, "send");
  releaseReceiptHold(localHoldKey, rLocal.attempt);
  const afterLocal = db.prepare("SELECT status, error_code, retryable, updated_at FROM llm_receipts WHERE receipt_key = ?").get(localHoldKey);
  assert.deepEqual({ ...afterLocal }, { status: "failed", error_code: "CONNECT_FAILED", retryable: 0, updated_at: localHoldUpdatedAt }, "retryable=0 must not be overwritten to retryable=1");

  const unknownKey = "review-hold-unknown-autorelease-clock";
  const unknownUpdatedAt = now - 31 * 60_000;
  db.prepare(`
    INSERT INTO llm_receipts (receipt_key, lane, model, status, error_code, retryable, auto_released, attempts, created_at, updated_at)
    VALUES (?, 'crawl', ?, 'unknown', 'TIMEOUT_UNKNOWN', 0, 0, 1, ?, ?)
  `).run(unknownKey, model, unknownUpdatedAt - 1000, unknownUpdatedAt);
  const r2 = reserveReceipt(unknownKey, "crawl", model, { allowRetry: true });
  assert.equal(r2.kind, "send");
  assert.equal(r2.autoReleased, 1);
  releaseReceiptHold(unknownKey, r2.attempt);
  const afterUnknown = db.prepare("SELECT status, error_code, retryable, auto_released, updated_at FROM llm_receipts WHERE receipt_key = ?").get(unknownKey);
  assert.deepEqual({ ...afterUnknown }, { status: "unknown", error_code: "TIMEOUT_UNKNOWN", retryable: 0, auto_released: 0, updated_at: unknownUpdatedAt });
  assert.equal(reserveReceipt(unknownKey, "crawl", model, { allowRetry: true }).kind, "send", "unknown auto-release window is not postponed by hold release");

  // A hold that no longer owns a pending attempt (e.g. already settled as received) must never roll back settled state.
  releaseReceiptHold(unknownKey, r2.attempt);
  db.prepare("UPDATE llm_receipts SET status = 'received', content = 'settled-body' WHERE receipt_key = ?").run(failedKey);
  releaseReceiptHold(failedKey, r1.attempt);
  assert.equal(db.prepare("SELECT status FROM llm_receipts WHERE receipt_key = ?").get(failedKey).status, "received");
});

test("querySkillList: verified sort excludes stale install verifications and tag sample follows list order", () => {
  const nowIso = new Date().toISOString();
  const freshIso = new Date(Date.now() - 2 * 86400000).toISOString();
  const staleIso = new Date(Date.now() - 40 * 86400000).toISOString();
  const insVerified = db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, repo_desc, pushed_at, discovery, skill_md, duplicate_of, updated_at, md_quality, availability, takedown_status, verification_state, install_verified_at, last_verified_at, install_last_status, install_origin, risk_level)
    VALUES (?, ?, 'skills/' || ? || '/SKILL.md', ?, '验证排序测试技能', 'ver_sort_cat', ?, '[]', 'npx skills add acme/ver-sort-check', '["claude"]', '[]', '本地运行', 'prompt', ?, '', ?, 'social', '# V\n' || ?, NULL, ?, 80, 'active', 'none', 'install_verified', ?, ?, 'ok', 'generated', 'low')
  `);
  insVerified.run("ver-fresh-low-star", "acme/ver-sort-check", "ver-fresh-low-star", "ver-fresh-low-star", JSON.stringify(["fresh-tag"]), 10, nowIso, "a".repeat(200), nowIso, freshIso, freshIso);
  insVerified.run("ver-stale-high-star", "acme/ver-sort-check", "ver-stale-high-star", "ver-stale-high-star", JSON.stringify(["stale-tag"]), 999999, nowIso, "b".repeat(200), nowIso, staleIso, staleIso);

  const sorted = querySkillList({ category: "ver_sort_cat", sort: "verified", limit: 10 });
  assert.deepEqual(sorted.items.map((s) => s.id), ["ver-fresh-low-star", "ver-stale-high-star"], "stale install_verified row must not outrank fresh verified row via star count");
  const filtered = querySkillList({ category: "ver_sort_cat", verification: "install_verified", limit: 10 });
  assert.deepEqual(filtered.items.map((s) => s.id), ["ver-fresh-low-star"]);

  const insTag = db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, repo_desc, pushed_at, discovery, skill_md, duplicate_of, updated_at, md_quality, availability, takedown_status, verification_state, install_origin, risk_level)
    VALUES (?, 'acme/tag-sample-check', 'skills/' || ? || '/SKILL.md', ?, '标签采样测试', 'tag_sample_cat', ?, '[]', 'npx skills add acme/tag-sample-check', '["claude"]', '[]', '本地运行', 'prompt', ?, '', ?, 'social', '# T\n' || ?, NULL, ?, 60, 'active', 'none', 'install_checked', 'generated', 'low')
  `);
  for (let i = 0; i < 120; i++) insTag.run("tag-low-" + i, "tag-low-" + i, "tag-low-" + i, JSON.stringify(["low-tag"]), i + 1, nowIso, "c".repeat(200), nowIso);
  for (let i = 0; i < 30; i++) insTag.run("tag-high-" + i, "tag-high-" + i, "tag-high-" + i, JSON.stringify(["top-tag"]), 50000 + i, nowIso, "d".repeat(200), nowIso);
  const tagRes = querySkillList({ category: "tag_sample_cat", sort: "stars", limit: 10 });
  const tagMap = Object.fromEntries(tagRes.tags.map((t) => [t.tag, t.count]));
  assert.equal(tagMap["top-tag"], 30, "tag facet sample must follow the list ORDER BY rather than SQLite scan order");
  assert.equal(tagMap["low-tag"], 90);
  db.prepare("DELETE FROM skills WHERE category IN ('ver_sort_cat', 'tag_sample_cat')").run();
  invalidateSkillCaches();
});

test("search history: rotating daily ipHash with stable actorId never self-promotes distinct_actors", async () => {
  const now = new Date().toISOString();
  upsertSkill({
    id: "rev-hist-skill", repo: "acme/rev-hist", path: "SKILL.md", name: "meeting-notes-summary",
    summary: "整理会议录音纪要并输出待办事项摘要", category: "office",
    tags: JSON.stringify(["会议纪要"]), needs: JSON.stringify(["整理会议纪要"]), install_cmd: "npx skills add acme/rev-hist",
    clients: '["Claude Code"]', deps: "[]", security: "本地", runtime: "prompt",
    skill_md: "# Meeting Notes\nSummarize meeting transcripts into action items.", stars: 80,
    pushed_at: now, updated_at: now, risk_level: "low", verification_state: "install_checked",
  });
  const items = [{ id: "rev-hist-skill", scores: { relevance: 86 }, matchStrength: "high" }];
  const query = "把会议录音整理成纪要待办清单";
  for (const dayIp of ["daily-hash-1", "daily-hash-2", "daily-hash-3"]) {
    await recordSearchHistory(query, items, { ipHash: dayIp, actorId: "stable-group-actor-A" });
  }
  const row = db.prepare("SELECT id, distinct_actors, status, origin FROM search_history WHERE norm_query = ? AND origin = 'user'").get(query);
  assert.ok(row, "history row persisted");
  assert.equal(row.distinct_actors, 1, "same actor across rotating daily hashes counts once");
  assert.equal(row.status, "pending");

  await recordSearchHistory(query, items, { ipHash: "another-day-hash", actorId: "stable-group-actor-B" });
  const afterSecond = db.prepare("SELECT distinct_actors, status FROM search_history WHERE id = ?").get(row.id);
  assert.equal(afterSecond.distinct_actors, 2, "a genuinely distinct actor is counted");

  const curM = new Date().toISOString().slice(0, 7);
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  const prevM = d.toISOString().slice(0, 7);
  const mHash = crypto.createHash("sha256").update(curM + "test").digest("hex").slice(0, 32);
  const prevHash = crypto.createHash("sha256").update(prevM + "test").digest("hex").slice(0, 32);
  db.prepare("INSERT INTO skill_events (event, skill_id, position, page, device, query_hash, created_at, ip_hash, verified) VALUES ('copy_install', 'rev-hist-skill', 0, 'search', 'desktop', '', ?, ?, 1)").run(Date.now(), prevHash);
  assert.equal(recordHistoryFeedback(query, "rev-hist-skill", "copy_install", { ipHash: mHash, prevIpHash: prevHash, actorId: "stable-group-actor-A" }), true);
  const afterFb1 = db.prepare("SELECT verified_signals FROM search_history WHERE id = ?").get(row.id).verified_signals;
  recordHistoryFeedback(query, "rev-hist-skill", "copy_install", { ipHash: mHash, prevIpHash: prevHash, actorId: "stable-group-actor-A" });
  const afterFb2 = db.prepare("SELECT verified_signals FROM search_history WHERE id = ?").get(row.id).verified_signals;
  assert.equal(afterFb1, 1);
  assert.equal(afterFb2, 1, "same stable actor cannot farm verified_signals");
});

test("malformed percent-encoding returns 400 (not 500) on API, SSR and static paths", async () => {
  for (const p of ["/api/skills/%E0%A4%A", "/skill/%E0%A4%A", "/%E0%A4%A"]) {
    const res = await fetch(base + p);
    assert.equal(res.status, 400, p + " should be 400, got " + res.status);
  }
});

test("querySkillList: SQL push-down sorts full pool without skill_md payload and vote does not bump index_epoch", () => {
  const ins = db.prepare(
    "INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, repo_desc, pushed_at, discovery, skill_md, duplicate_of, updated_at, md_quality, availability, takedown_status, verification_state, install_origin, risk_level) VALUES (?, ?, 'SKILL.md', ?, '用于批量排序验证的技能摘要文本', 'dev', '[\"批量\"]', '[]', ?, '[\"claude\"]', '[]', '本地运行', 'prompt', ?, 'repo desc', ?, 'social', ?, NULL, ?, 70, 'active', 'none', 'install_checked', 'generated', 'low')"
  );
  const nowIso = new Date().toISOString();
  db.exec("BEGIN");
  for (let i = 0; i < 2050; i++) {
    ins.run("bulk-low-" + i, "bulk/repo-" + i, "bulk-low-" + i, "npx skills add bulk/repo-" + i, 5, nowIso, "# Bulk\n" + "x".repeat(200), nowIso);
  }
  for (let i = 0; i < 30; i++) {
    db.prepare("INSERT INTO posts (id, platform, title, url, author, content, score, likes, created_at, fetched_at, processed) VALUES (?, 'x', '推荐', ?, ?, '内容', 50, 80, ?, ?, 1)")
      .run("bulk-post-" + i, "https://x.com/u" + i + "/status/" + i, "author-" + i, nowIso, nowIso);
    db.prepare("INSERT INTO mentions (skill_id, post_id, note) VALUES ('bulk-low-0', ?, '')").run("bulk-post-" + i);
  }
  ins.run("bulk-stars-top", "bulk/star-owner", "bulk-stars-top", "npx skills add bulk/star-owner", 999999, nowIso, "# S\n" + "x".repeat(200), nowIso);
  db.exec("COMMIT");

  const page1 = querySkillList({ sort: "hot", limit: 60, offset: 0 });
  assert.ok(page1.total >= 2052);
  assert.equal(page1.items.length, 60);
  assert.ok(!("skill_md" in page1.items[0]) && !("skillMd" in page1.items[0]) && !("trustOverride" in page1.items[0]));
  assert.ok(page1.items.some((s) => s.id === "bulk-low-0" && s.mentionsCount >= 30), "high social low-star skill enters hot pool top");

  const seen = new Set();
  for (let off = 0; off < page1.total; off += 60) {
    const p = querySkillList({ sort: "hot", limit: 60, offset: off });
    for (const it of p.items) {
      assert.ok(!seen.has(it.id), "duplicate id " + it.id + " across pages");
      seen.add(it.id);
      const rawRow = db.prepare("SELECT * FROM skills WHERE id = ?").get(it.id);
      const lf = lightTrustFields(rawRow);
      assert.equal(it.verification.state, lf.verification.state, "state mismatch for " + it.id);
      assert.equal(it.installOrigin, lf.installOrigin, "origin mismatch for " + it.id);
      assert.equal(it.installOriginLabel, lf.installOriginLabel, "origin label mismatch for " + it.id);
      assert.equal(it.installChecked, lf.installChecked, "installChecked mismatch for " + it.id);
    }
  }
  assert.equal(seen.size, page1.total, "every canonical skill appears exactly once");

  const idxBefore = getIndexEpoch();
  const voteBefore = getVoteEpoch();
  const dataBefore = getDataEpoch();
  const r = toggleVote("bulk-low-0", "up", "review-test-ip");
  assert.equal(r.active, true);
  assert.equal(getIndexEpoch(), idxBefore, "vote must not bump index_epoch");
  assert.ok(getVoteEpoch() > voteBefore && getDataEpoch() > dataBefore, "vote bumps vote_epoch and list_epoch");
  assert.ok(querySkillList({ sort: "top", limit: 5 }).items.some((s) => s.id === "bulk-low-0"));
});

test("SEO, Host validation with https PUBLIC_ORIGIN, static icons and production config validation", async () => {
  const home = await fetch(base + "/");
  const html = await home.text();
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-security-policy") || "", /sha256-/);
  assert.match(html, /name="twitter:card"/);
  assert.match(html, /rel="manifest"/);
  assert.match(html, /application\/ld\+json/);
  assert.ok(!html.includes("__PUBLIC_ORIGIN__"), "origin placeholder substituted");

  for (const p of ["/icon.svg", "/manifest.webmanifest", "/favicon-32.png", "/apple-touch-icon.png"]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p + " returns 200");
    assert.notEqual(r.headers.get("content-type"), "application/octet-stream");
  }
  const webmanifestRes = await fetch(base + "/manifest.webmanifest");
  assert.match(webmanifestRes.headers.get("content-type"), /application\/manifest\+json/);

  const prevOrigin = config.publicOrigin;
  try {
    config.publicOrigin = "https://skills.example.com";
    assert.equal(isAllowedHostHeader({ headers: { host: "skills.example.com" } }), true);
    assert.equal(isAllowedHostHeader({ headers: { host: "skills.example.com:443" } }), true);
    assert.equal(isAllowedHostHeader({ headers: { host: "evil.example.com" } }), false);
  } finally {
    config.publicOrigin = prevOrigin;
  }

  assert.throws(() => validateProductionConfig({ isProduction: true, adminToken: "short", allowLocalAdmin: false, trustProxy: false, host: "127.0.0.1", publicOrigin: "" }), /ADMIN_TOKEN/);
  assert.throws(() => validateProductionConfig({ isProduction: true, adminToken: "x".repeat(32), allowLocalAdmin: true, trustProxy: true, trustedProxyCidrs: ["127.0.0.1/32"], host: "0.0.0.0", publicOrigin: "https://skills.example.com" }), /ALLOW_LOCAL_ADMIN/);
  assert.throws(() => validateProductionConfig({ isProduction: true, adminToken: "x".repeat(32), allowLocalAdmin: false, trustProxy: true, trustedProxyCidrs: [], host: "0.0.0.0", publicOrigin: "https://skills.example.com" }), /TRUSTED_PROXY_CIDRS/);
  assert.throws(() => validateProductionConfig({ isProduction: true, adminToken: "x".repeat(32), allowLocalAdmin: false, trustProxy: false, host: "0.0.0.0", publicOrigin: "" }), /PUBLIC_ORIGIN/);
  validateProductionConfig({ isProduction: true, adminToken: "x".repeat(32), allowLocalAdmin: false, trustProxy: true, trustedProxyCidrs: ["127.0.0.1/32"], host: "127.0.0.1", publicOrigin: "https://skills.example.com" });
});

test("gzip streaming responses and deployment templates are valid", async () => {
  const raw = await new Promise((resolve, reject) => {
    http.get(base + "/api/skills?limit=60", { headers: { "accept-encoding": "gzip" } }, (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, buf: Buffer.concat(chunks) }));
      r.on("error", reject);
    });
  });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers["content-encoding"], "gzip");
  const body = JSON.parse(zlib.gunzipSync(raw.buf).toString("utf8"));
  assert.ok(Array.isArray(body.items) && body.items.length > 0);

  const root = path.resolve(import.meta.dirname, "..");
  const nginx = fs.readFileSync(path.join(root, "deploy/nginx.conf.example"), "utf8");
  assert.ok(nginx.includes("location = /api/search") && !nginx.includes("location /api/search "));
  assert.ok(nginx.includes("location = /api/crawl {") && nginx.includes("location = /api/crawl/stop {"));
  assert.ok(nginx.includes("proxy_cache_path") && nginx.includes("proxy_cache sc_sitemap;"));
  assert.ok(fs.existsSync(path.join(root, "Dockerfile")));
  assert.ok(fs.existsSync(path.join(root, "deploy/skills-catch.service.example")));
});
