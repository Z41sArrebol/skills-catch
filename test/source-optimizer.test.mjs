import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-srcopt-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
process.env.NODE_ENV = "test";
process.env.ALLOW_LOCAL_ADMIN = "0";
process.env.ADMIN_TOKEN = "srcopt-test-admin-token";

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { createAppServer } = await import("../src/server.mjs");
const {
  validateSourceSpec, upsertCustomSource, updateSourceControl, deleteCustomSource,
  computeAdaptiveInterval, listSourceRecords, BUILTIN_SOURCES, isPrivateHostLiteral,
} = await import("../src/source-registry.mjs");
const { shouldKeepPostMention, shouldKeepRepoMention, analyzePostMentionProfile, partitionPostRepoEvidence } = await import("../src/mention-quality.mjs");
const { reconcileAllMentionEvidence, linkRepoMention } = await import("../src/repo-mentions.mjs");
const { parseRssItems, isLowSignalNoise, normalizePostUrl } = await import("../src/crawlers/generic.mjs");
const { isAbortError } = await import("../src/crawlers/common.mjs");
const { hasSkillRelevance } = await import("../src/crawlers/new-sources.mjs");
const { extractGithubUrls } = await import("../src/github.mjs");
const { runSourceWithTimeout } = await import("../src/pipeline/sources.mjs");
const { extractRecommendationsFromPosts, sortPostsForExtraction } = await import("../src/pipeline/extract-posts.mjs");

let server = null;
let base = "";

test.before(async () => {
  server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  db.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("validateSourceSpec rejects private IPs, embedded credentials, unknown keys and builtin collisions", () => {
  assert.equal(isPrivateHostLiteral("127.0.0.1"), true);
  assert.equal(isPrivateHostLiteral("10.1.2.3"), true);
  assert.equal(isPrivateHostLiteral("192.168.1.1"), true);
  assert.equal(isPrivateHostLiteral("169.254.169.254"), true);
  assert.equal(isPrivateHostLiteral("::1"), true);
  assert.equal(isPrivateHostLiteral("[::ffff:127.0.0.1]"), true);
  assert.equal(isPrivateHostLiteral("8.8.8.8"), false);

  const baseSpec = { key: "test_rss_ok", label: "测试源", kind: "rss", config: { urls: ["https://example.com/feed.xml"] } };
  assert.equal(validateSourceSpec(baseSpec).kind, "rss");
  assert.throws(() => validateSourceSpec({ ...baseSpec, key: "x" }), /冲突/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, key: "Bad ID!" }), /ID/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, key: "reddit" }), /冲突/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, kind: "ftp" }), /不支持/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, config: { urls: ["http://127.0.0.1/rss"] } }), /内网|本机/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, config: { urls: ["http://192.168.0.8/feed"] } }), /内网|本机/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, config: { urls: ["https://user:pass@example.com/feed"] } }), /凭据/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, config: { urls: ["https://example.com/feed"], evilCallback: "x" } }), /不认识/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, intervalMinutes: 5 }), /intervalMinutes/);
  assert.throws(() => validateSourceSpec({ ...baseSpec, kind: "sitemap", config: { urls: ["https://example.com/sitemap.xml"], urlPattern: "[" } }), /正则/);
});

test("upsertCustomSource, updateSourceControl and deleteCustomSource persist config and protect builtins", () => {
  const created = upsertCustomSource({
    key: "custom_demo_rss", label: "自定义演示源", kind: "rss", participation: "hot_signal",
    intervalMinutes: 120, config: { urls: ["https://example.com/atom.xml"], includeKeywords: ["Skill"] },
  }, { isNew: true });
  assert.equal(created.participation, "hot_signal");
  assert.equal(created.config.urls[0], "https://example.com/atom.xml");
  assert.throws(() => upsertCustomSource({ key: "custom_demo_rss", label: "x", kind: "rss", config: { urls: ["https://example.com/a.xml"] } }, { isNew: true }), /已存在/);

  const updated = updateSourceControl("x", { enabled: false, intervalMinutes: 240 });
  assert.equal(updated.enabled, false);
  assert.equal(updated.intervalMinutes, 240);
  assert.equal(updated.nextRunAt, null);
  updateSourceControl("x", { enabled: true });
  assert.throws(() => updateSourceControl("x", { participation: "invalid" }), /participation/);
  assert.throws(() => deleteCustomSource("x"), /内置信源不可删除/);

  deleteCustomSource("custom_demo_rss");
  assert.ok(!listSourceRecords().some((s) => s.key === "custom_demo_rss"));
});

