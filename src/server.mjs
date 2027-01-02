import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { config, ROOT } from "./env.mjs";
import db, { getStats, rowToSkill, getVotesMap, toggleVote, getSkillSocialMetrics, getCachedSearch, getLastRun, getActiveExternalRun, reconcileRuns, querySkillList, getSourceHealth, pruneOldData, getTaskBacklogStats, getLlmBudgetSnapshot, listSkillsForSearch, backfillSourceHealthFromHistory, backfillInitialTrustFields, refreshAllVerificationStates, recordAdminAudit, cleanHistoricalMentionSpam, DATA_DIR } from "./db.mjs";
import { backfillPostClustersOnce } from "./post-cluster.mjs";
import {
  handleTrustApi, buildFullSkillDetailPayload, renderSkillPageHtml, renderSitemapXml,
  getCachedHealthReport, recordEvent, issueEventTokensForSkills, resolveCanonicalRow,
} from "./api-trust.mjs";
import { getGithubUsageStats } from "./github.mjs";
import { logEvent, flushLogsNow } from "./logger.mjs";
import { createOnlineBackup, maybeRunScheduledBackup } from "./db-backup.mjs";
import { CATEGORIES } from "./categories.mjs";
import { naturalSearch, applySearchQuery, queryFullSearchResults, getSearchIndex, warmSemanticSearch, getSignalsFromResult, runLocalViewSearch } from "./search.mjs";
import { recordSearchHistory, pruneSearchHistory, getSearchHistoryStats, ensureSeedHistorySeeded } from "./search-history.mjs";
import { getSemanticStatus } from "./semantic-search.mjs";
import { runPipeline, runSourceBatch, crawlState, cancelPipeline } from "./pipeline.mjs";
import { listSourceRecords, ensureBuiltinSourcesRegistered, updateSourceControl, upsertCustomSource, deleteCustomSource, validateSourceSpec, assertSourceNetworkTargets, SOURCE_KIND_META, PARTICIPATION_MODES } from "./source-registry.mjs";
import { getSourceDef, buildSourceDef, runSourceWithTimeout } from "./pipeline/sources.mjs";
import { extractGithubUrls } from "./github.mjs";
import { nextCronOccurrence } from "./cron.mjs";
import { renderVersionedIndexHtml, readVersionedPublicFile } from "./static-assets.mjs";
import {
  getClientIp, hashIp, hashIpMonthly, hashIpMonthlyPrev, rateLimit, checkDailyVoteQuota,
  isSameOrigin, isAuthorizedAdmin, cleanUntrustedText, hashIpStable, clientIpGroup,
  isAllowedHostHeader, resolvePublicOrigin,
} from "./security.mjs";
import { computeTrustScore, computeSocialScore, computeMaintainScore, computeQualityScore, computeBaseScore, diversifyRepoWindow } from "./scoring.mjs";

const publicDir = path.join(ROOT, "public");
const sitemapGzipCache = new Map();

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(String(value || ""));
  } catch {
    throw Object.assign(new Error("URL 编码不合法"), { status: 400 });
  }
}

function wantsGzip(res) {
  return /\bgzip\b/.test(String(res.req?.headers?.["accept-encoding"] || ""));
}

function gzipCached(key, buf) {
  let entry = sitemapGzipCache.get(key);
  if (!entry) {
    entry = { buf: zlib.gzipSync(buf, { level: 6 }), raw: buf };
    if (sitemapGzipCache.size >= 64) sitemapGzipCache.delete(sitemapGzipCache.keys().next().value);
    sitemapGzipCache.set(key, entry);
  }
  return entry;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const bodyBuf = Buffer.from(JSON.stringify(data), "utf8");
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extraHeaders,
  };
  if (bodyBuf.length >= 4096 && wantsGzip(res) && !res.writableEnded && !res.destroyed) {
    headers["content-encoding"] = "gzip";
    headers["vary"] = "Accept-Encoding";
    res.writeHead(status, headers);
    const gz = zlib.createGzip({ level: 6 });
    gz.on("error", () => { if (!res.destroyed) res.destroy(); });
    res.on("close", () => { if (!res.writableEnded) gz.destroy(); });
    gz.pipe(res);
    gz.end(bodyBuf);
    return;
  }
  headers["content-length"] = String(bodyBuf.length);
  res.writeHead(status, headers);
  res.end(bodyBuf);
}

