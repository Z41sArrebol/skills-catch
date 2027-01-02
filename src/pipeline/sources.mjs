import { searchSkillCode } from "../github.mjs";
import db, { upsertPost, recordSourceResult, stagePost, stageSourceHealth, inTransaction } from "../db.mjs";
import { logEvent } from "../logger.mjs";
import { sleep } from "../env.mjs";
import { isBotAuthor } from "../crawlers/common.mjs";
import { crawlX } from "../crawlers/x.mjs";
import { crawlReddit } from "../crawlers/reddit.mjs";
import { crawlGithubIssues } from "../crawlers/githubIssues.mjs";
import { crawlGithubRepos } from "../crawlers/githubRepos.mjs";
import { crawlHN } from "../crawlers/hn.mjs";
import { crawlDevto } from "../crawlers/devto.mjs";
import { crawlV2ex } from "../crawlers/v2ex.mjs";
import { crawlJuejin } from "../crawlers/juejin.mjs";
import { crawlGenericSource } from "../crawlers/generic.mjs";
import { crawlLinuxDo, crawlDiscourseCommunity, crawlAnthropicOfficial } from "../crawlers/new-sources.mjs";
import { listSourceRecords, computeAdaptiveInterval, BUILTIN_SOURCES } from "../source-registry.mjs";

const PLATFORM_TIER = { x: 0, reddit: 0, linuxdo: 1, cursor_forum: 1, openai_forum: 1, anthropic: 1, hackernews: 2, v2ex: 2, github: 3, devto: 4, juejin: 4 };
export const PLATFORM_PRIORITY = Object.fromEntries(BUILTIN_SOURCES.map((s) => [s.key, PLATFORM_TIER[s.key] ?? 3]));

export const CORE_SKILL_REPOS = [
  { repo: "anthropics/skills", priority: 60 },
  { repo: "anthropics/claude-plugins-official", priority: 55 },
  { repo: "anthropics/knowledge-work-plugins", priority: 52 },
  { repo: "openai/skills", priority: 55 },
  { repo: "openai/plugins", priority: 50 },
  { repo: "openai/codex", priority: 45 },
  { repo: "obra/superpowers", priority: 44 },
  { repo: "googleworkspace/cli", priority: 40 },
];

export async function collectCodeSearchSeeds(signal, logger = () => {}) {
  const repoSet = new Map();
  for (const q of ["filename:SKILL.md", "filename:SKILL.md path:skills"]) {
    if (signal?.aborted) break;
    try {
      const found = await searchSkillCode(q, 60, { signal });
      for (const r of found) {
        if (!repoSet.has(r.repo.toLowerCase())) repoSet.set(r.repo.toLowerCase(), { repo: r.repo, paths: r.paths, stars: r.stars });
      }
      logger(`Code search "${q}": ${found.length} repos`);
    } catch (e) {
      if (signal?.aborted || e.code === "ABORTED") break;
      logger(`Code search error: ${e.message}`);
    }
  }
  return [...repoSet.values()];
}

function builtinRunner(key, rec) {
  switch (key) {
    case "x": return (sig, l, ctx) => crawlX(sig, l, ctx);
    case "reddit": return (sig, l, ctx) => crawlReddit(sig, l, ctx);
    case "github": return async (sig, l, ctx) => {
      const deps = ctx?.deps || {};
      const issues = await crawlGithubIssues(sig, l, ctx, deps);
      const repos = await crawlGithubRepos(sig, l, ctx, deps);
      if (Array.isArray(repos)) return [...issues, ...repos];
      return { posts: [...issues, ...(repos?.posts || [])], cursor: repos?.cursor, parsedTotal: (repos?.parsedTotal || 0) + issues.length };
    };
    case "hackernews": return (sig, l) => crawlHN(sig, l);
    case "linuxdo": return (sig, l, ctx) => crawlLinuxDo(sig, l, ctx);
    case "cursor_forum": return (sig, l, ctx) => crawlDiscourseCommunity("cursor_forum", sig, l, ctx);
    case "openai_forum": return (sig, l, ctx) => crawlDiscourseCommunity("openai_forum", sig, l, ctx);
    case "anthropic": return (sig, l, ctx) => crawlAnthropicOfficial(sig, l, ctx);
    case "v2ex": return (sig, l) => crawlV2ex(sig, l);
    case "devto": return (sig, l) => crawlDevto(sig, l);
    case "juejin": return (sig, l) => crawlJuejin(sig, l);
    default: return rec ? (sig, l, ctx) => crawlGenericSource({ ...rec, proxy: rec.proxy ?? true }, { signal: sig, onLog: l, state: ctx.cursor || {} }) : null;
  }
}

