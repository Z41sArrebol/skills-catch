import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawnSync } from "node:child_process";

process.env.NODE_ENV = "test";
process.env.SOURCE_AUTO_SCHEDULE = "0";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-review2-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
process.env.ADMIN_TOKEN = "review2-admin-token-0123456789abcdef";
process.env.ALLOW_LOCAL_ADMIN = "0";

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { config, httpRequest } = await import("../src/env.mjs");
const { isSafeUrlPattern, validateSourceSpec, listSourceRecords } = await import("../src/source-registry.mjs");
const { isModelPauseError } = await import("../src/kimi.mjs");
const { runPipeline, recoverCircuitPausedTasks } = await import("../src/pipeline.mjs");
const { createRun, getActiveExternalRun, reconcileRuns, finishRun, PROCESS_INSTANCE_ID } = await import("../src/db/ops.mjs");
const { applyTaskOutcomes, stageTaskOutcome } = await import("../src/db/tasks.mjs");

const drainRunningRuns = () => {
  for (const r of db.prepare("SELECT id FROM runs WHERE status = 'running'").all()) finishRun(r.id, "ok", {}, []);
};

test.after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("listSourceRecords is pure read-only and importing db.mjs performs no reconcileRuns writes", () => {
  const before = db.prepare("SELECT COUNT(*) AS c FROM source_health").get().c;
  for (const t of [1, 2, 3]) {
    const runId = createRun();
    db.prepare("UPDATE runs SET pid = 987654, instance_id = ? WHERE id = ?").run("other-instance-uuid-" + t, runId);
  }
  const runningBefore = db.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'running'").get().c;
  assert.ok(runningBefore >= 3);

  const list = listSourceRecords();
  assert.ok(list.length >= 10, "built-in sources still listed from defaults without DB seeding");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM source_health").get().c, before, "listSourceRecords must not write source_health");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'running'").get().c, runningBefore, "listSourceRecords must not reconcile runs");

  const sub = spawnSync(process.execPath, ["--input-type=module", "-e", `
    process.env.SKILLS_CATCH_DATA_DIR = ${JSON.stringify(tmp)};
    const m = await import(${JSON.stringify(new URL("../src/db.mjs", import.meta.url).href)});
    const n = m.default.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'running'").get().c;
    console.log("RUNNING_AFTER_IMPORT=" + n);
    m.default.close();
  `], { encoding: "utf8" });
  assert.equal(sub.status, 0, sub.stderr);
  assert.ok(sub.stdout.includes(`RUNNING_AFTER_IMPORT=${runningBefore}`), "importing db.mjs must not run reconcileRuns side effects: " + sub.stdout);

  db.prepare("UPDATE runs SET pid = 987654 WHERE instance_id = 'other-instance-uuid-1'").run();
  reconcileRuns();
  const remaining = db.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'running' AND instance_id LIKE 'other-instance-uuid-%'").get().c;
  assert.ok(remaining < runningBefore, "explicit reconcileRuns cleans dead-pid runs");

  const reusedId = createRun();
  db.prepare("UPDATE runs SET pid = ?, instance_id = 'dead-container-instance-uuid' WHERE id = ?").run(process.pid, reusedId);
  assert.equal(getActiveExternalRun(), null, "PID reused by a new container instance must not be treated as an active run");
  assert.equal(db.prepare("SELECT status FROM runs WHERE id = ?").get(reusedId).status, "interrupted");
  assert.equal(PROCESS_INSTANCE_ID.length > 20, true);
  assert.equal(isModelPauseError({ code: "CIRCUIT_OPEN" }), true);
  assert.equal(isModelPauseError({ code: "BUDGET_EXCEEDED" }), true);
  assert.equal(isModelPauseError({ code: "HTTP_500" }), false);
  drainRunningRuns();
});

