import { chromium } from "playwright-core";
import { config, findChromeExecutable, httpJson, sleep } from "./env.mjs";
import { getGithubToken } from "./github.mjs";
import { httpRequest, UA as HTTP_UA } from "./env.mjs";
import db, { inTransaction } from "./db.mjs";
import { isAbortError } from "./crawlers/common.mjs";
import { discoursePostLikes } from "./crawlers/generic.mjs";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseCompactNumber(text) {
  const m = String(text || "").replace(/,/g, "").match(/([\d.]+)\s*([km])?/i);
  if (!m) return null;
  const mult = m[2]?.toLowerCase() === "m" ? 1e6 : m[2]?.toLowerCase() === "k" ? 1e3 : 1;
  return Math.round(Number(m[1]) * mult);
}

function writeBatch(updates) {
  if (!updates.length) return;
  const stmt = db.prepare(`
    UPDATE posts SET
      stars = COALESCE(?, stars),
      likes = COALESCE(?, likes),
      comments = COALESCE(?, comments)
    WHERE id = ?
  `);
  inTransaction(() => {
    for (const u of updates) stmt.run(u.stars ?? null, u.likes ?? null, u.comments ?? null, u.id);
  });
}

async function mapLimit(items, limit, fn, signal) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length && !signal?.aborted) {
      const item = items[cursor++];
      try { await fn(item); } catch (e) { if (isAbortError(e, signal)) throw e; }
      await sleep(120, signal).catch(() => {});
    }
  }));
}

async function refreshGithub(rows, signal) {
  const updates = [];
  const repoItems = rows.map((r) => ({ row: r, m: r.url.match(/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i) })).filter((x) => x.m);
  const issueItems = rows.map((r) => ({ row: r, m: r.url.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/i) })).filter((x) => x.m);
  const token = getGithubToken();
  const headers = token ? { authorization: `Bearer ${token}`, "content-type": "application/json" } : null;

  if (token) {
    const jobs = [
      ...repoItems.map((x) => ({ x, sel: "stargazerCount" })),
      ...issueItems.map((x) => ({ x, sel: "issue(number:" + Number(x.m[3]) + ") { comments { totalCount } reactions { totalCount } }" })),
    ];
    for (let i = 0; i < jobs.length && !signal?.aborted; i += 50) {
      const batch = jobs.slice(i, i + 50);
      const query = "query { " + batch.map((j, idx) =>
        `b${idx}: repository(owner:${JSON.stringify(j.x.m[1])}, name:${JSON.stringify(j.x.m[2])}) { ${j.sel} }`
      ).join(" ") + " }";
      try {
        const resp = await fetch("https://api.github.com/graphql", {
          method: "POST", headers, body: JSON.stringify({ query }), signal: signal || AbortSignal.timeout(15000),
        });
        const json = await resp.json();
        batch.forEach((j, idx) => {
          const d = json?.data?.[`b${idx}`];
          if (!d) return;
          if (d.stargazerCount != null) updates.push({ id: j.x.row.id, stars: d.stargazerCount });
          if (d.issue) updates.push({ id: j.x.row.id, likes: d.issue.reactions?.totalCount ?? null, comments: d.issue.comments?.totalCount ?? null });
        });
      } catch (e) { if (isAbortError(e, signal)) throw e; }
      await sleep(300, signal).catch(() => {});
    }
  } else {
    await mapLimit(repoItems, 4, async ({ row, m }) => {
      const d = await httpJson(`https://api.github.com/repos/${m[1]}/${m[2]}`, { proxy: false, timeoutMs: 12000, signal });
      updates.push({ id: row.id, stars: d.stargazers_count || 0 });
    }, signal);
    await mapLimit(issueItems, 4, async ({ row, m }) => {
      const d = await httpJson(`https://api.github.com/repos/${m[1]}/${m[2]}/issues/${m[3]}`, { proxy: false, timeoutMs: 12000, signal });
      updates.push({ id: row.id, likes: d.reactions?.total_count || 0, comments: d.comments || 0 });
    }, signal);
  }
  return updates;
}