function sendHtml(res, status, html, cspHash = "") {
  let bodyBuf = Buffer.from(html, "utf8");
  const ldHashes = [];
  for (const m of html.matchAll(/<script[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/g)) {
    ldHashes.push(`'sha256-${crypto.createHash("sha256").update(m[1]).digest("base64")}'`);
  }
  const scriptSrc = [`'self'`, cspHash, ...ldHashes].filter(Boolean).join(" ");
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "content-security-policy": `default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src ${scriptSrc}; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
  };
  if (bodyBuf.length >= 1024 && wantsGzip(res) && !res.writableEnded && !res.destroyed) {
    headers["content-encoding"] = "gzip";
    headers["vary"] = "Accept-Encoding";
    res.writeHead(status, headers);
    const gz = zlib.createGzip({ level: 6 });
    gz.on("error", () => { if (!res.destroyed) res.destroy(); });
    res.on("close", () => { if (!res.writableEnded) gz.destroy(); });
    gz.pipe(res);
    gz.end(bodyBuf);
    return;
  }
  headers["content-length"] = String(bodyBuf.length);
  res.writeHead(status, headers);
  res.end(bodyBuf);
}

const apiTimings = [];
function recordApiTiming(ms) {
  apiTimings.push(ms);
  if (apiTimings.length > 300) apiTimings.shift();
}

function sendBufferText(res, status, contentType, text) {
  let buf = Buffer.from(text, "utf8");
  const headers = { "content-type": contentType, "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" };
  if (buf.length >= 1024 && wantsGzip(res)) {
    buf = contentType.startsWith("application/xml")
      ? gzipCached("xml:" + crypto.createHash("sha1").update(text).digest("hex"), buf).buf
      : zlib.gzipSync(buf, { level: 6 });
    headers["content-encoding"] = "gzip";
    headers["vary"] = "Accept-Encoding";
  }
  headers["content-length"] = String(buf.length);
  res.writeHead(status, headers);
  res.end(buf);
}

function readBody(req, maxBytes = 16384, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"] || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.pause();
      reject(Object.assign(new Error("请求体过大"), { status: 413, closeConnection: true }));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => finish(Object.assign(new Error("请求体读取超时"), { status: 408 })), timeoutMs);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      req.off("error", onError);
    }
    function finish(err, value) {
      if (done) return;
      done = true;
      cleanup();
      if (err) {
        err.closeConnection = true;
        req.pause();
        reject(err);
      } else {
        resolve(value);
      }
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes) {
        finish(Object.assign(new Error("请求体过大"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      const buf = Buffer.concat(chunks, size);
      if (!buf.length) return finish(null, {});
      try {
        finish(null, JSON.parse(buf.toString("utf8")));
      } catch {
        finish(Object.assign(new Error("请求 JSON 格式错误"), { status: 400 }));
      }
    }
    function onAborted() { finish(Object.assign(new Error("客户端中止上传"), { status: 400 })); }
    function onClose() { if (!req.complete) onAborted(); }
    function onError() { finish(Object.assign(new Error("读取请求失败"), { status: 400 })); }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAborted);
    req.on("close", onClose);
    req.on("error", onError);
  });
}

const opsAlerts = [];
const http5xxWindow = [];
let lastGhRateLimited = 0;
let backlogHighStreak = 0;
let lastBacklogTotal = 0;
function pushOpsAlert(code, message) {
  const last = opsAlerts[opsAlerts.length - 1];
  if (last && last.code === code && Date.now() - last.at < 10 * 60_000) return;
  opsAlerts.push({ code, message, at: Date.now(), time: new Date().toISOString() });
  if (opsAlerts.length > 40) opsAlerts.shift();
  logEvent("ops_alert", { code, message });
}

function runMaintenanceSweep() {
  try { pruneOldData(); } catch (e) { logEvent("prune_failed", { error: e.message }); }
  try { refreshAllVerificationStates(); } catch {}
  try { getCachedHealthReport(1000, { force: true }); } catch {}
  try { pruneSearchHistory(); } catch {}
  try {
    if (process.env.NODE_ENV !== "test" && process.env.FEEDBACK_AUTO_BACKFILL !== "0") {
      // Only run maintenance backfill when the pipeline is not actively running to avoid duplicate model work.
      if (!crawlState.running) {
        import("./pipeline/feedback.mjs").then(({ runFeedbackBackfill }) => runFeedbackBackfill({ limit: 8, logger: (m) => logEvent("feedback_backfill", { message: m }) }))
          .catch((e) => logEvent("feedback_backfill_failed", { error: e.message }));
      }
    }
  } catch {}
  try {
    const rssMb = Math.round(process.memoryUsage().rss / 1048576);
    if (rssMb > config.alertMemoryRssMb) pushOpsAlert("memory_high", `进程内存 RSS ${rssMb}MB 超过阈值 ${config.alertMemoryRssMb}MB`);
    const st = fs.statfsSync(DATA_DIR);
    const freeMb = Math.floor((st.bavail * st.bsize) / 1048576);
    if (freeMb < config.alertDiskFreeMb) pushOpsAlert("disk_low", `数据目录磁盘可用空间 ${freeMb}MB 低于阈值 ${config.alertDiskFreeMb}MB`);
    const budget = getLlmBudgetSnapshot(config.searchLlmDailyBudget, config.crawlLlmDailyBudget);
    if (budget && budget.globalLimit > 0 && budget.globalUsed / budget.globalLimit >= 0.9) pushOpsAlert("kimi_budget_high", "Kimi 全局每日调用预算使用率超过 90%");
    const gh = getGithubUsageStats();
    if (gh.rateLimited > lastGhRateLimited) {
      pushOpsAlert("github_rate_limited", `GitHub API 新增 ${gh.rateLimited - lastGhRateLimited} 次限流（累计 ${gh.rateLimited}）`);
      lastGhRateLimited = gh.rateLimited;
    }
    for (const h of getSourceHealth()) {
      if ((h.consecutive_failures || 0) >= 3) pushOpsAlert("source_failing:" + h.source, `数据源 ${h.source} 连续失败 ${h.consecutive_failures} 次`);
      if ((h.parse_empty_runs || 0) >= 3) pushOpsAlert("source_parse_empty:" + h.source, `数据源 ${h.source} 连续 ${h.parse_empty_runs} 次返回空解析，可能上游页面结构已变更`);
    }
    const backlog = getTaskBacklogStats();
    if ((backlog.totalBacklog || 0) > config.alertBacklogTasks) {
      backlogHighStreak++;
      const notDraining = backlog.totalBacklog >= lastBacklogTotal * 0.98;
      if ((backlogHighStreak >= 8 && notDraining) || (backlog.parkedTasks || 0) >= 100) {
        pushOpsAlert("backlog_high", `任务积压 ${backlog.totalBacklog} 持续高于阈值 ${config.alertBacklogTasks}（parked ${backlog.parkedTasks || 0}）`);
      }
    } else {
      backlogHighStreak = 0;
    }
    lastBacklogTotal = backlog.totalBacklog || 0;
    maybeRunScheduledBackup().catch((e) => pushOpsAlert("backup_failed", e.message));
  } catch (e) {
    logEvent("maintenance_sweep_failed", { error: e.message });
  }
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
  const sched = getScheduleInfo();
  const records = listSourceRecords();
  const postStats = db.prepare(`
    SELECT COALESCE(NULLIF(source_key, ''), platform) AS skey, COUNT(*) AS posts, MAX(fetched_at) AS last_post_at
    FROM posts GROUP BY COALESCE(NULLIF(source_key, ''), platform)
  `).all();
  const postMap = new Map(postStats.map((r) => [r.skey, r]));
  const mentionRows = db.prepare(`
    SELECT COALESCE(p.source_key, '') AS skey, p.platform AS platform, m.skill_id AS sid, NULL AS repo
    FROM mentions m JOIN posts p ON p.id = m.post_id
    JOIN skills s ON s.id = m.skill_id AND s.duplicate_of IS NULL
    WHERE p.id NOT LIKE 'ghrepo:%'
    UNION ALL
    SELECT COALESCE(p.source_key, '') AS skey, p.platform AS platform, NULL AS sid, LOWER(rm.repo) AS repo
    FROM repo_mentions rm JOIN posts p ON p.id = rm.post_id
    WHERE p.id NOT LIKE 'ghrepo:%'
  `).all();
  const sourceStats = records.map((p) => {
    const skills = new Set();
    const repos = new Set();
    for (const r of mentionRows) {
      if (r.skey !== p.key && !(r.skey === "" && r.platform === p.platform)) continue;
      if (r.sid !== null) skills.add(r.sid);
      if (r.repo !== null) repos.add(r.repo);
    }
    return { p, skillsLinked: skills.size, reposLinked: repos.size };
  });
  return {
    ...sched,
    dataUpdatedAt: db.prepare("SELECT MAX(updated_at) AS m FROM skills WHERE duplicate_of IS NULL").get()?.m || null,
    backlog: getTaskBacklogStats(),
    kinds: SOURCE_KIND_META,
    participationModes: PARTICIPATION_MODES,
    sources: sourceStats.map(({ p, skillsLinked, reposLinked }) => {
      const ps = postMap.get(p.key) || postMap.get(p.platform) || {};
      return {
        key: p.key,
        label: p.label,
        kind: p.kind,
        isBuiltin: p.isBuiltin,
        platform: p.platform,
        enabled: p.enabled,
        participation: p.participation,
        intervalMinutes: p.intervalMinutes,
        lastSuccessAt: p.lastSuccessAt || null,
        lastAttemptAt: p.lastAttemptAt || null,
        lastCount: p.lastCount || 0,
        lastNewCount: p.lastNewCount || 0,
        lastNewAt: p.lastNewAt || null,
        emptyRuns: p.emptyRuns || 0,
        parseEmptyRuns: p.parseEmptyRuns || 0,
        failCount: p.failCount || 0,
        consecutiveFailures: p.consecutiveFailures || 0,
        nextRetryAt: p.nextRetryAt || null,
        lastError: p.lastError || "",
        lastPostAt: ps.last_post_at || null,
        totalPosts: ps.posts || 0,
        skillsLinked,
        reposLinked,
        nextRunAt: p.enabled ? (p.nextRunAt || sched.nextRunAt) : null,
        config: p.config || {},
      };
    }),
  };
}

function getCategoryCounts() {
  const counts = {};
  for (const c of CATEGORIES) counts[c.key] = 0;
  for (const r of db.prepare("SELECT category, COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL AND COALESCE(takedown_status, 'none') != 'removed' AND availability NOT IN ('deleted', 'repo_missing') GROUP BY category").all()) {
    counts[r.category] = r.c;
  }
  return counts;
}

function getCrawlStatus({ includeLogs = true, includeInternal = true } = {}) {
  if (includeInternal) reconcileRuns();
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
    if (!crawlState.logs.length && includeLogs) {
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
    logs: includeLogs ? crawlState.logs.slice(-80) : [],
    stats: crawlState.stats,
    error: includeLogs ? crawlState.error : null,
  };
}

function buildPublicSourceOverview(ov, isAdmin) {
  return {
    cron: ov.cron,
    nextRunAt: ov.nextRunAt,
    dataUpdatedAt: ov.dataUpdatedAt,
    ...(isAdmin ? { kinds: ov.kinds, participationModes: ov.participationModes } : {}),
    sources: ov.sources.map((s) => {
      const publicPart = {
        key: s.key, label: s.label, kind: s.kind, isBuiltin: s.isBuiltin, platform: s.platform,
        enabled: s.enabled, participation: s.participation, intervalMinutes: s.intervalMinutes,
        lastSuccessAt: s.lastSuccessAt, lastPostAt: s.lastPostAt, lastNewAt: s.lastNewAt,
        totalPosts: s.totalPosts, skillsLinked: s.skillsLinked, lastCount: s.lastCount, newCount: s.lastNewCount,
        reposLinked: s.reposLinked || 0,
        emptyRuns: s.emptyRuns, consecutiveFailures: s.consecutiveFailures,
        nextRetryAt: s.nextRetryAt,
        nextRunAt: s.nextRunAt || ov.nextRunAt,
      };
      if (!isAdmin) return publicPart;
      return { ...publicPart, failCount: s.failCount, parseEmptyRuns: s.parseEmptyRuns, lastAttemptAt: s.lastAttemptAt, lastError: s.lastError, config: s.config };
    }),
    ...(isAdmin ? { backlog: ov.backlog } : {}),
  };
}

function getApiPerfStats() {
  const arr = [...apiTimings].sort((a, b) => a - b);
  const pct = (q) => (arr.length ? Math.round(arr[Math.min(arr.length - 1, Math.floor(arr.length * q))]) : 0);
  return { samples: arr.length, p50Ms: pct(0.5), p95Ms: pct(0.95) };
}

async function handleApi(req, res, url, ctx) {
  const p = url.pathname;
  const { ip, ipHash, monthlyIpHash, monthlyPrevIpHash, requestId, searchAbortController } = ctx;
  const actorId = hashIpStable(clientIpGroup(ip));
  const adminOk = isAuthorizedAdmin(req, ip);

  if (
    p === "/api/events" || p === "/api/reports" || p === "/api/reports/status" ||
    p === "/api/health" || p === "/api/admin/reports" || p === "/api/admin/verify" || p === "/api/admin/audit" ||
    /^\/api\/skills\/[^/]+\/(download\/skill-md|download\/bundle|export)$/.test(p)
  ) {
    const handled = await handleTrustApi(req, res, url, ctx, { sendJson, readBody });
    if (handled) return;
  }

  if (req.method === "GET" && p === "/api/bootstrap") {
    const lastRun = getLastRun();
    const catCounts = getCategoryCounts();
    const rawOverview = getSourceOverview();
    const publicPayload = {
      categories: CATEGORIES.map((c) => ({ ...c, count: catCounts[c.key] || 0 })),
      stats: getStats(),
      lastRun: lastRun ? { startedAt: lastRun.started_at, finishedAt: lastRun.finished_at, status: lastRun.status } : null,
      crawl: { running: crawlState.running, stage: crawlState.stage, stageLabel: crawlState.stageLabel },
      schedule: getScheduleInfo(),
      sourceOverview: buildPublicSourceOverview(rawOverview, adminOk),
      modelConfigured: !!(config.kimiSearchApiKey || config.kimiApiKey),
      adminEnabled: adminOk,
    };
    if (adminOk) {
      const h = getCachedHealthReport(30_000);
      publicPayload.recentRuns = db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 8").all().map((r) => ({
        id: r.id, startedAt: r.started_at, finishedAt: r.finished_at, status: r.status, stats: JSON.parse(r.stats || "{}"), log: JSON.parse(r.log || "[]").slice(-30).map((e) => (typeof e === "string" ? e : e.text)),
      }));
      publicPayload.llmBudget = getLlmBudgetSnapshot(config.searchLlmDailyBudget, config.crawlLlmDailyBudget);
      publicPayload.backlog = rawOverview.backlog;
      publicPayload.health = { ok: h.ok, checks: h.checks, funnel: h.funnel, riskDistribution: h.riskDistribution, byVerificationState: h.byVerificationState, installVerifiedCount: h.installVerifiedCount, licenseIdentifiedCount: h.licenseIdentifiedCount, noRepoDescCount: h.noRepoDescCount, verifyRuntime: h.verifyRuntime };
      publicPayload.apiPerf = getApiPerfStats();
      publicPayload.semanticStatus = getSemanticStatus();
      publicPayload.searchHistoryStats = getSearchHistoryStats();
    }
    return sendJson(res, 200, publicPayload);
  }

  if (req.method === "GET" && p === "/api/sources") {
    return sendJson(res, 200, buildPublicSourceOverview(getSourceOverview(), adminOk));
  }

  if (p.startsWith("/api/admin/sources/") && req.method === "POST") {
    if (!adminOk) {
      recordAdminAudit({ requestId, actor: "anon", action: "source_admin_denied", target: p, ipHash: monthlyIpHash, result: "denied" });
      return sendJson(res, 403, { error: "无权限管理信源：需要管理口令或本机访问" });
    }
    const actor = config.adminToken ? "token-admin" : "local-admin";
    const badRequest = (msg, status = 400) => sendJson(res, status, { error: msg });
    try {
      if (p === "/api/admin/sources/preview") {
        const rl = rateLimit(ip, "source_preview", { capacity: 6, refillPerSec: 0.12 });
        if (!rl.ok) return sendJson(res, 429, { error: "试抓预览过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
        const body = await readBody(req, 16384, 8000);
        const t0 = Date.now();
        let srcDef = null;
        let cursorState = {};
        if (body.key && !body.source) {
          srcDef = getSourceDef(String(body.key));
          if (!srcDef) return badRequest(`信源 ${String(body.key).slice(0, 40)} 不存在`, 404);
        } else if (body.source && typeof body.source === "object") {
          const spec = body.source.kind === "builtin"
            ? null
            : validateSourceSpec(body.source);
          if (spec) await assertSourceNetworkTargets(spec.config);
          srcDef = spec
            ? buildSourceDef({ ...spec, cursor: {} })
            : { ...getSourceDef(String(body.source.key || "")), timeoutMs: 28000 };
        } else {
          return badRequest("请提供要试抓的 key 或 source 配置");
        }
        if (!srcDef || !srcDef.fn) return badRequest("信源不存在或暂不支持试抓", 404);
        const slowBrowserSource = srcDef.key === "x" || srcDef.key === "reddit";
        const previewTimeoutMs = Math.min(Number(srcDef.timeoutMs) || 22000, slowBrowserSource ? 28000 : 22000);
        srcDef = { ...srcDef, timeoutMs: previewTimeoutMs };
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), previewTimeoutMs + 6000);
        let out;
        try {
          out = await runSourceWithTimeout(srcDef, {
            parentSignal: ac.signal,
            maxRetries: 0,
            respectBackoff: false,
            previewOnly: true,
            srcCtx: { cursor: cursorState, participation: srcDef.participation, previewMode: slowBrowserSource, preview: true },
          });
        } finally {
          clearTimeout(timer);
        }
        recordAdminAudit({ requestId, actor, action: "source_preview", target: srcDef.key, detail: { count: out.count, ms: Date.now() - t0 }, ipHash: monthlyIpHash, result: "ok" });
        const posts = (out.posts || []).slice(0, 20).map((p) => ({
          title: String(p.title || "").slice(0, 200),
          url: p.url,
          author: String(p.author || "").slice(0, 60),
          createdAt: p.created_at || null,
          likes: p.likes ?? null,
          comments: p.comments ?? null,
          hasGithub: /github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|skills\s+add/i.test(`${p.content || ""} ${p.title || ""}`),
        }));
        return sendJson(res, 200, {
          ok: true,
          key: srcDef.key,
          label: srcDef.label,
          count: out.count,
          parsedTotal: out.parsedTotal,
          ms: Date.now() - t0,
          items: posts,
          persisted: false,
          partialTimeout: Boolean(out.partialTimeout),
        });
      }

      if (p === "/api/admin/sources/control") {
        const body = await readBody(req, 8192, 8000);
        const rec = updateSourceControl(String(body.key || ""), {
          enabled: body.enabled,
          participation: body.participation,
          intervalMinutes: body.intervalMinutes,
          resetSchedule: !!body.resetSchedule,
        });
        recordAdminAudit({ requestId, actor, action: "source_control", target: rec.key, detail: { enabled: rec.enabled, participation: rec.participation, intervalMinutes: rec.intervalMinutes }, ipHash: monthlyIpHash, result: "ok" });
        return sendJson(res, 200, { ok: true, sourceOverview: buildPublicSourceOverview(getSourceOverview(), true) });
      }

      if (p === "/api/admin/sources/save") {
        const body = await readBody(req, 16384, 8000);
        if (!body.source || typeof body.source !== "object") return badRequest("缺少 source 配置对象");
        const spec = validateSourceSpec(body.source);
        await assertSourceNetworkTargets(spec.config);
        const rec = upsertCustomSource(spec, { isNew: !!body.isNew });
        recordAdminAudit({ requestId, actor, action: body.isNew ? "source_create" : "source_update", target: rec.key, detail: { kind: rec.kind, urls: rec.config.urls?.length || 0 }, ipHash: monthlyIpHash, result: "ok" });
        return sendJson(res, 200, { ok: true, source: { key: rec.key, label: rec.label }, sourceOverview: buildPublicSourceOverview(getSourceOverview(), true) });
      }

      if (p === "/api/admin/sources/delete") {
        const body = await readBody(req, 8192, 8000);
        const key = String(body.key || "");
        deleteCustomSource(key);
        recordAdminAudit({ requestId, actor, action: "source_delete", target: key, ipHash: monthlyIpHash, result: "ok" });
        return sendJson(res, 200, { ok: true, sourceOverview: buildPublicSourceOverview(getSourceOverview(), true) });
      }
      return badRequest("未知信源管理操作", 404);
    } catch (err) {
      return badRequest(err.message || "信源操作失败", err.message?.includes("不存在") ? 404 : 400);
    }
  }

  if (req.method === "GET" && p === "/api/skills") {
    const rl = rateLimit(ip, "skills", { capacity: 60, refillPerSec: 2 });
    if (!rl.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    const out = listSkills(url.searchParams);
    return sendJson(res, 200, { ...out, eventTokens: issueEventTokensForSkills(out.items, ip) });
  }

  if (req.method === "GET" && p.startsWith("/api/skills/")) {
    const rl = rateLimit(ip, "detail", { capacity: 60, refillPerSec: 3 });
    if (!rl.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    const id = safeDecodeURIComponent(p.slice("/api/skills/".length));
    const row = resolveCanonicalRow(id);
    if (!row || row.takedown_status === "removed") return sendJson(res, 404, { error: "Skill not found" });
    const detailPayload = buildFullSkillDetailPayload(row, { monthlyIpHash, monthlyPrevIpHash, ip, decorateSkills });
    return sendJson(res, 200, { ...detailPayload, eventTokens: { [row.id]: detailPayload.eventTokens } });
  }

  if (req.method === "GET" && p === "/api/search/results") {
    const rl = rateLimit(ip, "search_page", { capacity: config.rateSearchPageCapacity, refillPerSec: config.rateSearchPageRefillPerSec });
    if (!rl.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    const cacheKey = url.searchParams.get("key") || "";
    if (!/^[a-f0-9]{40}$/.test(cacheKey)) return sendJson(res, 400, { error: "无效的查询标识" });
    const result = getCachedSearch(cacheKey);
    if (!result || !result._query) return sendJson(res, 404, { error: "缓存已过期，请重新检索" });
    const params = Object.fromEntries(url.searchParams.entries());
    const view = result._query
      ? queryFullSearchResults(result._query, { ...params, _signals: getSignalsFromResult(result) }, { sharedResult: result })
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
      eventTokens: issueEventTokensForSkills([...(view.items || []), ...(view.bridgeItems || [])], ip),
    });
  }

  if (req.method === "POST" && p === "/api/search") {
    const body = await readBody(req);
    const query = cleanUntrustedText(body.query || "", 200);
    if (!query) return sendJson(res, 400, { error: "请输入检索需求（2-200 字）" });
    if (query.length < 2) return sendJson(res, 400, { error: "检索词太短，请输入至少 2 个字" });
    const wantsAi = body.ai === true;
    const rl = rateLimit(ip, "search", { capacity: config.rateSearchCapacity, refillPerSec: config.rateSearchRefillPerSec });
    if (!rl.ok) return sendJson(res, 429, { error: `检索请求过于频繁，请约 ${rl.retryAfter} 秒后重试`, retryAfter: rl.retryAfter }, { "retry-after": String(rl.retryAfter) });
    // Per-IP AI quota is checked inside naturalSearch immediately before an actual
    // model dispatch (cache hits and injection-blocked prompts are never billed).

    const timeoutMs = 36000;
    const timer = setTimeout(() => {
      if (!res.writableEnded) searchAbortController.abort();
    }, timeoutMs);
    res.on("close", () => {
      if (!res.writableEnded) searchAbortController.abort();
    });

    const f = body.filters || {};
    let result, view;
    if (!wantsAi) {
      try {
        view = await runLocalViewSearch(query, { ...f, filters: f }, { limit: 30 });
        result = view;
      } catch (e) {
        result = await naturalSearch(query, { forceRerank: false, filters: f, skipCache: true, signal: searchAbortController.signal });
        result.fallbackReason = e?.code === "BUDGET_EXCEEDED" ? "budget_exceeded" : "error";
        view = queryFullSearchResults(query, { ...f, limit: 30, offset: 0, _signals: getSignalsFromResult(result) }, { sharedResult: result });
      } finally {
        clearTimeout(timer);
      }
    } else {
      try {
        result = await naturalSearch(query, { forceRerank: true, filters: f, signal: searchAbortController.signal, quotaIdentity: actorId });
        view = queryFullSearchResults(query, { ...f, limit: 30, offset: 0, _signals: getSignalsFromResult(result) }, { sharedResult: result });
      } catch (e) {
        result = await runLocalViewSearch(query, { ...f, filters: f }, { skipCache: true, limit: 30 }).catch(() => null);
        if (!result) {
          result = await naturalSearch(query, { forceRerank: false, filters: f, skipCache: true, signal: searchAbortController.signal });
          view = queryFullSearchResults(query, { ...f, limit: 30, offset: 0, _signals: getSignalsFromResult(result) }, { sharedResult: result });
        } else {
          view = result;
        }
        result.fallbackReason = e?.code === "BUDGET_EXCEEDED" ? "budget_exceeded" : (result.fallbackReason || "error");
        view.fallbackReason = result.fallbackReason;
        view.mode = "local";
        view.llmApplied = false;
      } finally {
        clearTimeout(timer);
      }
    }
    const dev = String(req.headers["user-agent"] || "").includes("Mobile") ? "mobile" : "desktop";
    recordEvent({ event: "search", page: "search", device: dev, query });
    if ((view.total || 0) === 0) recordEvent({ event: "search_zero", page: "search", device: dev, query });
    if (!wantsAi) {
      const toRecord = (view.items || []).slice(0, 16);
      void recordSearchHistory(query, toRecord, { ipHash: actorId, actorId, structure: result?.queryInfo?.structure || null }).catch(() => {});
    }
    const votes = getVotesMap();
    const cacheKey = result.cacheKey;
    return sendJson(res, 200, {
      ...view,
      mode: result.mode,
      llmApplied: result.llmApplied,
      fallbackReason: result.fallbackReason || null,
      aiRequested: wantsAi,
      ...(result.quotaExceeded ? { quotaExceeded: true } : {}),
      fromCache: !!result.fromCache,
      queryInfo: result.queryInfo,
      searchedCount: result.searchedCount,
      cacheKey,
      notes: result.notes || [],
      stages: result.stages || null,
      items: view.items.map((s) => ({ ...s, votes: votes[s.id] || s.votes || { up: 0, save: 0 } })),
      eventTokens: issueEventTokensForSkills([...(view.items || []), ...(view.bridgeItems || [])], ip),
    });
  }

  if (req.method === "POST" && p === "/api/feedback") {
    const rl = rateLimit(ip, "feedback", { capacity: 20, refillPerSec: 0.5 });
    if (!rl.ok) return sendJson(res, 429, { error: "操作过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) });
    const body = await readBody(req);
    const { id, kind } = body;
    if (!id || !["up", "save"].includes(kind)) return sendJson(res, 400, { error: "Invalid feedback" });
    if (!checkDailyVoteQuota(monthlyIpHash)) return sendJson(res, 429, { error: "今日投票次数已达上限" });
    const exists = db.prepare("SELECT 1 AS x FROM skills WHERE id = ?").get(String(id));
    if (!exists) return sendJson(res, 404, { error: "Skill not found" });
    const r = toggleVote(String(id), kind, [monthlyIpHash, monthlyPrevIpHash]);
    if (r.active) recordEvent({ event: kind === "up" ? "vote_up" : "vote_save", skillId: String(id), page: "list", ipHash: monthlyIpHash, verified: 1 });
    return sendJson(res, 200, { id, kind, count: r.count, active: r.active });
  }

  if (req.method === "POST" && p === "/api/crawl") {
    if (!adminOk) {
      recordAdminAudit({ requestId, actor: "anon", action: "crawl_start_denied", target: "crawl", ipHash: monthlyIpHash, result: "denied" });
      return sendJson(res, 403, { error: "无权限触发抓取：需要管理口令或本机访问" });
    }
    reconcileRuns();
    if (crawlState.running || getActiveExternalRun()) return sendJson(res, 409, { error: "Already running", crawl: getCrawlStatus() });
    const body = await readBody(req, 8192, 8000);
    const onlySourceKeys = Array.isArray(body?.sources)
      ? [...new Set(body.sources.map((s) => String(s || "").trim()).filter(Boolean))].slice(0, 30)
      : null;
    if (Array.isArray(body?.sources) && (!onlySourceKeys || onlySourceKeys.some((k) => !getSourceDef(k)))) {
      return sendJson(res, 400, { error: "包含不存在的信源 key" });
    }
    const targetLabel = onlySourceKeys ? `crawl:${onlySourceKeys.join(",")}` : "crawl";
    recordAdminAudit({ requestId, actor: config.adminToken ? "token-admin" : "local-admin", action: "crawl_start", target: targetLabel, ipHash: monthlyIpHash, result: "started" });
    const runner = onlySourceKeys
      ? runSourceBatch({ keys: onlySourceKeys, respectBackoff: body.force !== true, runAnalysisAfter: body.runAnalysis === true })
      : runPipeline(onlySourceKeys ? { onlySourceKeys } : {});
    runner.catch((e) => {
      logEvent("crawl_failed", { error: e.message, requestId });
      recordAdminAudit({ requestId, actor: "system", action: "crawl_error", target: targetLabel, detail: { message: e.message }, ipHash: monthlyIpHash, result: "error" });
    });
    return sendJson(res, 202, { started: true, crawl: getCrawlStatus() });
  }

  if (req.method === "POST" && p === "/api/crawl/stop") {
    if (!adminOk) {
      recordAdminAudit({ requestId, actor: "anon", action: "crawl_stop_denied", target: "crawl", ipHash: monthlyIpHash, result: "denied" });
      return sendJson(res, 403, { error: "无权限中止抓取：需要管理口令或本机访问" });
    }
    const ext = getActiveExternalRun();
    if (!crawlState.running && ext && ext.pid) {
      try { process.kill(ext.pid, "SIGTERM"); } catch {}
    }
    cancelPipeline();
    recordAdminAudit({ requestId, actor: config.adminToken ? "token-admin" : "local-admin", action: "crawl_stop", target: "crawl", ipHash: monthlyIpHash, result: "ok" });
    return sendJson(res, 200, { cancelled: true });
  }

  if (req.method === "GET" && p === "/api/crawl/status") {
    if (!adminOk) {
      return sendJson(res, 200, {
        running: crawlState.running || !!getActiveExternalRun(),
        stage: crawlState.running ? crawlState.stage : "idle",
        stageLabel: crawlState.running ? "后台定时更新运行中" : "定时任务自动更新",
      });
    }
    return sendJson(res, 200, getCrawlStatus({ includeLogs: true, includeInternal: true }));
  }

  if (req.method === "GET" && p === "/api/posts") {
    const platform = url.searchParams.get("platform") || "";
    const linkedOnly = url.searchParams.get("linked") === "1";
    const limit = Math.min(80, Math.max(1, parseInt(url.searchParams.get("limit") || "30", 10) || 30));
    let offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const cursorRaw = String(url.searchParams.get("cursor") || "");
    if (cursorRaw) {
      const cur = parseInt(cursorRaw, 10);
      if (!Number.isFinite(cur) || cur < 0) return sendJson(res, 400, { error: "无效的 cursor" });
      offset = Math.min(config.postMaxOffset, cur);
    } else {
      offset = Math.min(config.postMaxOffset, offset);
    }
    let where = "1=1";
    const args = [];
    const includeSeeds = url.searchParams.get("seeds") === "1";
    if (!includeSeeds) where += " AND p.id NOT LIKE 'ghrepo:%'";
    if (platform) {
      where += " AND p.platform = ?";
      args.push(platform);
    }
    if (linkedOnly) where += " AND (EXISTS (SELECT 1 FROM mentions m WHERE m.post_id = p.id) OR EXISTS (SELECT 1 FROM repo_mentions rm WHERE rm.post_id = p.id))";
    const q = String(url.searchParams.get("q") || "").trim().slice(0, 60);
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      where += " AND (p.title LIKE ? ESCAPE '\\' OR p.content LIKE ? ESCAPE '\\' OR p.author LIKE ? ESCAPE '\\')";
      args.push(like, like, like);
    }
    const time = url.searchParams.get("time") || "";
    if (time === "7d" || time === "30d") {
      where += " AND COALESCE(p.created_at, p.fetched_at) >= datetime('now', ?)";
      args.push(time === "7d" ? "-7 days" : "-30 days");
    }
    const orderSql = {
      default: `CASE WHEN COALESCE(participation, 'editorial') = 'hot_signal' THEN 1 ELSE 0 END ASC,
        CASE WHEN p.id LIKE 'ghrepo:%' THEN 1 ELSE 0 END ASC,
        CASE WHEN linked_count > 15 THEN 0 ELSE 1 END DESC,
        (MIN(linked_count, 8) * 12) + CASE WHEN p.platform IN ('x','reddit','linuxdo') THEN 18 WHEN p.platform IN ('hackernews','cursor_forum','openai_forum') THEN 12 ELSE 4 END
          - CASE WHEN linked_count > 10 THEN 45 WHEN linked_count > 6 THEN 20 ELSE 0 END
          + COALESCE(NULLIF(p.likes, -1), p.stars, p.score, 0) * 1.0 / (1.0 + linked_count) DESC,
        p.score DESC, COALESCE(p.created_at, p.fetched_at) DESC`,
      hot: `CASE p.platform WHEN 'github' THEN COALESCE(p.stars, p.likes, p.score, 0)
                                  ELSE COALESCE(NULLIF(p.likes, -1), p.stars, p.score, 0) END DESC,
            linked_count DESC, COALESCE(p.created_at, p.fetched_at) DESC`,
      comments: `COALESCE(p.comments, 0) DESC, linked_count DESC, COALESCE(p.created_at, p.fetched_at) DESC`,
      recent: `COALESCE(p.created_at, p.fetched_at) DESC, linked_count DESC`,
      skills: `linked_count DESC, p.score DESC, COALESCE(p.created_at, p.fetched_at) DESC`,
    }[url.searchParams.get("sort") || "default"] || null;
    if (!orderSql) return sendJson(res, 400, { error: "不支持的排序方式" });
    const baseSelect = `
      SELECT p.*, COALESCE(sh.participation, 'editorial') AS participation,
        ((SELECT COUNT(*) FROM mentions m WHERE m.post_id = p.id) + (SELECT COUNT(*) FROM repo_mentions rm WHERE rm.post_id = p.id)) AS linked_count
      FROM posts p LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
      WHERE ${where}
    `;
    const dedupCte = `
      WITH filtered AS (${baseSelect}),
      ranked_window AS (
        SELECT filtered.*,
          COUNT(*) OVER (PARTITION BY CASE WHEN cluster_key != '' THEN cluster_key ELSE id END) AS cluster_size,
          ROW_NUMBER() OVER (
            PARTITION BY CASE WHEN cluster_key != '' THEN cluster_key ELSE id END
            ORDER BY linked_count DESC, COALESCE(likes, score, 0) DESC, id ASC
          ) AS rn
        FROM filtered
      )
    `;
    const total = db.prepare(`${dedupCte} SELECT COUNT(*) AS c FROM ranked_window WHERE rn = 1`).get(...args).c;
    const posts = db.prepare(`
      ${dedupCte}
      SELECT p.* FROM ranked_window p
      WHERE rn = 1
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
    `).all(...args, limit, offset);
    const postIds = posts.map((p) => p.id);
    const ph = postIds.map(() => "?").join(",");
    const mentionRows = postIds.length ? db.prepare(`
      SELECT m.post_id, m.note, s.id, s.name, s.repo, s.category
      FROM mentions m JOIN skills s ON s.id = m.skill_id
      WHERE m.post_id IN (${ph}) AND s.duplicate_of IS NULL
      ORDER BY s.stars DESC
    `).all(...postIds) : [];
    const repoRows = postIds.length ? db.prepare(`
      SELECT rm.post_id, rm.repo, rm.note, COUNT(s.id) AS skillCount
      FROM repo_mentions rm LEFT JOIN skills s ON LOWER(s.repo) = LOWER(rm.repo) AND s.duplicate_of IS NULL
      WHERE rm.post_id IN (${ph})
      GROUP BY rm.post_id, LOWER(rm.repo)
      ORDER BY skillCount DESC, rm.repo ASC
    `).all(...postIds) : [];
    const skillsByPost = new Map();
    for (const r of mentionRows) {
      if (!skillsByPost.has(r.post_id)) skillsByPost.set(r.post_id, []);
      skillsByPost.get(r.post_id).push({ id: r.id, name: r.name, repo: r.repo, category: r.category, note: r.note || "" });
    }
    const reposByPost = new Map();
    for (const r of repoRows) {
      if (!reposByPost.has(r.post_id)) reposByPost.set(r.post_id, []);
      reposByPost.get(r.post_id).push({ repo: r.repo, note: r.note || "", skillCount: Number(r.skillCount || 0) });
    }
    const pageItems = posts.map((post) => {
        const rawContent = post.content || "";
        const headContent = rawContent.slice(0, 2400);
        const tailLinks = [...new Set(rawContent.slice(2400).match(/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g) || [])]
          .filter((u) => !headContent.includes(u))
          .slice(0, 12);
        return {
          id: post.id,
          platform: post.platform,
          title: post.title,
          url: post.url,
          author: post.author,
          score: post.score,
          stars: post.stars ?? null,
          likes: post.likes ?? null,
          comments: post.comments ?? null,
          content: tailLinks.length ? `${headContent}\n${tailLinks.map((u) => `https://${u}`).join(" ")}` : headContent,
          createdAt: post.created_at,
          skills: skillsByPost.get(post.id) || [],
          repoLinks: reposByPost.get(post.id) || [],
          dupCount: post.cluster_key ? Math.max(0, Number(post.cluster_size || 1) - 1) : 0,
        };
    });
    const nextOffset = offset + limit;
    return sendJson(res, 200, {
      total,
      items: pageItems,
      nextCursor: nextOffset < Math.min(total, config.postMaxOffset) ? String(nextOffset) : null,
    });
  }

  return sendJson(res, 404, { error: "Not found" });
}

export function createAppServer() {
  const server = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    const requestId = crypto.randomUUID();
    res.setHeader("x-request-id", requestId);
    let routeLabel = "other";
    let rateLimitedHit = false;
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (status, ...args) => {
      if (status === 429) rateLimitedHit = true;
      return origWriteHead(status, ...args);
    };
    const logRequest = () => {
      const ms = Date.now() - reqStart;
      if (urlSafePathname(req)) recordApiTiming(ms);
      if (rateLimitedHit || res.statusCode >= 500 || urlSafePathname(req).startsWith("/api/")) {
        logEvent("http_request", {
          requestId,
          route: routeLabel,
          method: String(req.method || "").slice(0, 10),
          status: res.statusCode,
          durationMs: ms,
          rateLimited: rateLimitedHit,
          queueBacklog: crawlState.running ? 1 : 0,
        });
      }
      if (res.statusCode >= 500) {
        const nowMs = Date.now();
        http5xxWindow.push(nowMs);
        while (http5xxWindow.length && nowMs - http5xxWindow[0] > 15 * 60_000) http5xxWindow.shift();
        if (http5xxWindow.length >= 20) pushOpsAlert("http_5xx_spike", `近 15 分钟 5xx 响应达到 ${http5xxWindow.length} 次`);
      }
    };
    res.on("finish", logRequest);
    try {
      const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
      routeLabel = url.pathname.startsWith("/api/") ? url.pathname.replace(/[A-Za-z0-9_-]{16,}/g, ":id").slice(0, 80) : (url.pathname.startsWith("/skill/") ? "/skill/:id" : url.pathname.slice(0, 60));
      if (!isAllowedHostHeader(req)) return sendJson(res, 403, { error: "非法的 Host 请求头" });
      const ip = getClientIp(req);
      if (url.pathname.startsWith("/api/")) {
        if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
          if (!isSameOrigin(req)) return sendJson(res, 403, { error: "跨站请求被拒绝" });
          const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
          if (ct !== "application/json") return sendJson(res, 415, { error: "Content-Type 必须为 application/json" });
          const apiLimit = rateLimit(ip, "api_post", { capacity: config.rateApiPostCapacity, refillPerSec: config.rateApiPostRefillPerSec });
          if (!apiLimit.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(apiLimit.retryAfter) });
        } else {
          const getLimit = rateLimit(ip, "api_get", { capacity: config.rateApiGetCapacity, refillPerSec: config.rateApiGetRefillPerSec });
          if (!getLimit.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(getLimit.retryAfter) });
        }
        const ctx = {
          requestId,
          ip,
          ipHash: hashIp(ip),
          monthlyIpHash: hashIpMonthly(ip),
          monthlyPrevIpHash: hashIpMonthlyPrev(ip),
          searchAbortController: new AbortController(),
          getOpsAlerts: () => [...opsAlerts],
        };
        return await handleApi(req, res, url, ctx);
      }

      const isStaticAsset = /^\/(?:fonts\/|js\/)/.test(url.pathname)
        || /\.(?:woff2?|css|m?js|json|webmanifest|svg|png|jpe?g|webp|ico)$/i.test(url.pathname);
      if (!isStaticAsset) {
        const pageLimit = rateLimit(ip, "page_get", { capacity: 150, refillPerSec: 5 });
        if (!pageLimit.ok) return sendJson(res, 429, { error: "请求过于频繁，请稍后再试" }, { "retry-after": String(pageLimit.retryAfter) });
      }

      if (req.method === "GET" && url.pathname === "/sitemap.xml") {
        return sendBufferText(res, 200, "application/xml; charset=utf-8", renderSitemapXml(req));
      }
      if (req.method === "GET" && url.pathname === "/robots.txt") {
        const origin = resolvePublicOrigin(req);
        return sendBufferText(res, 200, "text/plain; charset=utf-8", `User-agent: *
Allow: /
Disallow: /api/

Sitemap: ${origin}/sitemap.xml
`);
      }
      const skillPageMatch = url.pathname.match(/^\/skill\/([^/]+)$/);
      if (req.method === "GET" && skillPageMatch) {
        const out = renderSkillPageHtml(req, safeDecodeURIComponent(skillPageMatch[1]));
        return sendHtml(res, out.status, out.html, out.cspHash);
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return sendHtml(res, 200, renderVersionedIndexHtml(resolvePublicOrigin(req)));
      }

      let relPath = safeDecodeURIComponent(url.pathname);
      const filePath = path.resolve(publicDir, "." + relPath);
      if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
        res.writeHead(403);
        return res.end("Forbidden");
      }
      const fileOut = readVersionedPublicFile(filePath, url, req.headers);
      if (fileOut) {
        const { body, headers, ext } = fileOut;
        if (fileOut.notModified) {
          res.writeHead(304, headers);
          return res.end();
        }
        if ([".html", ".css", ".js", ".mjs", ".json"].includes(ext) && body.length >= 1024 && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
          const gz = gzipCached(fileOut.etag, body).buf;
          headers["content-encoding"] = "gzip";
          headers["vary"] = "Accept-Encoding";
          headers["content-length"] = String(gz.length);
          res.writeHead(200, headers);
          return res.end(gz);
        }
        headers["content-length"] = String(body.length);
        res.writeHead(200, headers);
        return res.end(body);
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
    } catch (e) {
      if (!res.writableEnded) {
        const extra = e.closeConnection ? { connection: "close" } : {};
        sendJson(res, e.status || 500, { error: e.status && e.status < 500 ? e.message : "服务暂时繁忙，请稍后再试", requestId }, extra);
        if (e.closeConnection) {
          res.on("finish", () => res.socket?.destroySoon?.() || res.socket?.destroy());
        }
      }
      if (!e.status || e.status >= 500) {
        logEvent("http_error", { requestId, route: routeLabel, code: e.code || e.name || "Error", status: e.status || 500, message: e.message });
      }
    }
  });

  server.requestTimeout = config.serverRequestTimeoutMs;
  server.headersTimeout = Math.min(config.serverHeadersTimeoutMs, Math.max(1000, config.serverRequestTimeoutMs - 1000));
  server.keepAliveTimeout = config.serverKeepAliveTimeoutMs;
  server.keepAliveTimeoutBuffer = Math.min(2000, Math.max(500, Math.floor(config.serverKeepAliveTimeoutMs * 0.3)));
  server.maxRequestsPerSocket = 200;
  server.maxConnections = config.serverMaxConnections;
  server.setTimeout(60_000);
  return server;
}

function urlSafePathname(req) {
  const raw = String(req.url || "/");
  const q = raw.indexOf("?");
  return (q === -1 ? raw : raw.slice(0, q)).slice(0, 80);
}

let cronTimerHandle = null;
export function stopScheduledCrawl() {
  if (cronTimerHandle) clearTimeout(cronTimerHandle);
  cronTimerHandle = null;
}

export function scheduleCrawl() {
  const next = nextCronOccurrence(config.crawlCron);
  if (!next) {
    console.error(`Invalid CRAWL_CRON "${config.crawlCron}"; built-in scheduler disabled.`);
    return null;
  }
  const delay = Math.min(next.getTime() - Date.now(), 2 ** 31 - 1);
  cronTimerHandle = setTimeout(async () => {
    cronTimerHandle = null;
    if (!crawlState.running) {
      try {
        await runPipeline();
      } catch (e) {
        logEvent("scheduled_crawl_failed", { error: e.message });
      }
      try {
        const { refreshPostMetrics } = await import("./post-metrics.mjs");
        await refreshPostMetrics({ limit: 400 });
      } catch (e) {
        logEvent("scheduled_post_metrics_failed", { error: e.message });
      }
    }
    scheduleCrawl();
  }, delay).unref();
  return next;
}

function cleanHistoricalMentionSpamOnce() {
  try {
    const r = cleanHistoricalMentionSpam();
    if (r.ran && r.removed > 0) logEvent("mention_quality_cleaned", { removed: r.removed });
  } catch (e) {
    logEvent("mention_quality_clean_failed", { error: e.message });
  }
}

function runDueSourcesSweep() {
  try {
    if (process.env.SOURCE_AUTO_SCHEDULE === "0" || process.env.NODE_ENV === "test") return;
    if (crawlState.running || getActiveExternalRun()) return;
    const now = Date.now();
    const due = listSourceRecords().filter((r) => {
      if (!r.enabled) return false;
      if (r.nextRetryAt && Date.parse(r.nextRetryAt) > now) return false;
      if (r.nextRunAt && Date.parse(r.nextRunAt) <= now) return true;
      if (!r.nextRunAt && !r.lastAttemptAt) return true;
      return false;
    });
    if (!due.length) return;
    const keys = due.slice(0, 4).map((r) => r.key);
    // Stagger first-time initial runs so a fresh instance does not fire all sources in one burst.
    runSourceBatch({ keys }).catch((e) => {
      logEvent("due_sources_failed", { keys, error: e.message });
    });
  } catch (e) {
    logEvent("due_sources_sweep_failed", { error: e.message });
  }
}

let auditSyncTimerRunning = false;
function runBackgroundAuditSync(maxRepos = 40) {
  if (auditSyncTimerRunning || process.env.NODE_ENV === "test" || process.env.AUDIT_AUTO_SYNC === "0") return;
  auditSyncTimerRunning = true;
  import("./audit-sync.mjs")
    .then(({ runAuditSync }) => runAuditSync({ maxRepos }))
    .then((r) => { if (r && !r.skipped && r.matched > 0) logEvent("audit_sync_ok", r); })
    .catch((e) => logEvent("audit_sync_failed", { error: e.message }))
    .finally(() => { auditSyncTimerRunning = false; });
}

export function startServer({ port = config.port, host = config.host } = {}) {
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`skills-catch listening on http://${host}:${server.address().port}`);
    scheduleCrawl();
    const warmTimer = setTimeout(() => {
      try {
        reconcileRuns();
        ensureBuiltinSourcesRegistered();
        cleanHistoricalMentionSpamOnce();
        try { backfillPostClustersOnce(); } catch (e) { logEvent("cluster_backfill_failed", { error: e.message }); }
        backfillSourceHealthFromHistory();
        backfillInitialTrustFields();
        refreshAllVerificationStates();
        getSearchIndex(listSkillsForSearch());
        getCachedHealthReport(1000, { force: true });
        warmSemanticSearch(listSkillsForSearch())
          .then(() => ensureSeedHistorySeeded())
          .catch(() => {});
      } catch (e) {
        logEvent("startup_maintenance_failed", { error: e.message });
      }
    }, 800);
    warmTimer.unref();
    const sourceScheduleTimer = setInterval(runDueSourcesSweep, 60 * 1000);
    sourceScheduleTimer.unref();
    const initialDueTimer = setTimeout(() => { runDueSourcesSweep(); }, 90 * 1000);
    initialDueTimer.unref();
    const startupSweepTimer = setTimeout(() => {
      try { reconcileRuns(); pruneOldData(); runMaintenanceSweep(); } catch {}
    }, 15_000);
    startupSweepTimer.unref();
    const maintenanceTimer = setInterval(runMaintenanceSweep, 15 * 60 * 1000);
    maintenanceTimer.unref();
    const auditSyncTimer = setInterval(() => runBackgroundAuditSync(30), 2 * 60 * 1000);
    auditSyncTimer.unref();
    const initialAuditTimer = setTimeout(() => runBackgroundAuditSync(60), 45_000);
    initialAuditTimer.unref();
    server.maintenanceTimers = [warmTimer, sourceScheduleTimer, initialDueTimer, startupSweepTimer, maintenanceTimer, auditSyncTimer, initialAuditTimer].filter(Boolean);
  });
  return server;
}