export function buildSourceDef(rec) {
  const isBuiltin = rec.kind === "builtin";
  const runner = builtinRunner(isBuiltin ? rec.key : "", isBuiltin ? null : rec);
  return {
    key: rec.key,
    label: rec.label,
    kind: isBuiltin ? "builtin" : rec.kind,
    participation: rec.participation || "editorial",
    intervalMinutes: rec.intervalMinutes || 360,
    timeoutMs: rec.timeoutMs || (isBuiltin ? 180000 : 120000),
    maxRetries: rec.maxRetries ?? (isBuiltin ? 1 : 0),
    enabled: rec.enabled !== false,
    cursor: rec.cursor || {},
    fn: runner || (async () => []),
  };
}

export function listSourceDefs({ enabledOnly = false } = {}) {
  return listSourceRecords()
    .filter((r) => !enabledOnly || r.enabled)
    .map(buildSourceDef);
}

export function getSourceDef(key) {
  return listSourceDefs().find((s) => s.key === key) || null;
}

export function computeNextRunForSource(rec, { consecutiveFailures = 0, emptyRuns = 0 } = {}) {
  const row = db.prepare("SELECT enabled, interval_minutes, participation, config_json FROM source_health WHERE source = ?").get(rec.key);
  const enabled = row ? row.enabled !== 0 : rec.enabled !== false;
  if (!enabled) return { nextRunAt: null, intervalMinutes: rec.intervalMinutes || row?.interval_minutes || 360 };
  const baseInterval = Number(row?.interval_minutes || rec.intervalMinutes || 360);
  const participation = row?.participation || rec.participation || "editorial";
  let cfg = {};
  try { cfg = row?.config_json ? JSON.parse(row.config_json) : {}; } catch {}
  const minMinutes = Number(cfg.minIntervalMinutes) || (participation === "hot_signal" ? 120 : 60);
  const maxMinutes = Number(cfg.maxIntervalMinutes) || (participation === "hot_signal" ? 2880 : 1440);
  const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString();
  const platforms = rec.platform && rec.platform !== rec.key ? [rec.platform, rec.key] : [rec.key];
  const ph = platforms.map(() => "?").join(",");
  const posts7d = db.prepare(`
    SELECT COUNT(*) AS c FROM posts p
    WHERE (p.source_key IN (${ph}) OR (p.source_key = '' AND p.platform IN (${ph}))) AND COALESCE(p.created_at, p.fetched_at) >= ?
  `).get(...platforms, ...platforms, cutoff).c;
  const lastBatchCount = prevPostCountFor(rec.key) || 0;
  const perDay = (posts7d / 7) + (lastBatchCount > 0 ? Math.min(20, lastBatchCount / 8) : 0);
  const nextInterval = computeAdaptiveInterval(baseInterval, {
    perDay,
    emptyRuns,
    consecutiveFailures,
    participation,
    minMinutes,
    maxMinutes,
  });
  return {
    intervalMinutes: baseInterval,
    effectiveIntervalMinutes: nextInterval,
    nextRunAt: new Date(Date.now() + nextInterval * 60_000).toISOString(),
  };
}

