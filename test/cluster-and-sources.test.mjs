import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-cluster-test-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { normalizeCopySkeleton, createPostClusterer, backfillPostClustersOnce } = await import("../src/post-cluster.mjs");
const { extractRecommendationsFromPosts } = await import("../src/pipeline/extract-posts.mjs");
const { resolveSkillInstallCmd, buildTreeSkillInstallCmd } = await import("../src/pipeline/analyze.mjs");
const { checkInstallCommandStatic } = await import("../src/trust-model.mjs");
const { computeSocialScore } = await import("../src/scoring.mjs");
const { runLocalSearchCore } = await import("../src/local-search.mjs");
const { hasActionableXSkillEvidence, parseGqlTweets } = await import("../src/crawlers/x.mjs");

const COPY_TEXT = "重磅推荐这个超好用的 Claude 技能包，一键生成专业级文档和表格，我已经实测效率翻倍，强烈推荐大家赶紧试试收藏起来！";

function resetData() {
  for (const table of [
    "mentions_stage", "repo_mentions_stage", "processed_posts_stage", "posts_stage",
    "mentions", "repo_mentions", "posts", "skills", "source_health", "pipeline_tasks",
  ]) db.prepare(`DELETE FROM ${table}`).run();
  db.prepare("DELETE FROM meta_kv WHERE key = 'cluster_backfill_v1'").run();
  dbMod.invalidateSkillCaches();
}

function seedSkill(id, repo, skillPath = "skills/pdf/SKILL.md") {
  dbMod.upsertSkill({
    id, repo, path: skillPath, name: skillPath.split("/").slice(-2, -1)[0] || "skill",
    summary: "Handle PDF documents and spreadsheet conversion workflows with repeatable structured extraction.",
    category: "office", tags: ["pdf", "excel"], needs: [], install_cmd: "", clients: ["Claude Code"],
    deps: [], security: "", runtime: "prompt",
    skill_md: "---\nname: pdf\ndescription: Handle PDF documents and spreadsheet conversion workflows\n---\n# PDF\n## Steps\nConvert PDF tables to Excel cleanly.\n".repeat(4),
    stars: 12000, repo_desc: "", pushed_at: new Date().toISOString(), discovery: "social",
  });
}

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("normalizeCopySkeleton strips links/handles/tags/emoji and ignores short text", () => {
  const a = normalizeCopySkeleton(COPY_TEXT + " https://t.co/abc123 @alice #Skill推荐");
  const b = normalizeCopySkeleton("🔥 " + COPY_TEXT + " https://github.com/other/repo @bob #AI");
  assert.ok(a.length >= 25);
  assert.equal(a, b);
  assert.equal(normalizeCopySkeleton("好用，推荐！"), "");
});

test("clusterer groups X copy-paste posts across authors and leaves non-X platforms alone", () => {
  const clusterer = createPostClusterer();
  const posts = Array.from({ length: 10 }, (_, i) => ({
    id: `x:ck-${i}`, platform: "x", author: `marketer${i}`,
    title: "", content: `${COPY_TEXT} https://github.com/anthropics/skills/tree/main/skills/pdf`,
  }));
  const keys = posts.map((p) => clusterer.keyForPost(p));
  assert.equal(new Set(keys).size, 1);
  const other = clusterer.keyForPost({ platform: "x", content: "今天研究了另一个完全不同的自动化测试框架，支持端到端浏览器回放与快照对比功能。" });
  assert.notEqual(other, keys[0]);
  assert.equal(clusterer.keyForPost({ platform: "reddit", content: posts[0].content }), "");
});

test("schema v13 persists cluster_key through upsertPost, staging and backfill", () => {
  resetData();
  for (let i = 0; i < 3; i++) {
    dbMod.upsertPost({
      id: `x:up-${i}`, platform: "x", author: `u${i}`, title: "", content: `${COPY_TEXT} https://github.com/anthropics/skills`,
      url: `https://x.com/u${i}/status/${i + 1}`, score: 5, created_at: new Date().toISOString(),
    });
  }
  dbMod.upsertPost({
    id: "reddit:normal", platform: "reddit", author: "u", title: "", content: `${COPY_TEXT} https://github.com/anthropics/skills`,
    url: "https://reddit.com/r/x/1", score: 5,
  });
  dbMod.upsertPost({
    id: "x:raw-insert", platform: "x", author: "raw", title: "", content: COPY_TEXT + " https://t.co/raw",
    url: "https://x.com/raw/status/9", score: 5,
  });
  db.prepare("UPDATE posts SET cluster_key = '' WHERE id = 'x:raw-insert'").run();
  const r = backfillPostClustersOnce();
  assert.equal(r.ran, true);
  const rows = db.prepare("SELECT id, cluster_key FROM posts ORDER BY id").all();
  const xKeys = rows.filter((x) => x.id.startsWith("x:")).map((x) => x.cluster_key);
  assert.equal(new Set(xKeys).size, 1);
  assert.equal(rows.find((x) => x.id === "reddit:normal").cluster_key, "");
});