async function refreshX(rows, signal) {
  const updates = [];
  await mapLimit(rows, 8, async (row) => {
    const id = row.id.split(":")[1] || row.url.match(/status\/(\d+)/)?.[1];
    if (!id) return;
    const d = await httpJson(`https://api.fxtwitter.com/status/${id}`, { proxy: true, timeoutMs: 12000, signal });
    if (d?.tweet) updates.push({ id: row.id, likes: d.tweet.likes ?? 0, comments: d.tweet.replies ?? null });
  }, signal);
  return updates;
}

async function refreshHN(rows, signal) {
  const updates = [];
  await mapLimit(rows, 8, async (row) => {
    const id = row.id.split(":")[1];
    if (!id) return;
    const [item, commentSearch] = await Promise.all([
      httpJson(`https://hn.algolia.com/api/v1/items/${id}`, { proxy: false, timeoutMs: 12000, signal }).catch(() => null),
      httpJson(`https://hn.algolia.com/api/v1/search?tags=comment,story_${id}&hitsPerPage=1`, { proxy: false, timeoutMs: 12000, signal }).catch(() => null),
    ]);
    if (item?.type === "story" || item?.title) {
      updates.push({
        id: row.id,
        likes: item?.points ?? null,
        comments: Number.isFinite(commentSearch?.nbHits) ? commentSearch.nbHits : null,
      });
    } else if (item?.type === "comment") {
      updates.push({ id: row.id, likes: -1, comments: -1 });
    }
  }, signal);
  return updates;
}

async function refreshDevto(rows, signal) {
  const updates = [];
  await mapLimit(rows, 6, async (row) => {
    const id = row.id.split(":")[1];
    if (!id) return;
    const d = await httpJson(`https://dev.to/api/articles/${id}`, { proxy: false, timeoutMs: 12000, signal });
    if (d?.id) updates.push({ id: row.id, likes: d.positive_reactions_count ?? 0, comments: d.comments_count ?? 0 });
  }, signal);
  return updates;
}

async function refreshV2ex(rows, signal) {
  const updates = [];
  await mapLimit(rows, 3, async (row) => {
    const id = row.id.split(":")[1];
    if (!id) return;
    const list = await httpJson(`https://www.v2ex.com/api/topics/show.json?id=${id}`, { proxy: true, timeoutMs: 15000, signal });
    if (Array.isArray(list) && list[0]) updates.push({ id: row.id, comments: Number(list[0].replies || 0) });
  }, signal);
  return updates;
}

async function refreshDiscourseJson(rows, signal) {
  const updates = [];
  await mapLimit(rows, 3, async (row) => {
    const m = row.url.match(/^(https?:\/\/[^/]+\/t\/(?:[^/]+\/)?(\d+))/i);
    if (!m) return;
    const origin = m[1].split("/t/")[0];
    const jsonUrl = new URL(row.url).hostname === "linux.do" ? `${origin}/t/topic/${m[2]}.json` : `${origin}/t/${m[2]}.json`;
    const res = await httpRequest(jsonUrl, {
      proxy: true, timeoutMs: 12000, signal, headers: { accept: "application/json", "user-agent": HTTP_UA },
    });
    if (!res.ok) { res.body?.cancel?.(); return; }
    const d = await res.json();
    const op = (d.post_stream?.posts || []).find((p) => p.post_number === 1) || d.post_stream?.posts?.[0] || {};
    updates.push({ id: row.id, likes: discoursePostLikes(op, d), comments: Math.max(0, Number(d.posts_count || 1) - 1) });
  }, signal);
  return updates;
}

async function withBrowserPage(fn) {
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error("Chrome/Chromium not found");
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: config.proxyUrl ? { server: config.proxyUrl } : undefined,
    args: ["--disable-blink-features=AutomationControlled", ...(config.chromeNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
  });
  try {
    const ctx = await browser.newContext({ userAgent: UA, locale: "en-US" });
    return await fn(ctx);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function refreshJuejin(rows, signal) {
  if (!rows.length) return [];
  return withBrowserPage(async (ctx) => {
    const page = await ctx.newPage();
    await page.goto(rows[0].url, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
    await sleep(1500, signal).catch(() => {});
    return page.evaluate(async (items) => {
      const out = [];
      for (const item of items) {
        const articleId = item.id.split(":")[1];
        try {
          const r = await window.fetch("https://api.juejin.cn/content_api/v1/article/detail?aid=2608&spider=0", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ article_id: articleId, req_from: 1, client_type: 2608, forbid_count: false, is_pre_load: false, need_theme: true }),
          });
          const j = await r.json();
          const info = j?.data?.article_info;
          if (info) out.push({ id: item.id, likes: Number(info.digg_count || 0), comments: Number(info.comment_count || 0) });
        } catch {}
      }
      return out;
    }, rows.map((r) => ({ id: r.id })));
  });
}

