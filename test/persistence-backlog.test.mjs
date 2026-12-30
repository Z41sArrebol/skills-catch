import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-persist-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { runPipeline, cancelPipeline, runSourceWithTimeout } = await import("../src/pipeline.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 250));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const mdFor = (name) => `---\nname: ${name}\ndescription: ${name} offline text helper\n---\n# ${name}\nStep by step instructions for reliable offline text processing and repeatable formatting across local files and folders.\n`;

function mockDepsForRepos(repos) {
  const repoSet = new Set(repos.map((r) => r.toLowerCase()));
  return {
    chatJson: async (_sys, user) => {
      const items = [];
      for (const r of repoSet) {
        if (user.toLowerCase().includes(r)) items.push({ repo: r, note: "社区推荐该技能" });
      }
      return { items };
    },
    fetchRepoBundle: async (repo) => ({
      meta: { fullName: repo.toLowerCase(), stars: 50, description: "local text tools", defaultBranch: "main", pushedAt: new Date().toISOString() },
      skillPaths: [`skills/${repo.split("/")[1]}/SKILL.md`],
      allSkillPaths: [`skills/${repo.split("/")[1]}/SKILL.md`],
      readmeLinks: [],
    }),
    fetchSkillMd: async (repo) => mdFor(repo.split("/")[1]),
    analyzeSkill: async (repo, p, md) => ({
      id: `${repo.toLowerCase().replace("/", "-")}-${p.split("/")[1]}`,
      repo: repo.toLowerCase(), path: p, name: repo.split("/")[1],
      summary: `离线文本处理工具 ${repo.split("/")[1]}，支持本地格式化与批处理`,
      category: "dev", tags: ["文本"], needs: ["离线格式化文本"], install_cmd: `npx skills add ${repo}`,
      clients: ["Claude Code"], deps: [], security: "纯本地运行", runtime: "prompt",
      skill_md: md, stars: 50, repo_desc: "local", pushed_at: new Date().toISOString(),
    }),
  };
}

test("pipeline tasks persist across runs and resume beyond maxRepos/maxSkills without rescanning posts", async () => {
  const repoNames = ["persistorg/alpha", "persistorg/beta", "persistorg/gamma"];
  const text = repoNames.map((r) => `https://github.com/${r}`).join(" 和 ");
  const sources = [{
    key: "persist-src", label: "PersistSrc", timeoutMs: 2000, maxRetries: 0,
    fn: async () => [{ id: "persist:post1", platform: "hackernews", title: "推荐 " + text, content: text, url: "https://example.com/p1", author: "a", score: 8, created_at: new Date().toISOString() }],
  }];
  const baseOpts = {
    skipExternalCheck: true, skipCodeSearch: true, skipLlmDedup: true, coreRepos: [],
    skipAvailabilityCheck: false, deps: mockDepsForRepos(repoNames),
  };

  const s1 = await runPipeline({ ...baseOpts, sources, maxRepos: 1, maxSkills: 1 });
  assert.equal(s1.cancelled, false);
  assert.equal(db.prepare("SELECT processed FROM posts WHERE id = 'persist:post1'").get().processed, 1, "post marked processed only after repo tasks persisted");
  const remainingRepos = dbMod.getPipelineTasks({ kind: "repo", status: ["pending", "failed"] });
  const remainingRepoKeys = remainingRepos.map((t) => t.repo).sort();
  assert.deepEqual(remainingRepoKeys, ["persistorg/beta", "persistorg/gamma"]);
  assert.equal(s1.partialCoverage, true);
  assert.ok(s1.backlog.pendingRepoTasks >= 2);
  const links = db.prepare("SELECT COUNT(*) AS c FROM pipeline_task_posts WHERE post_id = 'persist:post1'").get().c;
  assert.ok(links >= 2, "provenance rows retained for unfinished tasks");
  const afterRun1Count = db.prepare("SELECT COUNT(*) AS c FROM skills").get().c;
  assert.equal(afterRun1Count, 1);

  // Second run: posts already processed, only persisted repo/skill queue drives progress.
  let chatCalled = 0;
  const deps2 = { ...baseOpts.deps, chatJson: async () => { chatCalled++; return { items: [] }; } };
  const s2 = await runPipeline({ ...baseOpts, deps: deps2, skipCrawl: true, maxRepos: 10, maxSkills: 10 });
  assert.equal(chatCalled, 0, "second run resumes persisted tasks without re-running LLM post extraction");
  assert.equal(s2.skillsAnalyzed, 2, "remaining two repos analyzed on next run");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL").get().c, 3);
  assert.equal(dbMod.getTaskBacklogStats().pendingRepoTasks, 0);
  assert.equal(dbMod.getTaskBacklogStats().pendingSkillTasks, 0);

  // Skill-level limit persistence.
  dbMod.upsertPost({ id: "skill-cap:1", platform: "hackernews", title: "https://github.com/multiorg/big", content: "https://github.com/multiorg/big", url: "https://example.com/m", author: "b", score: 1, created_at: new Date().toISOString() });
  const multiPaths = ["a", "b", "c"].map((n) => `skills/${n}/SKILL.md`);
  const multiDeps = {
    ...baseOpts.deps,
    chatJson: async () => ({ items: [{ repo: "multiorg/big", note: "合集" }] }),
    fetchRepoBundle: async () => ({
      meta: { fullName: "multiorg/big", stars: 20, defaultBranch: "main" },
      skillPaths: multiPaths, allSkillPaths: multiPaths, readmeLinks: [],
    }),
    fetchSkillMd: async (_r, _b, p) => mdFor(p.split("/")[1]),
    analyzeSkill: async (repo, p, md) => ({
      id: "multi-" + p.split("/")[1], repo: repo.toLowerCase(), path: p, name: p.split("/")[1],
      summary: "独立多技能路径处理方案说明文本", category: "dev", tags: [], needs: [], install_cmd: "",
      clients: [], deps: [], security: "本地", runtime: "prompt", skill_md: md, stars: 20,
    }),
  };
  const r1 = await runPipeline({ ...baseOpts, deps: multiDeps, skipCrawl: true, maxRepos: 5, maxSkills: 1 });
  assert.equal(r1.skillsAnalyzed, 1);
  const pendingSkill = dbMod.getPipelineTasks({ kind: "skill", status: ["pending"] });
  assert.ok(pendingSkill.length >= 2, `expected deferred skill tasks persisted, got ${pendingSkill.length}`);
  const r2 = await runPipeline({ ...baseOpts, deps: multiDeps, skipCrawl: true, maxRepos: 5, maxSkills: 20 });
  assert.ok(r2.skillsAnalyzed >= 2);
  assert.equal(dbMod.getPipelineTasks({ kind: "skill", status: ["pending"] }).length, 0);
});

test("cancelled run leaves zero cross-table side effects (posts, cache, availability, source health, tasks)", async () => {
  dbMod.upsertSkill({
    id: "existing-avail-skill", repo: "existco/live", path: "skills/live/SKILL.md", name: "live-skill",
    summary: "已有在线技能的稳定描述", category: "dev", tags: [], needs: [], install_cmd: "", clients: [], deps: [],
    security: "", runtime: "prompt", skill_md: mdFor("live-skill"), stars: 10, availability: "active",
  });
  const postsBefore = db.prepare("SELECT COUNT(*) AS c FROM posts").get().c;
  const healthBefore = db.prepare("SELECT COUNT(*) AS c FROM source_health").get().c;
  const cacheBefore = db.prepare("SELECT COUNT(*) AS c FROM repo_cache").get().c;
  const tasksBefore = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks").get().c;

  const sources = [
    {
      key: "cancel-ok-src", label: "OKSrc", timeoutMs: 2000, maxRetries: 0,
      fn: async () => [{ id: "cancelrun:new1", platform: "hackernews", title: "https://github.com/cancelco/missingrepo", content: "https://github.com/cancelco/missingrepo", url: "https://example.com/c1", author: "x", score: 1, created_at: new Date().toISOString() }],
    },
    {
      key: "cancel-bad-src", label: "BadSrc", timeoutMs: 2000, maxRetries: 0,
      fn: async () => { throw new Error("HTTP 502 Bad Gateway"); },
    },
  ];
  const deps = {
    ...mockDepsForRepos(["cancelco/missingrepo"]),
    chatJson: async () => {
      // Cancel right after extraction produced candidate repo tasks in staging.
      cancelPipeline();
      return { items: [{ repo: "cancelco/missingrepo", note: "推荐" }] };
    },
  };
  const stats = await runPipeline({ sources, deps, skipExternalCheck: true, skipCodeSearch: true, skipLlmDedup: true, coreRepos: [] });
  assert.equal(stats.cancelled, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM posts").get().c, postsBefore, "staged posts rolled back");
  assert.equal(db.prepare("SELECT id FROM posts WHERE id = 'cancelrun:new1'").get(), undefined);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM source_health").get().c, healthBefore, "staged source health rolled back");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM repo_cache").get().c, cacheBefore, "staged repo cache rolled back");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks").get().c, tasksBefore, "staged tasks rolled back");
  assert.equal(dbMod.getSkillById("existing-avail-skill").availability, "active");
  for (const t of dbMod.STAGING_TABLES) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c, 0, `${t} must be clean after cancel`);
  }
});

