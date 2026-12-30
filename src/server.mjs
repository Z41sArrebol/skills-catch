import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, ROOT } from "./env.mjs";
import db, { getStats, rowToSkill, getMentionsForSkill, getVotesMap, getUserVotes, toggleVote, getSkillSocialMetrics, getCachedSearch, getLastRun, getActiveExternalRun, reconcileRuns, querySkillList, getSourceHealth, pruneOldData, getTaskBacklogStats, getLlmBudgetSnapshot, listSkillsForSearch } from "./db.mjs";
import { CATEGORIES } from "./categories.mjs";
import { naturalSearch, applySearchQuery, queryFullSearchResults, getSearchIndex } from "./search.mjs";
import { runPipeline, crawlState, cancelPipeline } from "./pipeline.mjs";
import { nextCronOccurrence } from "./cron.mjs";
import {
  getClientIp, hashIp, hashIpStable, rateLimit, checkDailySearchQuota, checkDailyVoteQuota,
  isSameOrigin, isAuthorizedAdmin, cleanUntrustedText,
  isAllowedHostHeader,
} from "./security.mjs";
import { computeTrustScore, computeSocialScore, computeMaintainScore, computeQualityScore, computeBaseScore, diversifyRepoWindow } from "./scoring.mjs";

const publicDir = path.join(ROOT, "public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let data = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      data += chunk;
      if (Buffer.byteLength(data, "utf8") > maxBytes) {
        tooLarge = true;
        data = "";
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(Object.assign(new Error("请求 JSON 格式错误"), { status: 400 }));
      }
    });
    req.on("error", () => reject(Object.assign(new Error("读取请求失败"), { status: 400 })));
  });
}

function decorateSkills(rows) {
  const votes = getVotesMap();
  const social = getSkillSocialMetrics();
  return rows.map((r) => {
    const s = social.map.get(r.id) || { mentionsCount: 0, platformCount: 0, authorCount: 0, engagement: 0 };
    const platforms = social.platforms.get(r.id) || [];
    const v = votes[r.id] || { up: 0, save: 0 };
    const qualityScores = {
      trust: computeTrustScore(r.stars, r.path),
      social: computeSocialScore({ ...s, votesUp: v.up }),
      maintain: computeMaintainScore(r.pushed_at),
      quality: r.md_quality || computeQualityScore(r),
    };
    return rowToSkill(r, {
      mentionsCount: s.mentionsCount || 0,
      platforms,
      votes: v,
      qualityScores,
      baseScore: computeBaseScore(qualityScores),
    });
  });
}

function listSkills(searchParams) {
  const obj = {};
  for (const [k, v] of searchParams.entries()) obj[k] = v;
  return querySkillList(obj);
}

function getScheduleInfo() {
  try {
    const next = nextCronOccurrence(config.crawlCron);
    return { cron: config.crawlCron, nextRunAt: next ? next.toISOString() : null };
  } catch {
    return { cron: config.crawlCron, nextRunAt: null, cronError: "CRAWL_CRON 表达式格式错误，应为 5 段（分 时 日 月 周）" };
  }
}