test("mention quality gate stops mega-roundup root spread while preserving explicit sub-path and install links", () => {
  const megaPost = {
    title: "Top 50 Claude Skills 合集盘点",
    author: "collector",
    content: "1. https://github.com/anthropics/skills\n2. https://github.com/obra/superpowers\n3. https://github.com/a/b\n4. https://github.com/c/d\n5. https://github.com/e/f\n6. https://github.com/g/h",
  };
  const profile = analyzePostMentionProfile(megaPost, 40);
  assert.equal(profile.isMegaRoundup, true);
  assert.equal(shouldKeepPostMention({ postTextLower: megaPost.content.toLowerCase(), postProfile: profile, repoLow: "anthropics/skills", skillPath: "skills/pdf/SKILL.md", repoSkillCount: 20 }), false);
  assert.equal(shouldKeepPostMention({ postTextLower: megaPost.content.toLowerCase(), postProfile: profile, repoLow: "anthropics/skills", skillPath: "SKILL.md", repoSkillCount: 20 }), true);

  const explicit = "推荐 https://github.com/anthropics/skills/tree/main/skills/pdf 这个技能";
  const expProfile = analyzePostMentionProfile({ title: explicit, content: explicit }, 20);
  assert.equal(shouldKeepPostMention({ postTextLower: explicit.toLowerCase(), postProfile: expProfile, repoLow: "anthropics/skills", skillPath: "skills/pdf/SKILL.md", repoSkillCount: 20 }), true);
  assert.equal(shouldKeepPostMention({ postTextLower: explicit.toLowerCase(), postProfile: expProfile, repoLow: "anthropics/skills", skillPath: "skills/xlsx/SKILL.md", repoSkillCount: 20 }), false);
  assert.equal(shouldKeepPostMention({ postTextLower: "npx skills add anthropics/skills --skill pdf", postProfile: profile, repoLow: "anthropics/skills", skillPath: "skills/pdf/SKILL.md", repoSkillCount: 20 }), true);
  assert.equal(shouldKeepPostMention({ postTextLower: "bot posted https://github.com/anthropics/skills", postProfile: { isBot: true, isMegaRoundup: false, isListicle: false }, repoLow: "anthropics/skills", skillPath: "SKILL.md", repoSkillCount: 20 }), false);
});

test("bare root repo URLs never fan out to arbitrary sub-skills, and issue URLs are not repo recommendations", () => {
  const rootOnlyPost = "强烈推荐这个仓库 https://github.com/acme/multi-skills 非常好用";
  const rp = analyzePostMentionProfile({ title: rootOnlyPost, content: rootOnlyPost }, 1);
  assert.equal(shouldKeepPostMention({ postTextLower: rootOnlyPost.toLowerCase(), postProfile: rp, repoLow: "acme/multi-skills", skillPath: "skills/pdf/SKILL.md", repoSkillCount: 10 }), false);
  assert.equal(shouldKeepRepoMention({ postTextLower: rootOnlyPost.toLowerCase(), postProfile: rp, repoLow: "acme/multi-skills", hasRootSkill: false }), true);
  const bareWordText = "看看 github.com/acme/multi-skills 里的 pdf 技能";
  assert.equal(shouldKeepPostMention({ postTextLower: bareWordText.toLowerCase(), postProfile: rp, repoLow: "acme/multi-skills", skillPath: "skills/pdf/SKILL.md" }), false);
  assert.equal(shouldKeepPostMention({ postTextLower: "npx skills add acme/multi-skills --skill pdf", postProfile: rp, repoLow: "acme/multi-skills", skillPath: "skills/pdf/SKILL.md" }), true);
  assert.equal(shouldKeepPostMention({ postTextLower: "见 https://github.com/acme/multi-skills/issues/12 这个 skill 怎么用", postProfile: rp, repoLow: "acme/multi-skills", skillPath: "SKILL.md", repoSkillCount: 10 }), false);
  assert.deepEqual(extractGithubUrls("见 https://github.com/microsoft/vscode/issues/123").map((l) => l.repo), []);
});

