import { searchSkillCode } from "../github.mjs";
import db, { upsertPost, recordSourceResult, stagePost, stageSourceHealth, inTransaction } from "../db.mjs";
import { logEvent } from "../logger.mjs";
import { sleep } from "../env.mjs";

export const PLATFORM_PRIORITY = { x: 0, reddit: 1, hackernews: 2, v2ex: 2, juejin: 3, devto: 3, github: 4 };

export const CORE_SKILL_REPOS = [
  { repo: "anthropics/skills", maxPaths: 24 },
  { repo: "openai/skills", maxPaths: 22 },
  { repo: "obra/superpowers", maxPaths: 12 },
  { repo: "googleworkspace/cli", maxPaths: 8 },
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

export async function runSourceWithTimeout(src, options = {}) {
  const { parentSignal, logger = () => {}, maxRetries = 1, respectBackoff = true, runId = null } = options;
  const t0 = Date.now();
  const prevHealth = db.prepare("SELECT next_retry_at, consecutive_failures FROM source_health WHERE source = ?").get(src.key);
  if (respectBackoff && prevHealth?.next_retry_at && new Date(prevHealth.next_retry_at).getTime() > Date.now()) {
    logger(`${src.label} skipped by backoff until ${prevHealth.next_retry_at}`);
    return { key: src.key, label: src.label, status: "backoff", count: 0, ms: 0, error: "backoff", skipped: true };
  }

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
      const rawPosts = await Promise.race([src.fn(ac.signal, logger), timeoutPromise]);
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      if (parentSignal?.aborted) {
        return { key: src.key, label: src.label, status: "cancelled", count: 0, ms: Date.now() - t0, error: "cancelled" };
      }
      const posts = (rawPosts || []).filter((p) => p && p.id && p.url);
      const ms = Date.now() - t0;
      if (runId) {
        for (const p of posts) stagePost(runId, p);
        stageSourceHealth(runId, src.key, { ok: true, count: posts.length, ms });
      } else {
        inTransaction(() => { for (const p of posts) upsertPost(p); });
        recordSourceResult(src.key, { ok: true, count: posts.length, ms });
      }
      logEvent("crawl.source.ok", { runSource: src.key, count: posts.length, ms, runId });
      return { key: src.key, label: src.label, status: "ok", count: posts.length, ms, error: null };
    } catch (e) {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
      lastErr = e;
      if (parentSignal?.aborted || (e.code === "ABORTED" && parentSignal?.aborted)) break;
      const isTimeout = e.code === "SOURCE_TIMEOUT" || /timeout/i.test(e.message || "");
      const canRetry = attempt <= maxRetries && !isTimeout && /HTTP 429|HTTP 5|network|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|unreachable/i.test(e.message || "");
      if (!canRetry) break;
      const delayMs = 2000 * Math.pow(2, attempt - 1);
      logger(`${src.label} attempt ${attempt} failed (${e.message}), retrying in ${delayMs}ms`);
      await sleep(delayMs, parentSignal);
    }
  }
  const ms = Date.now() - t0;
  if (parentSignal?.aborted) {
    return { key: src.key, label: src.label, status: "cancelled", count: 0, ms, error: "cancelled" };
  }
  const errMsg = lastErr?.message || "unknown error";
  const health = runId
    ? stageSourceHealth(runId, src.key, { ok: false, ms, error: errMsg })
    : recordSourceResult(src.key, { ok: false, ms, error: errMsg });
  logEvent("crawl.source.failed", { runSource: src.key, error: errMsg, ms, consecutiveFailures: health.consecutiveFailures, runId });
  return { key: src.key, label: src.label, status: "error", count: 0, ms, error: errMsg };
}