function prevPostCountFor(key) {
  return Number(db.prepare("SELECT last_count AS c FROM source_health WHERE source = ?").get(key)?.c || 0);
}

function buildSourceContext(src) {
  let persistedCursor = {};
  try {
    const row = db.prepare("SELECT cursor_json FROM source_health WHERE source = ?").get(src.key);
    if (row?.cursor_json) persistedCursor = JSON.parse(row.cursor_json) || {};
  } catch {}
  const ctx = { cursor: { ...persistedCursor, ...(src.cursor || {}) }, participation: src.participation || "editorial" };
  // When src carries a stale snapshot, persisted keys must win on subsequent invocations.
  if (Object.keys(persistedCursor).length) ctx.cursor = { ...persistedCursor };
  if (src.key === "x" && !Array.isArray(ctx.knownPostIds)) {
    ctx.knownPostIds = db.prepare("SELECT id FROM posts WHERE platform = 'x' ORDER BY fetched_at DESC LIMIT 6000").all().map((r) => r.id);
    ctx.topAuthors = db.prepare(`
      SELECT p.author AS author, COUNT(DISTINCT m.post_id) AS c
      FROM posts p JOIN mentions m ON m.post_id = p.id
      WHERE p.platform = 'x' AND p.author != '' AND p.author NOT LIKE '%bot%'
      GROUP BY p.author ORDER BY c DESC LIMIT 20
    `).all().map((r) => r.author);
  }
  return ctx;
}

