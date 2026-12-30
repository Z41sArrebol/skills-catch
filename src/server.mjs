import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { config, ROOT } from "./env.mjs";
import db, { getStats, rowToSkill, getMentionsForSkill, addVote, getVotesMap, getLastRun, getActiveExternalRun, reconcileRuns } from "./db.mjs";
import { CATEGORIES } from "./categories.mjs";
import { naturalSearch } from "./search.mjs";
import { runPipeline, crawlState, cancelPipeline } from "./pipeline.mjs";

const publicDir = path.join(ROOT, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function sendJson(res, status, data) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) {
        reject(new Error("Body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function decorateSkills(rows) {
  const mentionsStmt = db.prepare("SELECT COUNT(*) AS c FROM mentions WHERE skill_id = ?");
  const platformStmt = db.prepare("SELECT DISTINCT p.platform FROM mentions m JOIN posts p ON p.id = m.post_id WHERE m.skill_id = ?");
  const votes = getVotesMap();
  return rows.map((r) => {
    return rowToSkill(r, {
      mentionsCount: mentionsStmt.get(r.id)?.c || 0,
      platforms: platformStmt.all(r.id).map((p) => p.platform),
      votes: votes[r.id] || { up: 0, save: 0 },
    });
  });
}

function listSkills(params) {
  const category = params.get("category") || "";
  const platform = params.get("platform") || "";
  const runtime = params.get("runtime") || "";
  const discovery = params.get("discovery") || "";
  const sort = params.get("sort") || "hot";
  const q = (params.get("q") || "").trim().toLowerCase();
  const offset = Math.max(0, parseInt(params.get("offset") || "0", 10) || 0);
  const limit = Math.min(100, Math.max(1, parseInt(params.get("limit") || "60", 10) || 60));

  let rows = db.prepare("SELECT * FROM skills WHERE duplicate_of IS NULL").all();
  if (category) rows = rows.filter((r) => r.category === category);
  if (runtime) rows = rows.filter((r) => r.runtime === runtime);
  if (discovery) rows = rows.filter((r) => r.discovery === discovery);
  if (q) {
    rows = rows.filter((r) => {
      const hay = `${r.name} ${r.summary} ${r.repo} ${r.tags} ${r.needs}`.toLowerCase();
      return q.split(/\s+/).every((token) => hay.includes(token));
    });
  }

  let items = decorateSkills(rows);
  if (platform) items = items.filter((s) => s.platforms.includes(platform));

  const voteUp = (s) => s.votes?.up || 0;
  if (sort === "stars") items.sort((a, b) => b.stars - a.stars || b.mentionsCount - a.mentionsCount);
  else if (sort === "mentions") items.sort((a, b) => b.mentionsCount - a.mentionsCount || voteUp(b) - voteUp(a) || b.stars - a.stars);
  else if (sort === "recent") items.sort((a, b) => String(b.pushedAt || "").localeCompare(String(a.pushedAt || "")));
  else if (sort === "top") items.sort((a, b) => voteUp(b) - voteUp(a) || b.stars - a.stars);
  else items.sort((a, b) => ((voteUp(b) * 3 + b.mentionsCount * 4 + Math.log10(b.stars + 1) * 2) - (voteUp(a) * 3 + a.mentionsCount * 4 + Math.log10(a.stars + 1) * 2)) || b.stars - a.stars);

  const tagCounts = new Map();
  for (const s of items) for (const t of s.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const tags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 28).map(([t, c]) => ({ tag: t, count: c }));

  return { items: items.slice(offset, offset + limit), total: items.length, tags };
}

function getCategoryCounts() {
  const counts = {};
  for (const c of CATEGORIES) counts[c.key] = 0;
  for (const r of db.prepare("SELECT category, COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL GROUP BY category").all()) {
    counts[r.category] = r.c;
  }
  return counts;
}

function getCrawlStatus() {
  reconcileRuns();
  if (!crawlState.running) {
    const ext = getActiveExternalRun();
    if (ext) {
      const parsed = JSON.parse(ext.log || "[]");
      return {
        running: true,
        stage: "running",
        stageLabel: "后台跑批进程正在执行（批次 #" + ext.id + "）",
        startedAt: ext.started_at,
        finishedAt: null,
        sources: crawlState.sources,
        logs: parsed.map((entry) => (typeof entry === "object" && entry.text ? entry : { time: ext.started_at, text: String(entry) })),
        stats: JSON.parse(ext.stats || "{}"),
        error: null,
      };
    }
    if (!crawlState.logs.length) {
      const last = getLastRun();
      if (last && last.log) {
        const parsed = JSON.parse(last.log || "[]");
        const st = JSON.parse(last.stats || "{}");
        return {
          running: false,
          stage: last.status === "ok" ? "done" : "idle",
          stageLabel: last.status === "ok" ? "最近一次跑批已完成（批次 #" + last.id + "）" : "最近一次跑批状态：" + last.status,
          startedAt: last.started_at,
          finishedAt: last.finished_at,
          sources: st.sources ? Object.entries(st.sources).map(([key, count]) => ({ key, label: key, status: "ok", count })) : [],
          logs: parsed.map((entry) => (typeof entry === "object" && entry.text ? entry : { time: last.finished_at || last.started_at, text: String(entry) })),
          stats: st,
          error: null,
        };
      }
    }
  }
  return {
    running: crawlState.running,
    stage: crawlState.stage,
    stageLabel: crawlState.stageLabel,
    startedAt: crawlState.startedAt,
    finishedAt: crawlState.finishedAt,
    sources: crawlState.sources,
    logs: crawlState.logs.slice(-80),
    stats: crawlState.stats,
    error: crawlState.error,
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;

  if (req.method === "GET" && p === "/api/bootstrap") {
    reconcileRuns();
    const lastRun = getLastRun();
    const catCounts = getCategoryCounts();
    return sendJson(res, 200, {
      categories: CATEGORIES.map((c) => ({ ...c, count: catCounts[c.key] || 0 })),
      stats: getStats(),
      recentRuns: db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 8").all().map((r) => ({
        id: r.id, startedAt: r.started_at, finishedAt: r.finished_at, status: r.status, stats: JSON.parse(r.stats || "{}"), log: JSON.parse(r.log || "[]").slice(-30).map((e) => (typeof e === "string" ? e : e.text)),
      })),
      lastRun: lastRun ? { startedAt: lastRun.started_at, finishedAt: lastRun.finished_at, status: lastRun.status, stats: JSON.parse(lastRun.stats || "{}") } : null,
      crawl: getCrawlStatus(),
      modelConfigured: !!config.kimiApiKey,
    });
  }

  if (req.method === "GET" && p === "/api/skills") {
    return sendJson(res, 200, listSkills(url.searchParams));
  }

  if (req.method === "GET" && p.startsWith("/api/skills/")) {
    const id = decodeURIComponent(p.slice("/api/skills/".length));
    let row = db.prepare("SELECT * FROM skills WHERE id = ? OR (repo = ? AND path = 'SKILL.md') LIMIT 1").get(id, id);
    if (!row) return sendJson(res, 404, { error: "Skill not found" });
    const visited = new Set([row.id]);
    while (row.duplicate_of && !visited.has(row.duplicate_of)) {
      visited.add(row.duplicate_of);
      const next = db.prepare("SELECT * FROM skills WHERE id = ?").get(row.duplicate_of);
      if (!next) break;
      row = next;
    }
    const [decorated] = decorateSkills([row]);
    const mentions = getMentionsForSkill(row.id).map((m) => ({ ...m, snippet: (m.content || "").slice(0, 700) }));
    const relatedRows = db.prepare("SELECT * FROM skills WHERE category = ? AND id != ? AND duplicate_of IS NULL ORDER BY stars DESC LIMIT 6").all(row.category, row.id);
    return sendJson(res, 200, {
      skill: { ...decorated, skillMd: row.skill_md },
      mentions,
      related: decorateSkills(relatedRows),
    });
  }

  if (req.method === "POST" && p === "/api/search") {
    const body = await readBody(req);
    const result = await naturalSearch(body.query || "", { forceRerank: true });
    const votes = getVotesMap();
    return sendJson(res, 200, {
      ...result,
      items: result.items.map((s) => ({ ...s, votes: votes[s.id] || { up: 0, save: 0 } })),
      searchedCount: db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL").get().c,
    });
  }

  if (req.method === "POST" && p === "/api/feedback") {
    const body = await readBody(req);
    const { id, kind, delta = 1 } = body;
    if (!id || !["up", "save"].includes(kind)) return sendJson(res, 400, { error: "Invalid feedback" });
    const count = addVote(id, kind, delta > 0 ? 1 : -1);
    return sendJson(res, 200, { id, kind, count });
  }

  if (req.method === "POST" && p === "/api/crawl") {
    reconcileRuns();
    if (crawlState.running || getActiveExternalRun()) return sendJson(res, 409, { error: "Already running", crawl: getCrawlStatus() });
    runPipeline().catch((e) => console.error("Background pipeline error:", e.message));
    return sendJson(res, 202, { started: true, crawl: getCrawlStatus() });
  }

  if (req.method === "POST" && p === "/api/crawl/stop") {
    const ext = getActiveExternalRun();
    if (!crawlState.running && ext && ext.pid) {
      try { process.kill(ext.pid, "SIGTERM"); } catch {}
    }
    cancelPipeline();
    return sendJson(res, 200, { cancelled: true });
  }

  if (req.method === "GET" && p === "/api/crawl/status") {
    return sendJson(res, 200, getCrawlStatus());
  }

  if (req.method === "GET" && p === "/api/posts") {
    const platform = url.searchParams.get("platform") || "";
    const linkedOnly = url.searchParams.get("linked") === "1";
    const limit = Math.min(80, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    let where = "1=1";
    const args = [];
    if (platform) {
      where += " AND p.platform = ?";
      args.push(platform);
    }
    if (linkedOnly) where += " AND EXISTS (SELECT 1 FROM mentions m WHERE m.post_id = p.id)";
    const total = db.prepare(`SELECT COUNT(*) AS c FROM posts p WHERE ${where}`).get(...args).c;
    const posts = db.prepare(`
      SELECT p.*,
        (SELECT COUNT(*) FROM mentions m WHERE m.post_id = p.id) AS linked_count
      FROM posts p WHERE ${where}
      ORDER BY
        (CASE WHEN (SELECT COUNT(*) FROM mentions m WHERE m.post_id = p.id) > 0 THEN 1 ELSE 0 END) DESC,
        CASE WHEN p.platform IN ('x','reddit') THEN 0 WHEN p.platform IN ('hackernews','v2ex') THEN 1 ELSE 2 END,
        p.score DESC,
        p.fetched_at DESC
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset);
    const skillStmt = db.prepare(`
      SELECT s.id, s.name, s.category FROM mentions m JOIN skills s ON s.id = m.skill_id
      WHERE m.post_id = ? AND s.duplicate_of IS NULL
    `);
    const noteStmt = db.prepare("SELECT skill_id, note FROM mentions WHERE post_id = ?");
    return sendJson(res, 200, {
      total,
      items: posts.map((post) => {
        const noteMap = new Map(noteStmt.all(post.id).map((n) => [n.skill_id, n.note]));
        return {
          id: post.id,
          platform: post.platform,
          title: post.title,
          url: post.url,
          author: post.author,
          score: post.score,
          content: (post.content || "").slice(0, 2400),
          createdAt: post.created_at,
          skills: skillStmt.all(post.id).map((s) => ({ ...s, note: noteMap.get(s.id) || "" })),
        };
      }),
    });
  }

  return sendJson(res, 404, { error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);

    let relPath = decodeURIComponent(url.pathname);
    if (relPath === "/") relPath = "/index.html";
    const filePath = path.normalize(path.join(publicDir, relPath));
    if (!filePath.startsWith(publicDir)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const headers = { "content-type": MIME[ext] || "application/octet-stream" };
      if (ext === ".woff2" || ext === ".woff") headers["cache-control"] = "public, max-age=604800";
      res.writeHead(200, headers);
      return fs.createReadStream(filePath).pipe(res);
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  } catch (e) {
    console.error("Server error:", e);
    sendJson(res, 500, { error: e.message || "Internal server error" });
  }
});

function nextCronOccurrence(cronExpr) {
  const parts = cronExpr.trim().split(/\s+/);
  const min = Number(parts[0] || 20);
  const hour = Number(parts[1] || 3);
  if (Number.isNaN(min) || Number.isNaN(hour)) return null;
  const now = new Date();
  const next = new Date(now);
  next.setSeconds(0, 0);
  next.setMinutes(min);
  next.setHours(hour);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next;
}

function scheduleDailyCrawl() {
  const next = nextCronOccurrence(config.crawlCron);
  if (!next) return;
  const delay = Math.min(next.getTime() - Date.now(), 2 ** 31 - 1);
  setTimeout(async () => {
    if (!crawlState.running) {
      try {
        await runPipeline();
      } catch (e) {
        console.error("Scheduled crawl error:", e.message);
      }
    }
    scheduleDailyCrawl();
  }, delay).unref();
}

server.listen(config.port, "0.0.0.0", () => {
  console.log(`skills-catch listening on http://127.0.0.1:${config.port}`);
  scheduleDailyCrawl();
});