test("partitionPostRepoEvidence and reconcileAllMentionEvidence separate specific mentions from repo endorsements", () => {
  const now = new Date().toISOString();
  const baseSkill = {
    summary: "处理 PDF 文档转换与提取", category: "office", tags: JSON.stringify(["pdf"]), needs: JSON.stringify(["pdf"]),
    install_cmd: "npx skills add acme/reconcile-skills", clients: '["Claude Code"]', deps: "[]", security: "本地", runtime: "prompt",
    skill_md: "# Skill\nInstructions for reconciling specific skill mentions and repository-level evidence without spreading root links to unrelated sub-skills.",
    stars: 10, updated_at: now,
  };
  dbMod.upsertSkill({ ...baseSkill, id: "rec-pdf", repo: "acme/reconcile-skills", path: "skills/pdf/SKILL.md", name: "pdf" });
  dbMod.upsertSkill({ ...baseSkill, id: "rec-xlsx", repo: "acme/reconcile-skills", path: "skills/xlsx/SKILL.md", name: "xlsx" });
  dbMod.upsertSkill({ ...baseSkill, id: "rec-root", repo: "acme/single-repo", path: "SKILL.md", name: "single-repo" });

  const subText = "具体推荐 https://github.com/acme/reconcile-skills/tree/main/skills/pdf 这个技能";
  dbMod.upsertPost({ id: "rec-post-sub", platform: "x", title: "推荐 pdf", content: subText, url: "https://x.com/rec-sub", author: "alice", score: 5, created_at: now });
  const rootText = "合集推荐 https://github.com/acme/reconcile-skills 里面技能很多";
  dbMod.upsertPost({ id: "rec-post-root", platform: "reddit", title: "仓库合集", content: rootText, url: "https://reddit.com/rec-root", author: "bob", score: 3, created_at: now });
  dbMod.upsertPost({ id: "rec-post-single", platform: "hackernews", title: "单技能仓库", content: "好用 https://github.com/acme/single-repo", url: "https://news.ycombinator.com/rec-single", author: "carol", score: 4, created_at: now });

  const repoSkills = db.prepare("SELECT id, path FROM skills WHERE repo = 'acme/reconcile-skills'").all();
  const part = partitionPostRepoEvidence({ post: { title: subText, content: subText, author: "alice" }, text: subText, repoLow: "acme/reconcile-skills", skills: repoSkills });
  assert.deepEqual(part.specific.map((s) => s.id), ["rec-pdf"]);
  assert.equal(part.repoLevel, false);

  dbMod.linkMention("rec-xlsx", "rec-post-root", "old fanout");
  dbMod.linkMention("rec-pdf", "rec-post-root", "old fanout");
  const res = reconcileAllMentionEvidence();
  assert.ok(res.specific >= 2);
  const subRows = db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-sub'").all().map((r) => r.skill_id);
  assert.deepEqual(subRows, ["rec-pdf"]);
  const rootSpecific = db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-root'").all();
  assert.equal(rootSpecific.length, 0, "root-only recommendation does not link every sub-skill");
  const rootRepos = db.prepare("SELECT repo FROM repo_mentions WHERE post_id = 'rec-post-root'").all();
  assert.deepEqual(rootRepos.map((r) => r.repo), ["acme/reconcile-skills"]);
  const singleSpecific = db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-single'").all();
  assert.deepEqual(singleSpecific.map((r) => r.skill_id), ["rec-root"], "root SKILL.md directly endorses the root skill");

  linkRepoMention("Acme/Single-Repo", "rec-post-single", "仓库");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM repo_mentions WHERE repo = 'acme/single-repo' AND post_id = 'rec-post-single'").get().c, 1);
});

