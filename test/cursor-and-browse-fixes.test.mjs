import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-fixes-test-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
process.env.SOURCE_AUTO_SCHEDULE = "0";

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { getSourceDef } = await import("../src/pipeline/sources.mjs");
const { crawlGithubRepoDiscovery } = await import("../src/crawlers/githubRepos.mjs");
const { detectEcoBrowseQuery, runLocalSearchCore } = await import("../src/local-search.mjs");
const { createAppServer } = await import("../src/server.mjs");

const noopSleep = async () => {};
let server = null;
let baseUrl = "";

function fakeRepo(name, stars = 10) {
  const [owner, repo] = name.split("/");
  return {
    full_name: `${owner}/${repo}`, html_url: `https://github.com/${owner}/${repo}`,
    stargazers_count: stars, owner: { login: owner }, topics: ["claude-skills"], description: "SKILL.md repo",
  };
}

test.before(async () => {
  server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  db.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("github builtin runner propagates repo discovery cursor and merges issues", async () => {
  const src = getSourceDef("github");
  const prevPages = { "stars|topic:claude-skill": 4, "updated|topic:codex-skills": 2 };
  const searchUrls = [];
  const deps = {
    sleep: noopSleep,
    ghFetch: async (endpoint) => {
      searchUrls.push(endpoint);
      if (endpoint.startsWith("/search/issues")) {
        return {
          status: 200,
          text: JSON.stringify({
            items: [{
              id: 777, title: "推荐一个 skill https://github.com/acme/one", body: "安装 npx skills add acme/one",
              html_url: "https://github.com/acme/one/issues/1", user: { login: "alice" }, reactions: { total_count: 3 },
              created_at: new Date().toISOString(),
            }],
          }),
        };
      }
      return { status: 200, text: JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => fakeRepo(`o${i}/r${i}`)) }) };
    },
    httpJson: async () => ({ data: { search: { nodes: [] } } }),
    fetchRawReadme: async () => "",
  };
  const res = await src.fn(null, () => {}, { cursor: { pages: prevPages, cursorIndex: 0 }, deps });
  assert.ok(Array.isArray(res.posts));
  assert.ok(res.posts.some((p) => p.id === "ghissue:777"), "issue search results included");
  assert.ok(res.posts.some((p) => p.id === "ghrepo:o0/r0"), "repo search results included");
  assert.ok(res.cursor && typeof res.cursor.pages === "object", "runner must return cursor object");
  assert.equal(res.cursor.pages["stars|topic:claude-skill"], 5, "returned page advances to page 5");
  assert.equal(res.cursor.pages["updated|topic:codex-skills"], 2, "unvisited topic cursor preserved");
  assert.ok(searchUrls.some((u) => u.startsWith("/search/repositories")) && searchUrls.some((u) => u.startsWith("/search/issues")));
});

test("crawlGithubRepoDiscovery preserves unvisited pages and cursor rotation across calls", async () => {
  const prevPages = { "stars|topic:claude-skill": 3, "stars|topic:claude-skills": 6 };
  const res = await crawlGithubRepoDiscovery(null, () => {}, { cursor: { pages: prevPages, cursorIndex: 2 } }, {
    sleep: noopSleep,
    ghFetch: async () => ({ status: 200, text: JSON.stringify({ items: Array.from({ length: 50 }, (_, i) => fakeRepo(`x/r${i}`, 5)) }) }),
    fetchRawReadme: async () => "",
  });
  assert.equal(res.cursor.pages["stars|topic:claude-skills"], 6, "topic not visited this round keeps its page");
  assert.equal(res.cursor.pages["stars|topic:claude-skill"], 4, "visited topic starts from prevPages 3 and advances to 4");
});

test("repo discovery stops searching when GitHub search rate budget drops below 5", async () => {
  let repoSearchCalls = 0;
  const prevPages = { "stars|topic:claude-skills": 3 };
  const res = await crawlGithubRepoDiscovery(null, () => {}, { cursor: { pages: prevPages, cursorIndex: 0 } }, {
    sleep: noopSleep,
    getGithubUsageStats: () => ({ rateLimit: { search: { remaining: 3, limit: 30, reset: Math.floor(Date.now() / 1000) + 120 } } }),
    ghFetch: async (endpoint) => {
      if (endpoint.startsWith("/search/repositories")) repoSearchCalls++;
      return { status: 200, text: JSON.stringify({ items: [] }) };
    },
    fetchRawReadme: async () => "",
  });
  assert.equal(repoSearchCalls, 0, "no search request sent when remaining < 5");
  assert.equal(res.cursor.pages["stars|topic:claude-skills"], 3, "cursor page untouched on early brake");
  assert.equal(res.cursor.cursorIndex, 0, "topic rotation offset untouched on early brake");
});

test("repo discovery caps curated seeds across all lists and keeps hardened seeds", async () => {
  const bigList = Array.from({ length: 600 }, (_, i) => `https://github.com/acme-org-${i}/skill-repo-${i}`).join("\n");
  const res = await crawlGithubRepoDiscovery(null, () => {}, {}, {
    sleep: noopSleep,
    ghFetch: async () => ({ status: 200, text: JSON.stringify({ items: [] }) }),
    fetchRawReadme: async () => bigList,
  });
  const curatedPosts = res.posts.filter((p) => p.id.startsWith("ghrepo:"));
  assert.ok(curatedPosts.length <= 280, `curated seeds capped globally, got ${curatedPosts.length}`);
  assert.ok(curatedPosts.length >= 100, "curated list seeds still substantial");
  assert.ok(curatedPosts.some((p) => p.id === "ghrepo:anthropics/skills"));
});