function getSourceOverview() {
  const health = new Map(getSourceHealth().map((h) => [h.source, h]));
  const sched = getScheduleInfo();
  const platforms = [
    { key: "x", label: "X (Twitter)" },
    { key: "reddit", label: "Reddit" },
    { key: "github", label: "GitHub Issues & Topics" },
    { key: "hackernews", label: "Hacker News" },
    { key: "devto", label: "dev.to" },
    { key: "v2ex", label: "V2EX" },
    { key: "juejin", label: "掘金" },
  ];
  const postStats = db.prepare("SELECT platform, COUNT(*) AS posts, MAX(fetched_at) AS last_post_at FROM posts GROUP BY platform").all();
  const postMap = new Map(postStats.map((r) => [r.platform, r]));
  return {
    ...sched,
    dataUpdatedAt: db.prepare("SELECT MAX(updated_at) AS m FROM skills WHERE duplicate_of IS NULL").get()?.m || null,
    backlog: getTaskBacklogStats(),
    sources: platforms.map((p) => {
      const h = health.get(p.key) || {};
      const ps = postMap.get(p.key) || {};
      return {
        key: p.key,
        label: p.label,
        lastSuccessAt: h.last_success_at || null,
        lastAttemptAt: h.last_attempt_at || null,
        lastCount: h.last_count || 0,
        failCount: h.fail_count || 0,
        consecutiveFailures: h.consecutive_failures || 0,
        nextRetryAt: h.next_retry_at || null,
        lastError: h.last_error || "",
        lastPostAt: ps.last_post_at || null,
        totalPosts: ps.posts || 0,
        nextRunAt: sched.nextRunAt,
      };
    }),
  };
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

async function handleApi(req, res, url, ctx) {
  const p = url.pathname;
  const { ip, ipHash, stableIpHash, searchAbortController } = ctx;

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
      schedule: getScheduleInfo(),
      sourceOverview: getSourceOverview(),
      llmBudget: getLlmBudgetSnapshot(config.searchLlmDailyBudget, Number(process.env.CRAWL_LLM_DAILY_BUDGET || 20000)),
      backlog: getTaskBacklogStats(),
      modelConfigured: !!config.kimiApiKey,
      adminEnabled: isAuthorizedAdmin(req, ip),
    });
  }

  if (req.method === "GET" && p === "/api/sources") {
    return sendJson(res, 200, getSourceOverview());
  }

  if (req.method === "GET" && p === "/api/skills") {
    const rl = rateLimit(ip, "skills", { capacity: 60, refillPerSec: 2 });
    if (!rl.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    return sendJson(res, 200, listSkills(url.searchParams));
  }

  if (req.method === "GET" && p.startsWith("/api/skills/")) {
    const rl = rateLimit(ip, "detail", { capacity: 60, refillPerSec: 3 });
    if (!rl.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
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
    const uv = getUserVotes(stableIpHash)[row.id] || { up: 0, save: 0 };
    return sendJson(res, 200, {
      skill: { ...decorated, skillMd: row.skill_md, capabilities: decorated.capabilities, myVotes: uv },
      mentions,
      related: decorateSkills(relatedRows),
    });
  }

  if (req.method === "GET" && p === "/api/search/results") {
    const cacheKey = url.searchParams.get("key") || "";
    if (!/^[a-f0-9]{40}$/.test(cacheKey)) return sendJson(res, 400, { error: "无效的查询标识" });
    const result = getCachedSearch(cacheKey);
    if (!result) return sendJson(res, 404, { error: "缓存已过期，请重新检索" });
    const params = Object.fromEntries(url.searchParams.entries());
    const view = result._query
      ? queryFullSearchResults(result._query, params, { sharedResult: result })
      : applySearchQuery(result, params);
    return sendJson(res, 200, {
      ...view,
      mode: result.mode,
      llmApplied: result.llmApplied,
      fallbackReason: result.fallbackReason || null,
      queryInfo: result.queryInfo,
      searchedCount: result.searchedCount,
      cacheKey,
      stages: result.stages || null,
      notes: result.notes || [],
      fromCache: true,
    });
  }

  if (req.method === "POST" && p === "/api/search") {
    const body = await readBody(req);
    const query = cleanUntrustedText(body.query || "", 200);
    if (!query) return sendJson(res, 400, { error: "请输入检索需求（2-200 字）" });
    if (query.length < 2) return sendJson(res, 400, { error: "检索词太短，请输入至少 2 个字" });
    const wantsAi = body.ai === true;
    const rl = rateLimit(ip, "search", { capacity: 8, refillPerSec: 0.12 });
    if (!rl.ok) return sendJson(res, 429, { error: `检索请求过于频繁，请约 ${rl.retryAfter} 秒后重试`, retryAfter: rl.retryAfter }, { "retry-after": String(rl.retryAfter) });
    if (wantsAi && !checkDailySearchQuota(ipHash)) {
      return sendJson(res, 429, { error: "你今日的 AI 深度检索次数已达上限，可直接使用零 Token 本地检索或明日再来", quotaExceeded: true });
    }

    const timeoutMs = 36000;
    const timer = setTimeout(() => {
      if (!res.writableEnded) searchAbortController.abort();
    }, timeoutMs);
    res.on("close", () => {
      if (!res.writableEnded) searchAbortController.abort();
    });

    let result;
    try {
      result = await naturalSearch(query, { forceRerank: wantsAi, filters: body.filters || {}, signal: searchAbortController.signal });
    } catch (e) {
      result = await naturalSearch(query, { forceRerank: false, filters: body.filters || {}, skipCache: true, signal: searchAbortController.signal });
      result.fallbackReason = e?.code === "BUDGET_EXCEEDED" ? "budget_exceeded" : "error";
    } finally {
      clearTimeout(timer);
    }
    const f = body.filters || {};
    const view = queryFullSearchResults(query, { ...f, limit: 30, offset: 0 }, { sharedResult: result });
    const votes = getVotesMap();
    const cacheKey = result.cacheKey;
    return sendJson(res, 200, {
      ...view,
      mode: result.mode,
      llmApplied: result.llmApplied,
      fallbackReason: result.fallbackReason || null,
      aiRequested: wantsAi,
      fromCache: !!result.fromCache,
      queryInfo: result.queryInfo,
      searchedCount: result.searchedCount,
      cacheKey,
      notes: result.notes || [],
      stages: result.stages || null,
      items: view.items.map((s) => ({ ...s, votes: votes[s.id] || s.votes || { up: 0, save: 0 } })),
    });
  }

  if (req.method === "POST" && p === "/api/feedback") {
    const rl = rateLimit(ip, "feedback", { capacity: 20, refillPerSec: 0.5 });
    if (!rl.ok) return sendJson(res, 429, { error: "操作过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    const body = await readBody(req);
    const { id, kind } = body;
    if (!id || !["up", "save"].includes(kind)) return sendJson(res, 400, { error: "Invalid feedback" });
    if (!checkDailyVoteQuota(stableIpHash)) return sendJson(res, 429, { error: "今日投票次数已达上限" });
    const exists = db.prepare("SELECT 1 AS x FROM skills WHERE id = ?").get(String(id));
    if (!exists) return sendJson(res, 404, { error: "Skill not found" });
    const r = toggleVote(String(id), kind, stableIpHash);
    return sendJson(res, 200, { id, kind, count: r.count, active: r.active });
  }

  if (req.method === "POST" && p === "/api/crawl") {
    if (!isAuthorizedAdmin(req, ip)) return sendJson(res, 403, { error: "无权限触发抓取：需要管理口令或本机访问" });
    reconcileRuns();
    if (crawlState.running || getActiveExternalRun()) return sendJson(res, 409, { error: "Already running", crawl: getCrawlStatus() });
    runPipeline().catch((e) => console.error("Background pipeline error:", e.message));
    return sendJson(res, 202, { started: true, crawl: getCrawlStatus() });
  }

  if (req.method === "POST" && p === "/api/crawl/stop") {
    if (!isAuthorizedAdmin(req, ip)) return sendJson(res, 403, { error: "无权限中止抓取：需要管理口令或本机访问" });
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

export function createAppServer() {
  const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) {
      if (!isAllowedHostHeader(req)) return sendJson(res, 403, { error: "非法的 Host 请求头" });
      const ip = getClientIp(req);
      if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
        if (!isSameOrigin(req)) return sendJson(res, 403, { error: "跨站请求被拒绝" });
        const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
        if (ct !== "application/json") return sendJson(res, 415, { error: "Content-Type 必须为 application/json" });
        const apiLimit = rateLimit(ip, "api_post", { capacity: 30, refillPerSec: 1 });
        if (!apiLimit.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(apiLimit.retryAfter) });
      } else {
        const getLimit = rateLimit(ip, "api_get", { capacity: 240, refillPerSec: 8 });
        if (!getLimit.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(getLimit.retryAfter) });
      }
      const ctx = {
        ip,
        ipHash: hashIp(ip),
        stableIpHash: hashIpStable(ip),
        searchAbortController: new AbortController(),
      };
      return await handleApi(req, res, url, ctx);
    }

    let relPath = decodeURIComponent(url.pathname);
    if (relPath === "/") relPath = "/index.html";
    const filePath = path.resolve(publicDir, "." + relPath);
    if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
      res.writeHead(403);
      return res.end("Forbidden");
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      const headers = {
        "content-type": MIME[ext] || "application/octet-stream",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "strict-origin-when-cross-origin",
        "content-security-policy": "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      };
      if (ext === ".woff2" || ext === ".woff") headers["cache-control"] = "public, max-age=604800";
      res.writeHead(200, headers);
      return fs.createReadStream(filePath).pipe(res);
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  } catch (e) {
    if (!res.writableEnded) {
      sendJson(res, e.status || 500, { error: e.status && e.status < 500 ? e.message : "服务暂时繁忙，请稍后再试" });
    }
    if (!e.status || e.status >= 500) console.error("Server error:", e.code || e.name || "Error", e.message);
  }
  });

  return server;
}

export function scheduleCrawl() {
  const next = nextCronOccurrence(config.crawlCron);
  if (!next) {
    console.error(`Invalid CRAWL_CRON "${config.crawlCron}"; built-in scheduler disabled.`);
    return null;
  }
  const delay = Math.min(next.getTime() - Date.now(), 2 ** 31 - 1);
  setTimeout(async () => {
    if (!crawlState.running) {
      try {
        await runPipeline();
      } catch (e) {
        console.error("Scheduled crawl error:", e.message);
      }
    }
    scheduleCrawl();
  }, delay).unref();
  return next;
}

export function startServer({ port = config.port, host = config.host } = {}) {
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`skills-catch listening on http://${host}:${server.address().port}`);
    scheduleCrawl();
    const warmSearchTimer = setTimeout(() => {
      try { getSearchIndex(listSkillsForSearch()); } catch {}
    }, 800);
    warmSearchTimer.unref();
    const startupPruneTimer = setTimeout(() => {
      try { pruneOldData(); } catch {}
    }, 15_000);
    startupPruneTimer.unref();
    const cleanupTimer = setInterval(() => {
      try { pruneOldData(); } catch {}
    }, 6 * 3600 * 1000);
    cleanupTimer.unref();
  });
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) startServer();