test("failed source and missing repo/path states publish atomically together on success", async () => {
  const sources = [
    {
      key: "pub-bad-src", label: "PubBad", timeoutMs: 2000, maxRetries: 0,
      fn: async () => { throw new Error("HTTP 403 Forbidden"); },
    },
    {
      key: "pub-ok-src", label: "PubOK", timeoutMs: 2000, maxRetries: 0,
      fn: async () => [{ id: "pubok:1", platform: "hackernews", title: "https://github.com/goneorg/deleted-repo", content: "https://github.com/goneorg/deleted-repo", url: "https://example.com/pok1", author: "z", score: 3, created_at: new Date().toISOString() }],
    },
  ];
  const deps = {
    chatJson: async () => ({ items: [{ repo: "goneorg/deleted-repo", note: "推荐" }] }),
    fetchRepoBundle: async () => null,
  };
  const stats = await runPipeline({
    sources, deps, skipExternalCheck: true, skipCodeSearch: true, skipLlmDedup: true, coreRepos: [],
  });
  assert.equal(stats.cancelled, false);
  const h = db.prepare("SELECT * FROM source_health WHERE source = 'pub-bad-src'").get();
  assert.equal(h.consecutive_failures, 1);
  assert.ok(h.next_retry_at);
  assert.ok(db.prepare("SELECT * FROM source_health WHERE source = 'pub-ok-src'").get().last_success_at);
  assert.equal(db.prepare("SELECT processed FROM posts WHERE id = 'pubok:1'").get().processed, 1);
  assert.ok(dbMod.getPipelineTasks({ kind: "repo", status: "done" }).some((t) => t.repo === "goneorg/deleted-repo"));
});

