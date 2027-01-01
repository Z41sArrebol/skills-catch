import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tweetCreatedAt } from "../src/crawlers/common.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-post-metrics-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
globalThis.window = { neatIcon: () => "<svg></svg>" };
const { postCardHtml } = await import("../public/js/post-card.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("upsertPost persists native metrics and never wipes them on partial upsert", () => {
  const base = { id: "x:1001", platform: "x", title: "推荐 skill", url: "https://x.com/a/status/1001", author: "a", content: "body", score: 50 };
  dbMod.upsertPost({ ...base, likes: 50, comments: 12 });
  const row1 = db.prepare("SELECT score, likes, comments, stars FROM posts WHERE id = ?").get("x:1001");
  assert.equal(row1.likes, 50);
  assert.equal(row1.comments, 12);
  assert.equal(row1.stars, null);
  assert.equal(row1.score, 50);

  dbMod.upsertPost({ ...base, score: 55 });
  const row2 = db.prepare("SELECT score, likes, comments FROM posts WHERE id = ?").get("x:1001");
  assert.equal(row2.score, 55);
  assert.equal(row2.likes, 50, "partial upsert without likes must preserve existing likes");
  assert.equal(row2.comments, 12, "partial upsert without comments must preserve existing comments");

  const cols = db.prepare("PRAGMA table_info(posts_stage)").all().map((c) => c.name);
  for (const col of ["stars", "likes", "comments"]) assert.ok(cols.includes(col), `posts_stage missing ${col}`);
});

test("postCardHtml renders platform-native metrics without vague '互动' label", () => {
  const cases = [
    [{ platform: "x", id: "x:1", url: "https://x.com/u/status/1", score: 120, likes: 120, comments: 8, skills: [] }, ["赞", "120", "评论", "8"]],
    [{ platform: "reddit", id: "reddit:abc", url: "https://www.reddit.com/r/x/comments/abc/", score: 900, likes: 900, comments: 45, skills: [] }, ["赞", "900", "评论", "45"]],
    [{ platform: "github", id: "ghrepo:o/r", url: "https://github.com/o/r", score: 2000, stars: 2100, skills: [] }, ["Star", "2.1k"]],
    [{ platform: "github", id: "ghissue:99", url: "https://github.com/o/r/issues/9", score: 5, likes: 5, comments: 19, skills: [] }, ["评论", "19", "赞", "5"]],
    [{ platform: "v2ex", id: "v2ex:7", url: "https://www.v2ex.com/t/7", score: 31, comments: 31, skills: [] }, ["回复", "31"]],
    [{ platform: "hackernews", id: "hn:1", url: "https://news.ycombinator.com/item?id=1", score: 400, likes: 400, comments: 72, skills: [] }, ["积分", "400", "评论", "72"]],
  ];
  for (const [p, expectedParts] of cases) {
    const html = postCardHtml({ title: "示例标题", author: "u", content: "内容", ...p });
    for (const part of expectedParts) assert.ok(html.includes(part), `${p.platform}/${p.id} missing "${part}"`);
    assert.ok(!html.includes(">互动<") && !/\d\s*互动/.test(html), `${p.platform} still renders vague 互动 label`);
  }
});

test("x posts without created_at derive Snowflake timestamp and upsert backfills missing created_at", () => {
  assert.equal(tweetCreatedAt("x:1675626836821409792", null), "2023-07-02T22:05:44.196Z");
  assert.equal(tweetCreatedAt("x:1675626836821409792", "not-a-date"), "2023-07-02T22:05:44.196Z");
  assert.equal(tweetCreatedAt("x:bad", null), null);

  const id = "x:1675626836821409792";
  const base = { id, platform: "x", title: "Snowflake 时间测试", url: "https://x.com/a/status/1675626836821409792", author: "a", content: "body", score: 10 };
  db.prepare("INSERT INTO posts (id, platform, title, url, author, content, score, created_at, fetched_at, processed) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 0)")
    .run(id, base.platform, base.title, base.url, base.author, base.content, base.score, new Date().toISOString());
  dbMod.upsertPost({ ...base, created_at: null });
  assert.equal(db.prepare("SELECT created_at FROM posts WHERE id = ?").get(id).created_at, "2023-07-02T22:05:44.196Z");
});