export { createOnlineBackup };

export function validateProductionConfig(c = config) {
  if (!c.isProduction) return;
  const problems = [];
  if (!c.adminToken || c.adminToken.length < 32) problems.push("ADMIN_TOKEN 必须设置为至少 32 字符的强随机口令");
  if (c.allowLocalAdmin || process.env.ALLOW_LOCAL_ADMIN === "1") problems.push("生产环境禁止开启 ALLOW_LOCAL_ADMIN=1");
  if (c.trustProxy && (!Array.isArray(c.trustedProxyCidrs) || !c.trustedProxyCidrs.length)) {
    problems.push("TRUST_PROXY 开启时必须显式配置 TRUSTED_PROXY_CIDRS");
  }
  const bindHost = String(c.host || "");
  if (!["127.0.0.1", "::1", "localhost"].includes(bindHost) && !c.publicOrigin) {
    problems.push("监听非回环地址时必须配置 PUBLIC_ORIGIN");
  }
  if (c.publicOrigin) {
    try {
      const u = new URL(c.publicOrigin);
      if (!["http:", "https:"].includes(u.protocol)) problems.push("PUBLIC_ORIGIN 必须是合法的 http(s) 地址");
    } catch {
      problems.push("PUBLIC_ORIGIN 必须是合法的 http(s) 地址");
    }
  }
  if (problems.length) {
    throw new Error("生产配置校验未通过：\n  - " + problems.join("\n  - "));
  }
}

function registerGracefulShutdown(server) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logEvent("server_shutdown", { signal });
    for (const t of server.maintenanceTimers || []) {
      clearTimeout(t);
      clearInterval(t);
    }
    stopScheduledCrawl();
    try { cancelPipeline(); } catch {}
    const forceTimer = setTimeout(() => process.exit(1), 8000);
    forceTimer.unref?.();
    try {
      await new Promise((resolve) => {
        const fallback = setTimeout(() => {
          try { server.closeAllConnections?.(); } catch {}
          resolve();
        }, 4000);
        fallback.unref?.();
        server.close(() => {
          clearTimeout(fallback);
          resolve();
        });
        server.closeIdleConnections?.();
      });
      await flushLogsNow();
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
      try { db.close(); } catch {}
      clearTimeout(forceTimer);
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  validateProductionConfig();
  const server = startServer();
  registerGracefulShutdown(server);
}
