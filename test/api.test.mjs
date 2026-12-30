import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-api-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
process.env.SEARCH_DAILY_PER_IP = "1";

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { extractCapabilities } = await import("../src/capabilities.mjs");
const { createAppServer } = await import("../src/server.mjs");

const seedSkill = (id, { repo = "acme/" + id, path = "skills/" + id + "/SKILL.md", name = id, category = "dev", stars = 100, summary = "用于测试的示例技能描述", tags = ["test"], needs = ["测试场景"], runtime = "prompt", deps = [], md = "# Test\n\n## Usage\nRun commands locally." } = {}) => {
  const full = { updated_at: new Date().toISOString(), id, repo, path, name, summary, category, tags: JSON.stringify(tags), needs: JSON.stringify(needs), install_cmd: "npx skills add " + repo, clients: '["claude"]', deps: JSON.stringify(deps), security: "本地运行", runtime, stars, repo_desc: "desc", pushed_at: new Date().toISOString(), discovery: "social", skill_md: md, duplicate_of: null, capabilities_json: JSON.stringify(extractCapabilities(md, deps, "本地运行")), md_quality: 70, availability: "active", last_verified_at: new Date().toISOString() };
  db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, repo_desc, pushed_at, discovery, skill_md, duplicate_of, updated_at, capabilities_json, md_quality, availability, last_verified_at)
    VALUES (@id, @repo, @path, @name, @summary, @category, @tags, @needs, @install_cmd, @clients, @deps, @security, @runtime, @stars, @repo_desc, @pushed_at, @discovery, @skill_md, NULL, @updated_at, @capabilities_json, @md_quality, @availability, @last_verified_at)
  `).run(Object.fromEntries(Object.entries(full).filter(([k]) => k !== "duplicate_of")));
};

for (let i = 1; i <= 6; i++) {
  seedSkill("skill-" + i, { category: i % 2 === 0 ? "data" : "dev", stars: i * 100, runtime: i % 3 === 0 ? "script" : "prompt" });
}
seedSkill("offline-skill", { summary: "离线处理本地文本", md: "# Offline\nPure local text processing.", deps: [] });

const server = createAppServer();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const getJson = async (path, headers = {}) => {
  const res = await fetch(base + path, { headers });
  const body = await res.json();
  return { status: res.status, body };
};
const postJson = async (path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed };
};

test("GET /api/skills excludes skill_md and pushes down filters + pagination", async () => {
  const all = await getJson("/api/skills?limit=3&offset=0");
  assert.equal(all.status, 200);
  assert.equal(all.body.items.length, 3);
  assert.ok(all.body.total >= 6);
  assert.ok(all.body.items.every((s) => !("skillMd" in s) && !("skill_md" in s)));

  const page2 = await getJson("/api/skills?limit=3&offset=3");
  assert.ok(!page2.body.items.some((p2) => all.body.items.some((p1) => p1.id === p2.id)), "offset must advance results");

  const filtered = await getJson("/api/skills?category=data&minStars=400");
  assert.ok(filtered.body.items.every((s) => s.category === "data" && s.stars >= 400));
  assert.ok(filtered.body.total >= 1);
});

test("GET /api/skills/:id returns detail with skillMd and capabilities, and 404 for unknown id", async () => {
  const detail = await getJson("/api/skills/offline-skill");
  assert.equal(detail.status, 200);
  assert.ok(detail.body.skill.skillMd.includes("Offline"));
  assert.ok(detail.body.skill.capabilities);
  assert.equal(detail.body.skill.capabilities.offlineSafe, true);

  const missing = await getJson("/api/skills/does-not-exist-at-all");
  assert.equal(missing.status, 404);
});

test("security boundaries: Host header, Origin, Content-Type and body size limits", async () => {
  const { default: http } = await import("node:http");
  const badHost = await new Promise((resolve) => {
    const req = http.request({ hostname: "127.0.0.1", port: server.address().port, path: "/api/skills", headers: { Host: "evil.example.com" } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode }));
    });
    req.end();
  });
  assert.equal(badHost.status, 403);

  const crossOrigin = await postJson("/api/search", { query: "测试" }, { origin: "https://evil.example.com" });
  assert.equal(crossOrigin.status, 403);

  const wrongCt = await fetch(base + "/api/search", { method: "POST", headers: { "content-type": "text/plain" }, body: "query=x" });
  assert.equal(wrongCt.status, 415);

  const huge = await postJson("/api/search", { query: "x".repeat(20000) });
  assert.equal(huge.status, 413);
});

test("POST /api/search defaults to zero-token local retrieval without model calls", async () => {
  const before = db.prepare("SELECT COALESCE(SUM(calls), 0) AS c FROM llm_usage").get().c;
  const res = await postJson("/api/search", { query: "离线文本处理" });
  assert.equal(res.status, 200);
  assert.equal(res.body.mode, "local");
  assert.equal(res.body.aiRequested, false);
  assert.equal(res.body.llmApplied, false);
  const after = db.prepare("SELECT COALESCE(SUM(calls), 0) AS c FROM llm_usage").get().c;
  assert.equal(after, before, "default local search must never consume LLM budget");
});

test("search cache invalidates when index_epoch changes", async () => {
  const q = "离线本地处理文本缓存测试";
  const r1 = await postJson("/api/search", { query: q });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.fromCache, false);
  const r2 = await postJson("/api/search", { query: q });
  assert.equal(r2.body.fromCache, true);
  dbMod.bumpIndexEpoch();
  const r3 = await postJson("/api/search", { query: q });
  assert.equal(r3.body.fromCache, false, "index_epoch change must invalidate cached search result");
});

test("vote toggling is idempotent per kind and source overview exposes schedule", async () => {
  const v1 = await postJson("/api/feedback", { id: "skill-1", kind: "up" });
  assert.equal(v1.status, 200);
  assert.equal(v1.body.active, true);
  const v2 = await postJson("/api/feedback", { id: "skill-1", kind: "up" });
  assert.equal(v2.body.active, false);
  assert.equal(v2.body.count, v1.body.count - 1);

  const src = await getJson("/api/sources");
  assert.equal(src.status, 200);
  assert.equal(src.body.sources.length, 7);
  assert.ok("nextRunAt" in src.body.sources[0]);
});