export async function runSourceWithTimeout(src, options = {}) {
  const { parentSignal, logger = () => {}, maxRetries = 1, respectBackoff = true, runId = null, previewOnly = false, srcCtx = null } = options;
  const t0 = Date.now();
  const label = src.label || src.key;
  const kind = src.kind || "builtin";
  const prevHealth = db.prepare("SELECT next_retry_at, consecutive_failures, empty_runs FROM source_health WHERE source = ?").get(src.key);
  if (!previewOnly && respectBackoff && prevHealth?.next_retry_at && new Date(prevHealth.next_retry_at).getTime() > Date.now()) {
    logger(`${label} skipped by backoff until ${prevHealth.next_retry_at}`);
    return { key: src.key, label, status: "backoff", count: 0, newCount: 0, ms: 0, error: "backoff", skipped: true };
  }

  const context = srcCtx || buildSourceContext(src);
  let attempt = 0;
  let lastErr = null;
  while (attempt <= maxRetries) {
    if (parentSignal?.aborted) break;
    attempt++;
    const ac = new AbortController();
    const onParentAbort = () => ac.abort();
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    let timer = null;
    const timeoutPromise = new Promise((_, rej) => {
      timer = setTimeout(() => {
        rej(Object.assign(new Error(`Source timeout (${src.timeoutMs / 1000}s)`), { code: "SOURCE_TIMEOUT" }));
        ac.abort();
      }, src.timeoutMs);
    });
    try {
      const rawResult = await Promise.race([src.fn(ac.signal, logger, { ...context, deadlineMs: Date.now() + src.timeoutMs - 2500, preview: previewOnly }), timeoutPromise]);
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      if (parentSignal?.aborted) {
        return { key: src.key, label, status: "cancelled", count: 0, newCount: 0, ms: Date.now() - t0, error: "cancelled" };
      }
      const isObj = rawResult && !Array.isArray(rawResult) && typeof rawResult === "object";
      const rawPosts = Array.isArray(rawResult) ? rawResult : (Array.isArray(rawResult?.posts) ? rawResult.posts : []);
      const cursor = isObj && rawResult.cursor !== undefined ? rawResult.cursor : undefined;
      const parsedTotal = isObj && Number.isFinite(rawResult.parsedTotal) ? rawResult.parsedTotal : rawPosts.length;
      const seenIds = new Set();
      const posts = [];
      let botSkipped = 0;
      for (const p of rawPosts) {
        if (!p || !p.id || !p.url || seenIds.has(p.id)) continue;
        seenIds.add(p.id);
        if (isBotAuthor(p.author)) { botSkipped++; continue; }
        posts.push({ ...p, sourceKey: p.sourceKey || src.key });
      }
      if (botSkipped) logger(`${label} skipped ${botSkipped} bot-authored entries`);
      if (previewOnly) {
        const ms = Date.now() - t0;
        return { key: src.key, label, status: "ok", count: posts.length, newCount: null, parsedTotal, posts, ms, error: null };
      }
      const existsStmt = db.prepare("SELECT 1 AS x FROM posts WHERE id = ?");
      const newCount = posts.filter((p) => !existsStmt.get(p.id)).length;
      const ms = Date.now() - t0;
      const nextEmptyRuns = newCount === 0 ? ((prevHealth?.empty_runs || 0) + 1) : 0;
      const sched = computeNextRunForSource(src, { consecutiveFailures: 0, emptyRuns: nextEmptyRuns });
      const healthInfo = {
        ok: true, count: posts.length, newCount, ms, cursor, participation: src.participation, label, kind,
        nextRunAt: sched.nextRunAt, intervalMinutes: sched.intervalMinutes,
      };
      if (runId) {
        for (const p of posts) stagePost(runId, p);
        stageSourceHealth(runId, src.key, healthInfo);
      } else {
        inTransaction(() => { for (const p of posts) upsertPost(p); });
        recordSourceResult(src.key, healthInfo);
      }
      logEvent("crawl.source.ok", { runSource: src.key, count: posts.length, newCount, ms, runId });
      return {
        key: src.key, label, status: "ok", count: posts.length, newCount, parsedTotal, ms, error: null,
        nextRunAt: sched.nextRunAt, effectiveIntervalMinutes: sched.effectiveIntervalMinutes,
      };
    } catch (e) {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      lastErr = e;
      if (parentSignal?.aborted || (e.code === "ABORTED" && parentSignal?.aborted)) break;
      const isTimeout = e.code === "SOURCE_TIMEOUT" || /timeout/i.test(e.message || "");
      const canRetry = attempt <= maxRetries && !isTimeout && /HTTP 429|HTTP 5|network|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|unreachable/i.test(e.message || "");
      if (!canRetry) break;
      const delayMs = 2000 * Math.pow(2, attempt - 1);
      logger(`${label} attempt ${attempt} failed (${e.message}), retrying in ${delayMs}ms`);
      await sleep(delayMs, parentSignal);
    }
  }
  const ms = Date.now() - t0;
  if (previewOnly && lastErr?.code === "SOURCE_TIMEOUT" && !parentSignal?.aborted) {
    return { key: src.key, label, status: "partial", count: 0, newCount: null, parsedTotal: 0, posts: [], ms, error: lastErr.message, partialTimeout: true };
  }
  if (parentSignal?.aborted || previewOnly) {
    if (previewOnly) throw lastErr || Object.assign(new Error("Preview cancelled"), { code: "ABORTED" });
    return { key: src.key, label, status: "cancelled", count: 0, newCount: 0, ms, error: "cancelled" };
  }
  const errMsg = lastErr?.message || "unknown error";
  const sched = computeNextRunForSource(src, {
    consecutiveFailures: (prevHealth?.consecutive_failures || 0) + 1,
    emptyRuns: prevHealth?.empty_runs || 0,
  });
  const failInfo = { ok: false, ms, error: errMsg, label, kind, nextRunAt: sched.nextRunAt };
  const health = runId ? stageSourceHealth(runId, src.key, failInfo) : recordSourceResult(src.key, failInfo);
  logEvent("crawl.source.failed", { runSource: src.key, error: errMsg, ms, consecutiveFailures: health.consecutiveFailures, runId });
  return { key: src.key, label, status: "error", count: 0, newCount: 0, ms, error: errMsg, nextRunAt: sched.nextRunAt };
}