test("/api/posts folds copy clusters via ROW_NUMBER with exact total and representative selection", async () => {
  for (const t of ["mentions", "posts"]) db.prepare(`DELETE FROM ${t}`).run();
  const body = "刚发现一个特别实用的 Claude Code 技能包，可以一键把杂乱的会议记录整理成结构化纪要，推荐给大家试试！ https://github.com/acme/fold";
  for (let i = 0; i < 6; i++) {
    dbMod.upsertPost({
      id: `x:rn-${i}`, platform: "x", author: `author${i}`, title: "", content: body,
      url: `https://x.com/a/status/${i + 1}`, score: 10, likes: i === 2 ? 500 : 10,
      created_at: new Date(Date.now() - i * 1000).toISOString(),
    });
  }
  for (const id of ["reddit:a", "reddit:b"]) {
    dbMod.upsertPost({ id, platform: "reddit", author: "u", title: id, content: id, url: `https://reddit.com/${id}`, score: 5 });
  }
  const page1 = await (await fetch(`${baseUrl}/api/posts?limit=2&offset=0`)).json();
  const page2 = await (await fetch(`${baseUrl}/api/posts?limit=2&offset=2`)).json();
  assert.equal(page1.total, 3, "6 clustered posts fold to 1 plus 2 unclustered = 3 total");
  const allIds = [...page1.items.map((x) => x.id), ...page2.items.map((x) => x.id)];
  assert.equal(new Set(allIds).size, 3);
  const clusterRep = page1.items.find((x) => x.dupCount === 5) || page2.items.find((x) => x.dupCount === 5);
  assert.ok(clusterRep, "cluster representative present with dupCount = 5");
  assert.equal(clusterRep.id, "x:rn-2", "highest-like post in cluster chosen as representative");
});

test("ecosystem browse covers claudecode/cursor/gemini, narrow official lists, compatibility evidence", () => {
  assert.deepEqual(detectEcoBrowseQuery("claudecode skills").clients, ["claude"]);
  assert.deepEqual(detectEcoBrowseQuery("claude code skills").clients, ["claude"]);
  assert.deepEqual(detectEcoBrowseQuery("cursor skills").clients, ["cursor"]);
  assert.deepEqual(detectEcoBrowseQuery("cursor-skills").clients, ["cursor"]);
  assert.deepEqual(detectEcoBrowseQuery("geminiskills").clients, ["gemini"]);
  assert.deepEqual(detectEcoBrowseQuery("gemini cli skills").clients, ["gemini"]);
  assert.equal(detectEcoBrowseQuery("claude api"), null);
  assert.equal(detectEcoBrowseQuery("cursor rules"), null);

  const base = { category: "dev", tags: [], clients: [], stars: 100, risk_level: "low", verification_state: "install_checked", availability: "active" };
  const rows = [
    { ...base, id: "cookbook", repo: "anthropics/claude-cookbooks", path: "SKILL.md", name: "cookbook-helper", summary: "Claude API cookbook helper skills", skill_md: "---\nname: cookbook-helper\ncompatibility: Claude\n---\n" },
    { ...base, id: "off-other", repo: "anthropics/skills", path: "skills/internal-comms/SKILL.md", name: "internal-comms", summary: "Write internal communications", skill_md: "---\nname: internal-comms\n---\n" },
    { ...base, id: "off-pdf", repo: "anthropics/skills", path: "skills/pdf/SKILL.md", name: "pdf", summary: "Handle PDF files", skill_md: "---\nname: pdf\n---\n" },
    { ...base, id: "cursor-compat", repo: "acme/cursor-pack", path: "skills/cursor-flow/SKILL.md", name: "cursor-flow", summary: "Editor workflow skills", skill_md: "---\nname: cursor-flow\ncompatibility: Designed for Cursor and .cursor/rules\n---\n# Cursor workflow skills\n" },
    { ...base, id: "codex-only", repo: "acme/codex-pack", path: "skills/codex-only/SKILL.md", name: "codex-only", summary: "Codex skills collection", clients: ["Cursor"], skill_md: "---\nname: codex-only\ncompatibility: Only for OpenAI Codex CLI\n---\n" },
  ];
  const run = (q) => runLocalSearchCore(q, rows, (r) => ({ id: r.id, repo: r.repo }), { diversifyByRepo: false, minRel: 0.01 });
  const claudeRes = run("claude skills");
  const claudeIds = claudeRes.items.map((x) => x.id);
  assert.deepEqual(claudeIds.slice(0, 2).sort(), ["off-other", "off-pdf"].sort(), "official items share same base authority without hardcoded name bonus");
  assert.ok(!claudeIds.includes("codex-only"), "skill explicitly restricted to Codex excluded from Claude browse");

  const cursorIds = run("cursor skills").items.map((x) => x.id);
  assert.ok(cursorIds.includes("cursor-compat"), "frontmatter compatibility evidence surfaces Cursor skill");
  assert.ok(!cursorIds.includes("off-pdf"), "Claude official library not treated as Cursor official library");
});