test("extractRecommendationsFromPosts calls chat once per copy cluster and marks followers processed", async () => {
  resetData();
  seedSkill("anthropics/skills::skills/pdf", "anthropics/skills", "skills/pdf/SKILL.md");
  for (let i = 0; i < 5; i++) {
    dbMod.upsertPost({
      id: `x:fold-${i}`, platform: "x", author: `spammer${i}`, title: "",
      content: `${COPY_TEXT} https://github.com/anthropics/skills`,
      url: `https://x.com/s${i}/status/${i}`, score: 10 - i, created_at: new Date().toISOString(),
    });
  }
  let chatCalls = 0;
  await extractRecommendationsFromPosts(db.prepare("SELECT * FROM posts").all(), 20, {
    chat: async () => {
      chatCalls++;
      return { items: [{ repo: "anthropics/skills", note: "官方 PDF 技能" }] };
    },
  });
  assert.equal(chatCalls, 1);
  const unprocessed = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id LIKE 'x:fold-%' AND processed = 0").get().c;
  assert.equal(unprocessed, 0, "all cluster members marked processed");
  const followerLinks = db.prepare("SELECT COUNT(*) AS c FROM mentions WHERE post_id LIKE 'x:fold-%'").get().c;
  assert.ok(followerLinks >= 4, `followers linked to evidence-bearing repos, got ${followerLinks}`);
});

test("paused model call leaves entire copy cluster unprocessed", async () => {
  resetData();
  for (let i = 0; i < 4; i++) {
    dbMod.upsertPost({
      id: `x:pause-${i}`, platform: "x", author: `p${i}`, title: "",
      content: `${COPY_TEXT} https://github.com/acme/pause-corpus-skill`,
      url: `https://x.com/p${i}/status/${i}`, score: 5, created_at: new Date().toISOString(),
    });
  }
  await extractRecommendationsFromPosts(db.prepare("SELECT * FROM posts").all(), 20, {
    chat: async () => { throw Object.assign(new Error("budget"), { code: "BUDGET_EXCEEDED" }); },
  });
  const unprocessed = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id LIKE 'x:pause-%' AND processed = 0").get().c;
  assert.equal(unprocessed, 4, "budget pause must defer followers too");
});

test("social metrics deduplicate copy clusters across mentions and repo_mentions and exclude hot_signal", () => {
  resetData();
  seedSkill("anthropics/skills::skills/pdf", "anthropics/skills", "skills/pdf/SKILL.md");
  db.prepare("INSERT INTO source_health (source, participation) VALUES ('xhot', 'hot_signal') ON CONFLICT(source) DO UPDATE SET participation = 'hot_signal'").run();
  for (let i = 0; i < 12; i++) {
    dbMod.upsertPost({
      id: `x:hot-${i}`, platform: "x", author: `botfarm${i}`, title: "",
      content: `${COPY_TEXT} https://github.com/anthropics/skills/tree/main/skills/pdf`,
      url: `https://x.com/b${i}/status/${i}`, score: 200, likes: 200, source_key: i % 2 ? "xhot" : "x",
      created_at: new Date().toISOString(),
    });
    const pid = `x:hot-${i}`;
    db.prepare("INSERT INTO mentions (skill_id, post_id) VALUES (?, ?)").run("anthropics/skills::skills/pdf", pid);
    db.prepare("INSERT INTO repo_mentions (repo, post_id) VALUES (?, ?)").run("anthropics/skills", pid);
  }
  dbMod.invalidateSkillCaches();
  const m = dbMod.getSkillSocialMetrics().map.get("anthropics/skills::skills/pdf");
  assert.ok(m.socialAuthors <= 1, `12 accounts in 1 cluster must count as <= 1 socialAuthors, got ${m.socialAuthors}`);
  assert.equal(m.socialPlatforms, 1);
  const social = computeSocialScore(m);
  assert.ok(social <= 45, `single cluster + hot_signal must stay under 45 cap, got ${social}`);

  for (let i = 0; i < 3; i++) {
    const texts = [
      "周末花了三小时把财务发票批量识别成结构化表格，扫描件歪斜也能自动校正，附上完整工作流脚本。",
      "写论文整理文献综述时用它直接抽取五十篇摘要里的实验方法，导出的对照表省了我一整天时间。",
      "把公司十年的合同扫描件归档进知识库之前，先用它清洗页眉页脚和水印，准确率比预期高很多。",
    ];
    dbMod.upsertPost({
      id: `x:indep-${i}`, platform: "x", author: `realdev${i}`, title: "",
      content: `${texts[i]} https://github.com/anthropics/skills`,
      url: `https://x.com/r${i}/status/${i}`, score: 20, likes: 20,
      created_at: new Date().toISOString(),
    });
    db.prepare("INSERT INTO mentions (skill_id, post_id) VALUES (?, ?)").run("anthropics/skills::skills/pdf", `x:indep-${i}`);
  }
  dbMod.invalidateSkillCaches();
  const m2 = dbMod.getSkillSocialMetrics().map.get("anthropics/skills::skills/pdf");
  assert.equal(m2.socialAuthors, 4, "three independent authors add to the single cluster author");
  assert.ok(computeSocialScore(m2) > social);
});