test("scoped reconcileAllMentionEvidence never mutates posts outside scopePostIds", () => {
  const now = new Date().toISOString();
  dbMod.upsertPost({ id: "rec-post-in-scope", platform: "x", title: "推荐 pdf", content: "具体推荐 https://github.com/acme/reconcile-skills/tree/main/skills/xlsx 这个表格技能", url: "https://x.com/rec-scope", author: "dave", score: 2, created_at: now });
  const outsideBeforeM = db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-sub' ORDER BY skill_id").all().map((r) => r.skill_id);
  const outsideBeforeR = db.prepare("SELECT repo FROM repo_mentions WHERE post_id = 'rec-post-single' ORDER BY repo").all().map((r) => r.repo);
  reconcileAllMentionEvidence({ scopePostIds: new Set(["rec-post-in-scope"]), scopeRepos: new Set(["acme/reconcile-skills"]) });
  assert.deepEqual(db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-sub' ORDER BY skill_id").all().map((r) => r.skill_id), outsideBeforeM);
  assert.deepEqual(db.prepare("SELECT repo FROM repo_mentions WHERE post_id = 'rec-post-single' ORDER BY repo").all().map((r) => r.repo), outsideBeforeR);
  assert.deepEqual(db.prepare("SELECT skill_id FROM mentions WHERE post_id = 'rec-post-in-scope'").all().map((r) => r.skill_id), ["rec-xlsx"]);
});

test("sub-skill hints match only named leaf and --skill flags parse into subPath", async () => {
  const { postTextMentionsHint, skillMatchesHintDir } = await import("../src/mention-quality.mjs");
  assert.equal(postTextMentionsHint("推荐 /teach 这个教学技能，比 grill-me 好用", "teach"), true);
  assert.equal(postTextMentionsHint("推荐 /teach 这个教学技能", "grill-me"), false);
  assert.equal(postTextMentionsHint("安装：npx skills add mattpocock/skills --skill grill-with-docs", "grill-with-docs"), true);
  assert.equal(skillMatchesHintDir("skills/engineering/teach/SKILL.md", "teach"), true);
  assert.equal(skillMatchesHintDir("skills/engineering/grill-me/SKILL.md", "teach"), false);

  const links = extractGithubUrls("安装命令：npx skills add vercel-labs/agent-skills --skill deploy-to-vercel");
  assert.equal(links[0].repo, "vercel-labs/agent-skills");
  assert.equal(links[0].subPath, "deploy-to-vercel/SKILL.md");
});

test("Linux.do URLs keep canonical /t/topic/{id} form and skill relevance rejects reverse-engineering noise", () => {
  assert.equal(normalizePostUrl("https://linux.do/t/topic/2834831"), "https://linux.do/t/topic/2834831");
  assert.equal(normalizePostUrl("https://linux.do/t/topic/2834831/42"), "https://linux.do/t/topic/2834831");
  assert.equal(normalizePostUrl("https://linux.do/t/2834831"), "https://linux.do/t/topic/2834831");
  assert.equal(hasSkillRelevance("关于 reverse skill 问题", "python 逆向调试技能讨论", "https://github.com/a/b"), false);
  assert.equal(hasSkillRelevance("【开源】Claude Code 自用Web编程 skills： T-Tools", "推荐这个技能", "https://github.com/timzaak/web-dev-skills"), true);
  assert.equal(hasSkillRelevance("装 skill 遇到问题，求推荐设计类 SKILL", "求推荐", "没有仓库"), true);
  assert.equal(hasSkillRelevance("极客时间 Claude Code Skill 实战课 新课首发", "课程", "https://github.com/a/b"), false);
});

test("single request timeout is a retryable failure, not a global cancellation abort", () => {
  assert.equal(isAbortError(Object.assign(new Error("Request timeout after 14000ms for search.yahoo.co.jp"), { name: "TimeoutError", code: "ETIMEDOUT" })), false);
  assert.equal(isAbortError(Object.assign(new Error("Source timeout (30s)"), { code: "SOURCE_TIMEOUT" })), false);
  assert.equal(isAbortError(new DOMException("The operation was aborted due to timeout", "TimeoutError")), false);
  const ctrl = new AbortController();
  ctrl.abort();
  assert.equal(isAbortError(new Error("fetch failed"), ctrl.signal), true);
  assert.equal(isAbortError(Object.assign(new Error("Operation aborted"), { code: "ABORTED", name: "AbortError" })), true);
});

test("RSS/Atom parser and low-signal noise filter handle realistic feeds", () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title><![CDATA[开源一个 PDF 技能]]></title><link>https://linux.do/t/topic/123</link><guid>123</guid><pubDate>${new Date().toUTCString()}</pubDate><description><![CDATA[<p>支持 <a href="https://github.com/acme/pdf-skill">GitHub</a></p>]]></description></item>
  </channel></rss>`;
  const items = parseRssItems(rss);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "开源一个 PDF 技能");
  assert.ok(items[0].html.includes("github.com/acme/pdf-skill"));

  const atom = `<?xml version="1.0"?><feed><entry><id>tag:blog,1</id><title>Agent Skills 实践</title><link rel="alternate" href="https://blog.example.com/skills"/><published>${new Date().toISOString()}</published><summary>正文</summary></entry></feed>`;
  const atomItems = parseRssItems(atom);
  assert.equal(atomItems[0].url, "https://blog.example.com/skills");
  assert.equal(atomItems[0].title, "Agent Skills 实践");

  assert.equal(isLowSignalNoise("福利羊毛 抽奖 免费领额度", "速来"), true);
  assert.equal(isLowSignalNoise("抽奖送 SKILL.md 技能包", "https://github.com/acme/skill"), false);
});

test("computeAdaptiveInterval stretches idle sources and keeps productive sources frequent within bounds", () => {
  const busy = computeAdaptiveInterval(360, { perDay: 20, minMinutes: 60, maxMinutes: 1440 });
  assert.ok(busy <= 60);
  const idle = computeAdaptiveInterval(360, { perDay: 0.05, minMinutes: 60, maxMinutes: 1440 });
  assert.ok(idle >= 600);
  const failing = computeAdaptiveInterval(360, { perDay: 20, consecutiveFailures: 3, maxMinutes: 1440 });
  assert.ok(failing > 360);
  const hot = computeAdaptiveInterval(360, { perDay: 50, participation: "hot_signal", minMinutes: 120, maxMinutes: 2880 });
  assert.ok(hot >= 120);
});

test("runSourceWithTimeout handles {posts, cursor} results, tracks real newCount and isolates previewOnly", async () => {
  const src = {
    key: "test-cursor-src", label: "游标测试源", kind: "rss", participation: "editorial", timeoutMs: 3000,
    fn: async (_sig, _log, ctx) => {
      assert.equal(ctx.cursor?.seen?.[0] || "fresh", "fresh");
      return {
        posts: [
          { id: "cur:1", platform: "test-cursor-src", title: "A https://github.com/acme/s1", url: "https://example.com/1", author: "alice", content: "x", score: 1 },
          { id: "cur:1", platform: "test-cursor-src", title: "dup", url: "https://example.com/1", author: "alice", content: "x" },
        ],
        cursor: { seen: ["cur:1"] },
        parsedTotal: 5,
      };
    },
  };
  const beforePosts = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id = 'cur:1'").get().c;
  const prev = await runSourceWithTimeout(src, { previewOnly: true, maxRetries: 0, respectBackoff: false });
  assert.equal(prev.status, "ok");
  assert.equal(prev.count, 1, "duplicate ids deduplicated");
  assert.equal(beforePosts, db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id = 'cur:1'").get().c, "previewOnly never writes posts");
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM source_health WHERE source = 'test-cursor-src'").get().c, 0, "previewOnly never touches source_health");

  const r1 = await runSourceWithTimeout(src, { maxRetries: 0, respectBackoff: false });
  assert.equal(r1.count, 1);
  assert.equal(r1.newCount, 1);
  assert.ok(r1.nextRunAt);
  const savedCursor = JSON.parse(db.prepare("SELECT cursor_json FROM source_health WHERE source = 'test-cursor-src'").get().cursor_json);
  assert.deepEqual(savedCursor.seen, ["cur:1"]);

  const srcAgain = { ...src, fn: async (_s, _l, ctx) => { assert.deepEqual(ctx.cursor.seen, ["cur:1"]); return { posts: [{ id: "cur:1", platform: "test-cursor-src", title: "A", url: "https://example.com/1", author: "a" }], cursor: { seen: ["cur:1"] } }; } };
  const r2 = await runSourceWithTimeout(srcAgain, { maxRetries: 0, respectBackoff: false });
  assert.equal(r2.newCount, 0, "re-crawled same post id is not counted as new");
  const savedNext = dbMod.default.prepare("SELECT next_run_at FROM source_health WHERE source = 'test-cursor-src'").get().next_run_at;
  assert.equal(savedNext, r2.nextRunAt, "next_run_at persisted to source_health matches computed nextRunAt");
  assert.ok(Date.parse(savedNext) > Date.now() + 10 * 60_000);
});

test("preview timeout returns non-persisting partial result instead of throwing away the run", async () => {
  const src = {
    key: "test-preview-timeout", label: "超时预览源", kind: "rss", participation: "editorial", timeoutMs: 120,
    fn: async (sig) => new Promise((resolve) => {
      const t = setTimeout(() => resolve([{ id: "pt:1", platform: "rss", title: "late", url: "https://example.com/pt1" }]), 2000);
      sig?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve([{ id: "pt:1", platform: "rss", title: "late", url: "https://example.com/pt1" }]);
      }, { once: true });
    }),
  };
  const out = await runSourceWithTimeout(src, { previewOnly: true, maxRetries: 0, respectBackoff: false });
  assert.equal(out.status, "partial");
  assert.equal(out.partialTimeout, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM posts WHERE id = 'pt:1'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM source_health WHERE source = 'test-preview-timeout'").get().c, 0);
});

test("extractRecommendationsFromPosts passes ghrepo seeds with zero tokens, rescues external links and sorts strong links first", async () => {
  dbMod.upsertPost({ id: "ghrepo:acme/seedtool", platform: "github", title: "acme/seedtool (120 stars)", url: "https://github.com/acme/seedtool", author: "acme", content: "GitHub repo: https://github.com/acme/seedtool", score: 120, stars: 120, created_at: new Date().toISOString() });
  dbMod.upsertPost({ id: "rescue:1", platform: "hackernews", title: "Show HN: New SKILL.md helper", url: "https://news.ycombinator.com/item?id=99", author: "dave", content: "We built a new SKILL.md helper https://blog.example.com/post", score: 5, created_at: new Date().toISOString() });
  dbMod.upsertPost({ id: "weak:old", platform: "devto", title: "闲聊 agent skills 2023", url: "https://dev.to/x/1", author: "e", content: "聊聊 agent skills 但没有仓库也没有外链", score: 1, created_at: new Date(Date.now() - 80 * 86400_000).toISOString() });

  const posts = db.prepare("SELECT * FROM posts WHERE id IN ('ghrepo:acme/seedtool', 'rescue:1', 'weak:old')").all();
  const sorted = sortPostsForExtraction(posts);
  assert.notEqual(sorted[sorted.length - 1].id, "ghrepo:acme/seedtool");

  let chatCalls = 0;
  const results = await extractRecommendationsFromPosts(posts, 10, {
    chat: async (_sys, user) => {
      chatCalls++;
      assert.ok(user.includes("acme/rescued"));
      return { items: [{ repo: "acme/rescued", note: "外链页面中的技能" }] };
    },
    fetchExternal: async (u) => {
      assert.equal(u, "https://blog.example.com/post");
      return [{ repo: "acme/rescued", subPath: "", note: "" }];
    },
  });
  assert.equal(chatCalls, 1, "only rescued link post went to Kimi; ghrepo seed and no-link post cost zero tokens");
  const seedItem = results.find((r) => r.postId === "ghrepo:acme/seedtool");
  assert.ok(seedItem?.repoSeed);
  assert.equal(seedItem.items[0].repo, "acme/seedtool");
  const rescued = results.find((r) => r.postId === "rescue:1");
  assert.equal(rescued.items[0].repo, "acme/rescued");
  for (const id of ["ghrepo:acme/seedtool", "rescue:1", "weak:old"]) {
    assert.equal(db.prepare("SELECT processed FROM posts WHERE id = ?").get(id).processed, 1);
  }
});

test("admin source APIs enforce admin auth, persist controls and reject SSRF targets over HTTP", async () => {
  const anonPost = await fetch(base + "/api/admin/sources/control", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "x", enabled: false }),
  });
  assert.equal(anonPost.status, 403);
  assert.equal(dbMod.default.prepare("SELECT enabled FROM source_health WHERE source = 'x'").get().enabled, 1);

  const { config } = await import("../src/env.mjs");
  const hdr = { "content-type": "application/json", ...(config.adminToken ? { authorization: "Bearer " + config.adminToken } : {}) };
  const ctl = await fetch(base + "/api/admin/sources/control", {
    method: "POST", headers: hdr, body: JSON.stringify({ key: "devto", participation: "editorial", intervalMinutes: 300 }),
  });
  assert.equal(ctl.status, 200);
  const ctlBody = await ctl.json();
  assert.ok(ctlBody.sourceOverview.sources.find((s) => s.key === "devto").participation === "editorial");

  const ssrf = await fetch(base + "/api/admin/sources/save", {
    method: "POST", headers: hdr,
    body: JSON.stringify({ isNew: true, source: { key: "ssrf_test", label: "SSRF", kind: "rss", config: { urls: ["http://169.254.169.254/latest/meta-data"] } } }),
  });
  assert.equal(ssrf.status, 400);
  assert.equal(dbMod.default.prepare("SELECT COUNT(*) AS c FROM source_health WHERE source = 'ssrf_test'").get().c, 0);

  const delBuiltin = await fetch(base + "/api/admin/sources/delete", {
    method: "POST", headers: hdr, body: JSON.stringify({ key: "x" }),
  });
  assert.equal(delBuiltin.status, 400);
  assert.equal(BUILTIN_SOURCES.length, 11);
});
