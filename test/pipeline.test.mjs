import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-pipe-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const {
  runSourceWithTimeout, runPipeline, cancelPipeline,
  extractRecommendationsFromPosts, computeBacklogStats,
} = await import("../src/pipeline.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("source timeout truly aborts the underlying signal and returns without hanging", async () => {
  let abortedFlag = false;
  const t0 = Date.now();
  const res = await runSourceWithTimeout({
    key: "test-timeout-src", label: "Timeout Src", timeoutMs: 150, maxRetries: 0,
    fn: (signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => {
        abortedFlag = true;
        resolve([]);
      }, { once: true });
    }),
  }, { maxRetries: 0, respectBackoff: false });
  assert.ok(Date.now() - t0 < 2000, "timeout must not hang");
  assert.equal(res.status, "error");
  assert.equal(abortedFlag, true, "underlying crawler signal must receive abort()");
  const health = db.prepare("SELECT * FROM source_health WHERE source = ?").get("test-timeout-src");
  assert.equal(health.consecutive_failures, 1);
  assert.ok(health.next_retry_at, "failing source must have backoff deadline");
});

test("partial source failure still lets healthy source posts persist", async () => {
  const sources = [
    {
      key: "healthy-src", label: "Healthy", timeoutMs: 2000, maxRetries: 0,
      fn: async () => [
        { id: "healthy:1", platform: "hackernews", title: "推荐 https://github.com/acme/tool-a", content: "好用的工具 https://github.com/acme/tool-a", url: "https://news.ycombinator.com/item?id=1", author: "alice", score: 10, created_at: new Date().toISOString() },
      ],
    },
    {
      key: "broken-src", label: "Broken", timeoutMs: 2000, maxRetries: 0,
      fn: async () => { throw new Error("HTTP 403 Forbidden"); },
    },
  ];
  const stats = await runPipeline({
    sources,
    skipExternalCheck: true,
    skipCrawl: false,
    skipCodeSearch: true,
    skipLlmDedup: true,
    coreRepos: [],
    maxKimiPosts: 10,
    deps: {
      chatJson: async () => ({ items: [{ repo: "acme/tool-a", path_hint: "", note: "推荐" }] }),
      fetchRepoBundle: async (repo) => ({
        meta: { fullName: repo, stars: 100, description: "test repo", defaultBranch: "main", pushedAt: new Date().toISOString() },
        skillPaths: ["skills/tool-a/SKILL.md"],
        allSkillPaths: ["skills/tool-a/SKILL.md"],
        readmeLinks: [],
      }),
      fetchSkillMd: async () => ("---\nname: tool-a\ndescription: A tool for testing local workflows\n---\n# Tool A\nDoes things reliably with local scripts and detailed instructions for repeatable automation tasks across projects and environments.\n"),
      analyzeSkill: async (repo, p) => ({
        id: "stage-test-a", repo, path: p, name: "tool-a", summary: "用于自动化测试的技能实现方案描述",
        category: "dev", tags: ["test"], needs: ["测试"], install_cmd: "npx skills add acme/tool-a",
        clients: ["claude"], deps: [], security: "本地", runtime: "script", skill_md: "# Tool A",
        stars: 100, repo_desc: "test", pushed_at: new Date().toISOString(),
      }),
    },
  });
  assert.equal(stats.sources["healthy-src"], 1);
  assert.equal(stats.sources["broken-src"], 0);
  const post = db.prepare("SELECT * FROM posts WHERE id = 'healthy:1'").get();
  assert.ok(post, "healthy source posts must be saved even when another source fails");
  assert.equal(stats.partialCoverage, false, "fully processed small batch must not report partial coverage");
  const skill = db.prepare("SELECT * FROM skills WHERE id = 'stage-test-a'").get();
  assert.ok(skill, "staged skill must be atomically published to skills on success");
  const stagingLeft = db.prepare("SELECT COUNT(*) AS c FROM skills_stage").get().c;
  assert.equal(stagingLeft, 0);
});