test("recoverCircuitPausedTasks resets only circuit/budget collateral failures", () => {
  const nowIso = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO pipeline_tasks (kind, target_key, repo, path, status, attempts, next_retry_at, last_error, created_at, updated_at)
    VALUES ('skill', ?, ?, 'SKILL.md', 'failed', ?, ?, ?, ?, ?)
  `);
  ins.run("acme/a::SKILL.md", "acme/a", 4, Date.now() + 3600_000, "Model circuit open", nowIso, nowIso);
  ins.run("acme/b::SKILL.md", "acme/b", 2, Date.now() + 600_000, "Daily LLM budget exceeded", nowIso, nowIso);
  ins.run("acme/c::SKILL.md", "acme/c", 3, Date.now() + 600_000, "HTTP 404 Not Found", nowIso, nowIso);
  const n = recoverCircuitPausedTasks();
  assert.equal(n, 2);
  const a = db.prepare("SELECT status, attempts, next_retry_at, last_error FROM pipeline_tasks WHERE target_key = 'acme/a::SKILL.md'").get();
  assert.deepEqual({ ...a }, { status: "pending", attempts: 0, next_retry_at: 0, last_error: "" });
  assert.equal(db.prepare("SELECT status FROM pipeline_tasks WHERE target_key = 'acme/c::SKILL.md'").get().status, "failed", "genuine content/repo failures are untouched");
  db.prepare("DELETE FROM pipeline_tasks WHERE target_key IN ('acme/a::SKILL.md', 'acme/b::SKILL.md', 'acme/c::SKILL.md')").run();
});

test("staged defer outcome preserves attempts and clears circuit-poisoned backoff", () => {
  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO pipeline_tasks (kind, target_key, repo, path, status, attempts, next_retry_at, last_error, created_at, updated_at)
    VALUES ('skill', 'acme/d::SKILL.md', 'acme/d', 'SKILL.md', 'failed', 5, ?, 'Model circuit open', ?, ?)
  `).run(Date.now() + 3600_000, nowIso, nowIso);
  const runId = createRun();
  stageTaskOutcome(runId, "skill", "acme/d::SKILL.md", "defer", { lastError: "" });
  applyTaskOutcomes(runId);
  const row = db.prepare("SELECT status, attempts, next_retry_at, last_error FROM pipeline_tasks WHERE target_key = 'acme/d::SKILL.md'").get();
  assert.deepEqual({ ...row }, { status: "pending", attempts: 5, next_retry_at: 0, last_error: "" });
  db.prepare("DELETE FROM pipeline_tasks WHERE target_key = 'acme/d::SKILL.md'").run();
  drainRunningRuns();
});