async function refreshReddit(rows, signal) {
  if (!rows.length) return [];
  const base = config.redlibBaseUrl;
  return withBrowserPage(async (ctx) => {
    const page = await ctx.newPage();
    await page.goto(base + "/r/claudeskills/top?t=all", { waitUntil: "domcontentloaded", timeout: 30000 });
    for (let i = 0; i < 15; i++) {
      const st = await page.evaluate(() => ({
        title: document.title,
        hasBtn: !!document.querySelector('form[action="/.gandalf/confirm"] button'),
        posts: document.querySelectorAll(".post").length,
      })).catch(() => ({ title: "", hasBtn: false, posts: 0 }));
      if (!st.title.startsWith("Gandalf") && st.posts > 0) break;
      if (st.hasBtn) await page.click('form[action="/.gandalf/confirm"] button[type="submit"]').catch(() => {});
      await sleep(1200, signal).catch(() => {});
    }
    const paths = rows.map((r) => {
      try { return { id: r.id, path: new URL(r.url).pathname }; } catch { return null; }
    }).filter(Boolean);
    const updates = [];
    for (let i = 0; i < paths.length && !signal?.aborted; i += 20) {
      const chunk = paths.slice(i, i + 20);
      const res = await page.evaluate(async ({ base, chunk }) => {
        const out = new Array(chunk.length);
        let cur = 0;
        await Promise.all(Array.from({ length: 4 }, async () => {
          while (cur < chunk.length) {
            const idx = cur++;
            try {
              const r = await fetch(base + chunk[idx].path, { credentials: "include" });
              const html = await r.text();
              const doc = new DOMParser().parseFromString(html, "text/html");
              const scEl = doc.querySelector(".post_score");
              const scoreText = scEl?.getAttribute("title") || [...(scEl?.childNodes || [])].find((n) => n.nodeType === 3)?.textContent?.trim() || "";
              out[idx] = { id: chunk[idx].id, scoreText, commentText: doc.querySelector("#comment_count")?.textContent || "" };
            } catch { out[idx] = null; }
          }
        }));
        return out;
      }, { base, chunk });
      for (const item of res) {
        if (!item) continue;
        const likes = parseCompactNumber(item.scoreText);
        const comments = item.commentText ? parseCompactNumber(item.commentText) : null;
        if (likes !== null || comments !== null) updates.push({ id: item.id, likes, comments });
      }
    }
    return updates;
  });
}

const REFRESHERS = {
  github: refreshGithub,
  x: refreshX,
  hackernews: refreshHN,
  devto: refreshDevto,
  v2ex: refreshV2ex,
  juejin: refreshJuejin,
  reddit: refreshReddit,
  linuxdo: refreshDiscourseJson,
  cursor_forum: refreshDiscourseJson,
  openai_forum: refreshDiscourseJson,
};

export async function refreshPostMetrics({ platforms = Object.keys(REFRESHERS), limit = 2000, signal, onLog = () => {} } = {}) {
  const summary = {};
  for (const platform of platforms) {
    const fn = REFRESHERS[platform];
    if (!fn || signal?.aborted) continue;
    const rows = db.prepare(`
      SELECT id, url FROM posts WHERE platform = ?
      ORDER BY CASE WHEN likes IS NULL OR comments IS NULL THEN 0 ELSE 1 END, fetched_at ASC
      LIMIT ?
    `).all(platform, limit);
    const t0 = Date.now();
    const updates = await fn(rows, signal);
    writeBatch(updates);
    summary[platform] = { fetched: rows.length, updated: updates.length, ms: Date.now() - t0 };
    onLog(`${platform}: ${updates.length}/${rows.length} 条指标已更新（${Date.now() - t0}ms）`);
  }
  try {
    const { reconcileAllMentionEvidence } = await import("./repo-mentions.mjs");
    reconcileAllMentionEvidence();
    const { bumpDataEpoch, invalidateSkillCaches } = await import("./db.mjs");
    bumpDataEpoch();
    invalidateSkillCaches();
  } catch {}
  return summary;
}