test("failed model extraction leaves posts unprocessed for the next run", async () => {
  dbMod.upsertPost({ id: "fail:1", platform: "hackernews", title: "Skill https://github.com/acme/failrepo", content: "Check https://github.com/acme/failrepo", url: "https://example.com/1", author: "bob", score: 1, created_at: new Date().toISOString() });
  dbMod.upsertPost({ id: "ok:2", platform: "hackernews", title: "Skill https://github.com/acme/okrepo", content: "Check https://github.com/acme/okrepo", url: "https://example.com/2", author: "bob", score: 1, created_at: new Date().toISOString() });
  dbMod.upsertPost({ id: "nolink:3", platform: "hackernews", title: "闲聊没有任何链接", content: "只是讨论一下经验", url: "https://example.com/3", author: "bob", score: 1, created_at: new Date().toISOString() });

  const posts = db.prepare("SELECT * FROM posts WHERE id IN ('fail:1', 'ok:2', 'nolink:3')").all();
  await extractRecommendationsFromPosts(posts, 10, {
    chat: async (_sys, user) => {
      if (user.includes("acme/failrepo")) throw new Error("provider timeout");
      return { items: [{ repo: "acme/okrepo", note: "ok" }] };
    },
  });
  assert.equal(db.prepare("SELECT processed FROM posts WHERE id = 'fail:1'").get().processed, 0, "failed post must stay unprocessed");
  assert.equal(db.prepare("SELECT processed FROM posts WHERE id = 'ok:2'").get().processed, 1);
  assert.equal(db.prepare("SELECT processed FROM posts WHERE id = 'nolink:3'").get().processed, 1, "no-link post is deterministically done");
});

test("computeBacklogStats flags partial coverage and deferred counts accurately", () => {
  const s = computeBacklogStats({
    unprocessedCount: 20, candidatesCount: 15, selectedPosts: 10,
    targetRepoCount: 50, selectedRepoCount: 30,
    resolvedTaskCount: 120, finalTaskCount: 80,
  });
  assert.equal(s.partialCoverage, true);
  assert.equal(s.deferred.postsBeyondExtractLimit, 5);
  assert.equal(s.deferred.reposBeyondScanLimit, 20);
  assert.equal(s.deferred.skillsBeyondAnalyzeLimit, 40);
});

test("mid-run cancellation discards staged skills and never pollutes canonical table", async () => {
  const { stageSkill } = dbMod;
  dbMod.upsertPost({ id: "cancel:1", platform: "hackernews", title: "Tool https://github.com/acme/cancelrepo", content: "https://github.com/acme/cancelrepo", url: "https://example.com/c1", author: "c", score: 5, created_at: new Date().toISOString() });
  const beforeCanonical = db.prepare("SELECT COUNT(*) AS c FROM skills").get().c;
  const longMd = "---\nname: x\ndescription: cancel test\n---\n# Cancel\nInstructions for repeatable testing and cancellation verification across multiple modules and workflows with enough text to pass length gates.\n";

  // Pre-stage a synthetic half-finished skill under a live run, then cancel mid-run.
  const fakeRunId = dbMod.createRun();
  stageSkill(fakeRunId, {
    id: "half-baked-staged", repo: "acme/half", path: "skills/half/SKILL.md", name: "half-baked-staged",
    summary: "已写入暂存区但不应在取消后出现在正式表", category: "dev", tags: [], needs: [], deps: [], clients: [],
    security: "", runtime: "prompt", skill_md: longMd, stars: 1,
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM skills_stage WHERE run_id = ?").get(fakeRunId).c, 1);

  const stats = await runPipeline({
    skipCrawl: true,
    skipExternalCheck: true,
    skipCodeSearch: true,
    skipLlmDedup: true,
    coreRepos: [],
    sources: [],
    deps: {
      chatJson: async () => {
        cancelPipeline();
        return { items: [] };
      },
    },
  });
  assert.equal(stats.cancelled, true, "run should report cancelled");

  // clearRunStaging runs on the active runId; simulate crash/cleanup for fakeRunId too
  dbMod.clearRunStaging(fakeRunId);
  const afterCanonical = db.prepare("SELECT COUNT(*) AS c FROM skills").get().c;
  assert.equal(afterCanonical, beforeCanonical, "cancelled run must not add canonical skills");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM skills WHERE id = 'half-baked-staged'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM skills_stage").get().c, 0);
});