test("pipeline short-circuits skill analysis when crawl LLM budget/circuit is exhausted", async () => {
  const nowIso = new Date().toISOString();
  drainRunningRuns();
  db.prepare("UPDATE pipeline_tasks SET status = 'done' WHERE status IN ('pending', 'failed')").run();

  const cachedRepo = "acme/pause-cached";
  db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, pushed_at, skill_md, updated_at, availability)
    VALUES ('pause-cached-1', ?, 'SKILL.md', 'cached-pause', '已缓存技能描述文本超过八字节限制', 'dev', '["缓存"]', '[]', 'npx skills add acme/pause-cached', '["claude"]', '[]', '本地运行', 'prompt', 10, ?, '# cached\nlong enough content for cache', ?, 'active')
  `).run(cachedRepo, nowIso, nowIso);

  const freshRepos = [];
  const insTask = db.prepare(`
    INSERT INTO pipeline_tasks (kind, target_key, repo, path, status, discovery, meta_json, mentions_json, attempts, next_retry_at, last_error, created_at, updated_at)
    VALUES ('skill', ?, ?, 'SKILL.md', 'pending', 'social', ?, ?, 0, 0, '', ?, ?)
  `);
  insTask.run(`${cachedRepo}::SKILL.md`, cachedRepo, JSON.stringify({ fullName: cachedRepo, stars: 100, defaultBranch: "main" }), JSON.stringify({ "pause-post-0": "推荐" }), nowIso, nowIso);
  for (let i = 0; i < 12; i++) {
    const repo = `acme/pause-skill-${i}`;
    freshRepos.push(repo);
    db.prepare("INSERT INTO posts (id, platform, title, content, url, processed, created_at, fetched_at) VALUES (?, 'x', '推荐', '推荐一个 skill 工具包', ?, 0, ?, ?)")
      .run(`pause-post-${i}`, `https://x.com/a/status/${90000 + i}`, nowIso, nowIso);
    insTask.run(`${repo}::SKILL.md`, repo, JSON.stringify({ fullName: repo, stars: 50 - i, defaultBranch: "main" }), JSON.stringify({ [`pause-post-${i}`]: "推荐" }), nowIso, nowIso);
  }

  let mdFetchCalls = 0;
  let analyzeCalls = 0;
  const analyzeSkill = async () => {
    analyzeCalls++;
    throw Object.assign(new Error("Model circuit open"), { code: "CIRCUIT_OPEN" });
  };
  const res = await runPipeline({
    runId: createRun(),
    skipCrawl: true, skipCodeSearch: true, skipLlmDedup: true, skipExternalCheck: true, skipAvailabilityCheck: true,
    maxSkills: 50, maxRepos: 5, coreRepos: [],
    deps: {
      chatJson: async () => ({ items: [] }),
      analyzeSkill,
      fetchSkillMd: async () => { mdFetchCalls++; return "# Demo\n" + "content ".repeat(40); },
      fetchRepoBundle: async (repo) => ({ meta: { fullName: repo, stars: 10, defaultBranch: "main" }, skillPaths: ["SKILL.md"] }),
    },
  });
  assert.ok(analyzeCalls >= 1 && analyzeCalls <= 4, `must stop dispatching analysis once circuit opens, got ${analyzeCalls} calls`);
  assert.ok(mdFetchCalls <= 4, `must not fetch remaining SKILL.md files after circuit opens, got ${mdFetchCalls} fetches`);
  assert.equal(res.modelPaused, "Model circuit open");
  assert.equal(db.prepare("SELECT status FROM pipeline_tasks WHERE target_key = ?").get(`${cachedRepo}::SKILL.md`).status, "done", "cached skills are reused without model calls");
  for (const repo of freshRepos) {
    const row = db.prepare("SELECT status, attempts FROM pipeline_tasks WHERE target_key = ?").get(`${repo}::SKILL.md`);
    assert.ok(row && row.status === "pending", `task ${repo} must remain pending, got ${JSON.stringify(row)}`);
    assert.equal(row.attempts, 0, `task ${repo} attempts must not be penalised by circuit pause: ${row.attempts}`);
  }
  db.prepare("DELETE FROM pipeline_tasks WHERE repo LIKE 'acme/pause-%'").run();
  db.prepare("DELETE FROM posts WHERE id LIKE 'pause-post-%'").run();
  drainRunningRuns();
});

test("extractRecommendationsFromPosts stops calling chat and leaves unmarked posts unprocessed on circuit open", async () => {
  const { extractRecommendationsFromPosts } = await import("../src/pipeline/extract-posts.mjs");
  const posts = Array.from({ length: 20 }, (_, i) => ({
    id: `ext-pause-${i}`, platform: "x", title: `推荐 Skill ${i}`,
    content: "推荐一个实用技能 https://github.com/example-org/skill-pkg-" + i,
    url: `https://x.com/u/status/${100000 + i}`, created_at: new Date().toISOString(), score: 50,
  }));
  for (const p of posts) {
    db.prepare("INSERT OR REPLACE INTO posts (id, platform, title, content, url, processed, created_at, fetched_at) VALUES (?, 'x', ?, ?, ?, 0, ?, ?)")
      .run(p.id, p.title, p.content, p.url, p.created_at, p.created_at);
  }
  let chatCalls = 0;
  await extractRecommendationsFromPosts(posts, 20, {
    chat: async () => {
      chatCalls++;
      throw Object.assign(new Error("Daily LLM budget exceeded"), { code: "BUDGET_EXCEEDED" });
    },
  });
  assert.ok(chatCalls >= 1 && chatCalls < 20, `chat must stop early once budget trips circuit, got ${chatCalls} calls`);
  const stillUnprocessed = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id LIKE 'ext-pause-%' AND processed = 0").get().c;
  assert.equal(stillUnprocessed, posts.length, "no paused post may be marked processed");
});

test("ReDoS pattern guard blocks nested quantifiers and allows normal sitemap filters", () => {
  assert.equal(isSafeUrlPattern("(a+)+$"), false);
  assert.equal(isSafeUrlPattern("^(.*)*skill"), false);
  assert.equal(isSafeUrlPattern("([a-z]+)+/skill"), false);
  assert.equal(isSafeUrlPattern("skill|agent|SKILL\\.md"), true);
  assert.equal(isSafeUrlPattern("(pdf|doc|xlsx)?$"), true);
  assert.throws(() => validateSourceSpec({ key: "evil_sitemap", label: "测试", kind: "sitemap", config: { urls: ["https://example.com/sitemap.xml"], urlPattern: "(a+)+$" } }), /嵌套量词/);
});