test("pre-aborted signal cancels runSourceWithTimeout without recording failure or backoff", async () => {
  const before = db.prepare("SELECT * FROM source_health WHERE source = 'pre-abort-src'").get();
  const res = await runSourceWithTimeout({
    key: "pre-abort-src", label: "PreAbort", timeoutMs: 500, maxRetries: 0,
    fn: async () => [{ id: "never", url: "https://example.com" }],
  }, { parentSignal: AbortSignal.abort(), maxRetries: 0, respectBackoff: false });
  assert.equal(res.status, "cancelled");
  const after = db.prepare("SELECT * FROM source_health WHERE source = 'pre-abort-src'").get();
  assert.deepEqual(after, before);
});

test("task retry uses exponential backoff and parks after repeated failures", () => {
  const key = dbMod.taskKeyOf("repo", "flakyorg/flaky");
  dbMod.enqueuePipelineTask({ kind: "repo", repo: "flakyorg/flaky", priority: 1 });
  for (let i = 1; i <= 5; i++) {
    const runId = dbMod.createRun();
    dbMod.stageTaskOutcome(runId, "repo", key, "retry", { nextRetryAt: Date.now() + 60000 * i, lastError: "HTTP 503" });
    dbMod.applyTaskOutcomes(runId);
    const row = dbMod.getPipelineTasks({ kind: "repo", status: ["failed", "parked"] }).find((t) => t.targetKey === key);
    assert.equal(row.attempts, i);
    assert.ok(row.nextRetryAt > Date.now());
    assert.equal(row.status, i < 5 ? "failed" : "failed");
  }
  const run6 = dbMod.createRun();
  dbMod.stageTaskOutcome(run6, "repo", key, "retry", { nextRetryAt: Date.now() + 60000, lastError: "HTTP 503" });
  dbMod.applyTaskOutcomes(run6);
  assert.equal(db.prepare("SELECT status FROM pipeline_tasks WHERE kind = 'repo' AND target_key = ?").get(key).status, "parked");
  assert.equal(dbMod.getTaskBacklogStats().parkedTasks >= 1, true);
  dbMod.requeueParkedTasks(10);
  assert.equal(db.prepare("SELECT status FROM pipeline_tasks WHERE kind = 'repo' AND target_key = ?").get(key).status, "pending");
});