test("pure ecosystem browse queries converge on official skills without affecting normal queries", () => {
  const rows = [
    { id: "a1", repo: "anthropics/skills", path: "skills/pdf/SKILL.md", name: "pdf", summary: "Read and extract PDF documents", category: "office", tags: ["pdf"], clients: ["Claude Code"], stars: 50000, risk_level: "low", verification_state: "install_checked", availability: "active" },
    { id: "a2", repo: "anthropics/skills", path: "skills/xlsx/SKILL.md", name: "xlsx", summary: "Create and edit Excel spreadsheets", category: "office", tags: ["xlsx"], clients: ["Claude Code"], stars: 50000, risk_level: "low", verification_state: "install_checked", availability: "active" },
    { id: "a3", repo: "anthropics/skills", path: "skills/skill-creator/SKILL.md", name: "skill-creator", summary: "Create new skills", category: "dev", tags: ["skills"], clients: ["Claude Code"], stars: 50000, risk_level: "low", verification_state: "install_checked", availability: "active" },
    { id: "b1", repo: "randomuser/unrelated-tool", path: "SKILL.md", name: "claude-helper", summary: "Claude API wrapper utilities", category: "dev", tags: ["claude"], clients: ["Claude Code"], stars: 30, risk_level: "low", availability: "active" },
  ];
  const decorate = (row, _rel, reason) => ({ id: row.id, repo: row.repo, reason, score: 0 });
  const run = (q) => runLocalSearchCore(q, rows, decorate, { diversifyByRepo: false, minRel: 0.01 });
  const r1 = run("claudeskills");
  const r2 = run("claude skills");
  const r3 = run("claude-skills");
  assert.ok(r1.items.length > 0);
  assert.deepEqual(r1.items.map((x) => x.id), r2.items.map((x) => x.id));
  assert.deepEqual(r1.items.map((x) => x.id), r3.items.map((x) => x.id));
  assert.deepEqual(r1.items.slice(0, 3).map((x) => x.id).sort(), ["a1", "a2", "a3"], "browse query surfaces official anthropics/skills entries in top 3");
  const api = run("claude api");
  assert.ok(api.items.some((x) => x.id === "b1"), "claude api still follows normal functional retrieval");
});

test("resolveSkillInstallCmd emits exact tree URL for subdirectories including slash branches", () => {
  const cmd = resolveSkillInstallCmd("openai/plugins", "plugins/cloudflare/skills/agents-sdk", "", "", "main");
  assert.equal(cmd, buildTreeSkillInstallCmd("openai/plugins", "plugins/cloudflare/skills/agents-sdk", "main"));
  assert.ok(cmd.includes("tree/main/plugins/cloudflare/skills/agents-sdk"));
  assert.ok(!cmd.includes("--skill agents-sdk"));
  const slashBranch = buildTreeSkillInstallCmd("openai/plugins", "plugins/foo/skills/bar", "feature/test");
  assert.ok(slashBranch.includes("tree/feature%2Ftest/plugins/foo/skills/bar"));
  const chk = checkInstallCommandStatic(cmd, "openai/plugins", "plugins/cloudflare/skills/agents-sdk", "");
  assert.equal(chk.ok, true);
  assert.ok(!chk.warnings.some((w) => /选择器|selector|同名/i.test(w)), `unexpected selector warning: ${chk.warnings.join(", ")}`);
});

test("X evidence filter and GraphQL retweet unwrapping keep original author and links", () => {
  assert.equal(hasActionableXSkillEvidence({ content: "推荐一个超棒的 Claude Skill，非常好用！" }), false);
  assert.equal(hasActionableXSkillEvidence({ content: "推荐 https://github.com/anthropics/skills" }), true);
  assert.equal(hasActionableXSkillEvidence({ content: "安装：npx skills add anthropics/skills" }), true);

  const out = new Map();
  parseGqlTweets({
    __typename: "Tweet",
    rest_id: "999",
    legacy: {
      full_text: "RT @orig",
      retweeted_status_result: {
        result: {
          __typename: "Tweet",
          rest_id: "123456789",
          core: { user_results: { result: { core: { screen_name: "originauthor" } } } },
          legacy: {
            full_text: "Check out this skill pack https://t.co/xyz https://github.com/anthropics/skills",
            favorite_count: 42,
            entities: { urls: [{ url: "https://t.co/xyz", expanded_url: "https://github.com/anthropics/skills" }] },
          },
        },
      },
    },
  }, out);
  assert.equal(out.size, 1);
  const t = [...out.values()][0];
  assert.equal(t.id, "x:123456789");
  assert.equal(t.author, "originauthor");
  assert.ok(t.content.includes("https://github.com/anthropics/skills"));
});