test("httpRequest maxBodyBytes truncates streamed response body without reading whole payload", async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.write("x".repeat(100_000));
    const timer = setInterval(() => {
      if (!res.writableEnded) res.write("x".repeat(100_000));
    }, 5);
    const stop = () => clearInterval(timer);
    res.on("close", stop);
    res.on("finish", stop);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const u = `http://127.0.0.1:${srv.address().port}/big`;
  const origRedlib = config.redlibBaseUrl;
  try {
    config.redlibBaseUrl = `http://127.0.0.1:${srv.address().port}`;
    const res = await httpRequest(u, { maxBodyBytes: 600_000, timeoutMs: 5000 });
    const text = await res.text();
    assert.equal(text.length, 600_000, `expected exact truncation at 600KB, got ${text.length}`);
  } finally {
    config.redlibBaseUrl = origRedlib;
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test("sort=verified binds staleCutoff parameter and filename license labels are normalized", async () => {
  const nowIso = new Date().toISOString();
  const recentIso = new Date(Date.now() - 2 * 86400_000).toISOString();
  const oldIso = new Date(Date.now() - 90 * 86400_000).toISOString();
  const ins = db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, skill_md, updated_at, last_verified_at, install_verified_at, install_last_status, availability, verification_state, license_spdx, license_url)
    VALUES (?, ?, 'SKILL.md', ?, '许可证显示归一验证条目', 'dev', '["pdf"]', '[]', 'npx skills add acme/lic-check', '[]', '[]', '', 'prompt', 5, '# L\nbody', ?, ?, ?, 'ok', 'active', 'install_verified', ?, ?)
  `);
  ins.run("lic-stale-1", "acme/lic-stale", "lic-stale", oldIso, oldIso, oldIso, "MIT", "");
  ins.run("lic-check-1", "acme/lic-check", "lic-check", nowIso, recentIso, recentIso, "LICENSE.md", "https://github.com/acme/lic-check/blob/main/LICENSE.md");
  db.prepare("UPDATE skills SET stars = 9999 WHERE id = 'lic-stale-1'").run();

  const res = dbMod.querySkillList({ sort: "verified", repo: "acme/lic-check", limit: 10 });
  assert.equal(res.items[0].id, "lic-check-1");
  assert.equal(res.items[0].license, "", "filename pseudo-SPDX must not be surfaced as license identifier");

  const repoFiltered = dbMod.querySkillList({ sort: "verified", repo: "acme/lic-stale", limit: 10 });
  assert.deepEqual(repoFiltered.items.map((i) => i.id), ["lic-stale-1"], "repo filter binds before ORDER BY staleCutoff");

  const ranked = dbMod.querySkillList({ sort: "verified", q: "许可证显示归一验证条目", limit: 10 });
  assert.equal(ranked.items[0].id, "lic-check-1", "fresh verified skill must outrank higher-starred stale verified skill");

  const { createAppServer } = await import("../src/server.mjs");
  const srv = createAppServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const d = await fetch(`http://127.0.0.1:${srv.address().port}/api/skills/lic-check-1`).then((r) => r.json());
    assert.equal(d.meta.license, "见仓库 LICENSE", "detail meta.license should use license_url hint instead of LICENSE.md, got " + d.meta?.license);
    const html = await fetch(`http://127.0.0.1:${srv.address().port}/skill/lic-check-1`).then((r) => r.text());
    assert.ok(!html.includes("https://spdx.org/licenses/LICENSE.md"), "JSON-LD must not emit SPDX URL for filename pseudo-license");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});

test("Caddy example matches Nginx admin route scoping", () => {
  const caddy = fs.readFileSync(path.join(import.meta.dirname, "..", "deploy", "Caddyfile.example"), "utf8");
  assert.ok(caddy.includes("@admin path /api/admin/* /api/crawl /api/crawl/stop"));
  assert.ok(!caddy.includes("/api/crawl/*"));
});
