import { chatJson, mapLimit, getLaneCircuitState, isModelPauseError } from "./kimi.mjs";
import { fetchRepoBundle, fetchSkillMd, extractGithubUrls } from "./github.mjs";
import db, {
  getSkillByRepoPath, createRun, finishRun, appendRunLog, reconcileRuns, getStats,
  stageSkill, stageLinkMention, stageLinkRepoMention, publishRunStaging, clearRunStaging, getActiveExternalRun,
  stageAvailability, stagePipelineTask, getStagedTasks, getUnprocessedPostsWithStaged, getPostWithStaged,
  pruneOldData, getTaskBacklogStats, getPipelineTasks, getPipelineTaskPostIds,
  stageTaskOutcome, taskKeyOf, taskRetryDelayMs,
} from "./db.mjs";
import { getStagedOrCanonicalRepoCache, stageRepoCache } from "./db/staging.mjs";
import { reconcileSkillMerges } from "./dedup.mjs";
import { analyzePostMentionProfile, shouldKeepPostMention, shouldKeepRepoMention, skillMatchesHintDir, postTextMentionsHint } from "./mention-quality.mjs";
import { extractCapabilities } from "./capabilities.mjs";
import { logEvent } from "./logger.mjs";
import { isAbortError } from "./crawlers/common.mjs";
import { ensureBuiltinSourcesRegistered } from "./source-registry.mjs";
import {
  skillIdOf, parseFrontmatter, pickRepresentativePaths, analyzeSkillWithKimi,
  normalizeSubHint,
} from "./pipeline/analyze.mjs";
import { sortPostsForExtraction, extractRecommendationsFromPosts } from "./pipeline/extract-posts.mjs";
import { CORE_SKILL_REPOS, PLATFORM_PRIORITY, collectCodeSearchSeeds, runSourceWithTimeout, listSourceDefs } from "./pipeline/sources.mjs";
import { semanticDedup } from "./pipeline/dedup-stage.mjs";

export {
  skillIdOf, parseFrontmatter, pickRepresentativePaths, analyzeSkillWithKimi,
  sortPostsForExtraction, extractRecommendationsFromPosts,
  CORE_SKILL_REPOS, PLATFORM_PRIORITY, runSourceWithTimeout,
};

export const crawlState = {
  running: false,
  stage: "idle",
  stageLabel: "空闲",
  startedAt: null,
  finishedAt: null,
  logs: [],
  sources: [],
  stats: null,
  error: null,
};

let abortController = null;
let currentRunId = null;

function log(msg) {
  const line = { time: new Date().toISOString(), text: msg };
  crawlState.logs.push(line);
  if (crawlState.logs.length > 300) crawlState.logs.shift();
  if (currentRunId) {
    const now = Date.now();
    if (!log._lastFlush || now - log._lastFlush >= 2000) {
      log._lastFlush = now;
      try { appendRunLog(currentRunId, crawlState.logs); } catch {}
    }
  }
  console.log(`[crawl] ${msg}`);
}

function setStage(stage, label) {
  crawlState.stage = stage;
  crawlState.stageLabel = label;
  log(`== ${label}`);
}

function cancelledError() {
  return Object.assign(new Error("Pipeline cancelled"), { code: "ABORTED" });
}

export function computeBacklogStats({ unprocessedCount, candidatesCount, selectedPosts, targetRepoCount, selectedRepoCount, resolvedTaskCount, finalTaskCount }) {
  const unprocessedAfter = Math.max(0, candidatesCount - selectedPosts) + Math.max(0, unprocessedCount - candidatesCount);
  const items = {
    postsBeyondExtractLimit: Math.max(0, candidatesCount - selectedPosts),
    reposBeyondScanLimit: Math.max(0, targetRepoCount - selectedRepoCount),
    skillsBeyondAnalyzeLimit: Math.max(0, resolvedTaskCount - finalTaskCount),
    unprocessedPostsRemaining: unprocessedAfter,
  };
  const totalDeferred = items.postsBeyondExtractLimit + items.reposBeyondScanLimit + items.skillsBeyondAnalyzeLimit;
  return { partialCoverage: totalDeferred > 0 || unprocessedAfter > 0, deferred: items, deferredTotal: totalDeferred };
}

// Recover skill tasks whose previous attempts failed only because the LLM circuit
// or budget was open. They never reached the model and must not stay penalised.
export function recoverCircuitPausedTasks() {
  const nowIso = new Date().toISOString();
  return db.prepare(`
    UPDATE pipeline_tasks
    SET status = 'pending', attempts = 0, next_retry_at = 0,
        last_error = '', updated_at = ?
    WHERE status = 'failed'
      AND last_error IN ('Model circuit open', 'Daily LLM budget exceeded')
  `).run(nowIso).changes;
}

function defaultSources(options = {}) {
  const only = Array.isArray(options.onlySourceKeys) && options.onlySourceKeys.length ? new Set(options.onlySourceKeys) : null;
  return listSourceDefs({ enabledOnly: true }).filter((s) => !only || only.has(s.key));
}

const rowToRepoTask = (t) => ({
  kind: "repo",
  targetKey: t.targetKey || taskKeyOf("repo", t.repo),
  repo: String(t.repo).toLowerCase(),
  path: "",
  stage: "scan_repo",
  hints: t.hints || [],
  mentions: t.mentions || {},
  postIds: Object.keys(t.mentions || {}),
  priority: t.priority || 0,
  maxPaths: t.maxPaths || 8,
  discovery: t.discovery || "social",
  meta: t.meta || {},
  attempts: t.attempts || 0,
  subMentions: t.subMentions || t.meta?.subMentions || {},
});

function mergeRepoTaskInto(map, t, extra = {}) {
  const repo = String(t.repo || "").toLowerCase();
  if (!repo) return null;
  const targetKey = taskKeyOf("repo", repo);
  const prev = map.get(targetKey);
  const next = prev || rowToRepoTask({ repo });
  next.hints = [...new Set([...next.hints, ...(t.hints || []), ...(t.subPathHint ? [normalizeSubHint(t.subPathHint)] : []), ...(extra.hints || [])].filter(Boolean))];
  next.mentions = { ...next.mentions, ...(t.mentions || {}), ...(extra.mentions || {}) };
  next.postIds = [...new Set([...(next.postIds || []), ...(t.postIds || []), ...Object.keys(next.mentions)])];
  next.priority = Math.max(next.priority || 0, Number(t.priority || 0), Number(extra.priority || 0));
  next.maxPaths = Math.max(next.maxPaths || 8, Number(t.maxPaths || 0), Number(extra.maxPaths || 0));
  next.meta = { ...(next.meta || {}), ...(t.meta || {}), ...(next.subMentions && Object.keys(next.subMentions).length ? { subMentions: next.subMentions } : {}) };
  if (t.discovery === "core" || extra.discovery === "core") next.discovery = "core";
  else if (next.discovery !== "social" && next.discovery !== "github") next.discovery = t.discovery || extra.discovery || next.discovery || "social";
  if (t.discovery === "social" || extra.discovery === "social") next.discovery = "social";
  if (t.subMentions || extra.subMentions) {
    next.subMentions = next.subMentions || {};
    for (const src of [t.subMentions || {}, extra.subMentions || {}]) {
      for (const [hp, m] of Object.entries(src)) next.subMentions[hp] = { ...(next.subMentions[hp] || {}), ...m };
    }
  }
  if (Object.keys(next.subMentions || {}).length) next.meta = { ...next.meta, subMentions: next.subMentions };
  map.set(targetKey, next);
  return next;
}

function isCachedValidSkill(task, options) {
  if (options.reanalyze) return null;
  const ex = getSkillByRepoPath(task.repo, task.path);
  return !!(ex && ex.summary && ex.summary.length >= 8 && !/^[>|]+$/.test(ex.summary) && ex.skill_md) ? ex : null;
}

function orderAllSkillPaths(t, bundle) {
  const all = [...new Set(bundle.skillPaths || [])];
  const hints = [...new Set([...(t.hints || []), ...Object.keys(t.subMentions || {})].filter(Boolean))];
  const pathRank = (p) => {
    const lp = p.toLowerCase();
    if (lp === "skill.md") return -100;
    if (hints.some((h) => skillMatchesHintDir(p, h))) return -50;
    return p.split("/").length;
  };
  return all.sort((a, b) => pathRank(a) - pathRank(b) || a.localeCompare(b));
}

function officialRepoBasePriority(repoLow, fallback = 20) {
  if (repoLow.startsWith("anthropics/") || repoLow === "openai/skills" || repoLow === "openai/plugins" || repoLow === "openai/codex") return 50;
  if (/^(?:obra|googleworkspace|vercel-labs)\//.test(repoLow)) return 35;
  return fallback;
}

function reopenOfficialRepoEnumerationsOnce() {
  const flagKey = "repo_enumeration_v2";
  if (db.prepare("SELECT value FROM meta_kv WHERE key = ?").get(flagKey)) return 0;
  const repos = CORE_SKILL_REPOS.map((c) => c.repo.toLowerCase());
  const ph = repos.map(() => "?").join(",");
  const r = db.prepare(`
    UPDATE pipeline_tasks SET status = 'pending', next_retry_at = 0,
      priority = CASE WHEN priority < 50 THEN 50 ELSE priority END,
      max_paths = 5000, updated_at = ?
    WHERE kind = 'repo' AND LOWER(repo) IN (${ph})
      AND status IN ('done', 'parked', 'failed')
  `).run(new Date().toISOString(), ...repos);
  db.prepare("INSERT INTO meta_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(flagKey, new Date().toISOString());
  return r.changes;
}

function mentionsForSkillPath({ t, skillPath, postCache }) {
  const out = new Map();
  const pl = String(skillPath || "").toLowerCase();
  const repoLow = String(t.repo || "").toLowerCase();
  const profiles = new Map();
  const profileOf = (p) => {
    if (!profiles.has(p.id)) profiles.set(p.id, analyzePostMentionProfile(p, 0));
    return profiles.get(p.id);
  };
  function consider(m) {
    for (const [pid, note] of Object.entries(m || {})) {
      const p = postCache.get(pid);
      if (!p) continue;
      const textLower = `${p.title || ""}\n${p.content || ""}`.toLowerCase();
      if (shouldKeepPostMention({ postTextLower: textLower, postProfile: profileOf(p), repoLow, skillPath }) && !out.has(pid)) {
        out.set(pid, note);
      }
    }
  }
  consider(t.mentions);
  for (const [hintPath, mMap] of Object.entries(t.subMentions || {})) {
    if (!hintPath || !skillMatchesHintDir(skillPath, hintPath)) continue;
    const filtered = {};
    for (const [pid, note] of Object.entries(mMap || {})) {
      const p = postCache.get(pid);
      if (p && postTextMentionsHint(`${p.title || ""}\n${p.content || ""}`, hintPath)) filtered[pid] = note;
    }
    consider(filtered);
  }
  return out;
}

export async function runPipeline(options = {}) {
  reconcileRuns();
  recoverCircuitPausedTasks();
  if (!options.focused) {
    try { reopenOfficialRepoEnumerationsOnce(); } catch {}
  }
  ensureBuiltinSourcesRegistered();
  const deps = options.deps || {};
  const baseFetchRepoBundle = deps.fetchRepoBundle || fetchRepoBundle;
  const baseFetchSkillMd = deps.fetchSkillMd || fetchSkillMd;
  const doAnalyzeSkill = deps.analyzeSkill || analyzeSkillWithKimi;
  const chatForPosts = deps.chatJson || chatJson;

  if (options.skipExternalCheck !== true) {
    const ext = getActiveExternalRun();
    if (ext) throw new Error(`另一个抓取进程（run #${ext.id}）正在运行，请稍后再试`);
  }
  crawlState.running = true;
  crawlState.stage = "crawling";
  crawlState.stageLabel = "正在抓取社交平台帖子";
  crawlState.startedAt = new Date().toISOString();
  crawlState.finishedAt = null;
  crawlState.logs = [];
  crawlState.sources = [];
  crawlState.stats = null;
  crawlState.error = null;
  abortController = new AbortController();
  const signal = abortController.signal;
  const runId = options.runId || createRun();
  currentRunId = runId;
  const localLog = (msg, fields = {}) => {
    log(msg);
    logEvent("crawl.log", { runId, ...fields, text: String(msg) });
  };
  const stats = {
    sources: {}, postsFetched: 0, skillsAnalyzed: 0, skillsReused: 0, skillsSkipped: 0,
    duplicatesMerged: 0, totalSkills: 0, totalPosts: 0, partialCoverage: false,
    backlogRemaining: 0, deferred: {}, cancelled: false,
  };
  const throwIfCancelled = () => { if (signal.aborted) throw cancelledError(); };
  const tStart = Date.now();
  const repoCacheAdapter = {
    get: (repo) => getStagedOrCanonicalRepoCache(runId, repo),
    set: (repo, meta, sp, rl) => { if (!signal.aborted) stageRepoCache(runId, repo, meta, sp, rl); },
  };
  const doFetchRepoBundle = (repo, hint, opts = {}) => baseFetchRepoBundle(repo, hint, {
    signal,
    ...opts,
    ...(deps.fetchRepoBundle ? {} : { cache: repoCacheAdapter }),
  });
  const doFetchSkillMd = (repo, branch, p, opts = {}) => baseFetchSkillMd(repo, branch, p, { signal, ...opts });
  const markDoneTask = (kind, key) => { if (!signal.aborted) stageTaskOutcome(runId, kind, key, "done"); };
  const markRetryTask = (kind, key, attempts, message) => {
    if (signal.aborted) return;
    stageTaskOutcome(runId, kind, key, "retry", {
      nextRetryAt: Date.now() + taskRetryDelayMs((attempts || 0) + 1),
      lastError: message,
    });
  };

  try {
    if (!options.skipCrawl) {
      await Promise.all((options.sources || defaultSources(options)).map(async (src) => {
        const record = { key: src.key, label: src.label, status: "running", count: 0, ms: 0, error: null };
        crawlState.sources.push(record);
        if (src.enabled === false) {
          Object.assign(record, { status: "disabled", ms: 0 });
          return;
        }
        const res = await runSourceWithTimeout(src, {
          parentSignal: signal,
          logger: localLog,
          maxRetries: src.maxRetries ?? 1,
          respectBackoff: options.respectBackoff !== false,
          runId,
        });
        Object.assign(record, res);
        stats.sources[src.key] = res.status === "ok" ? res.count : 0;
        if (res.status === "ok") stats.postsFetched += res.count;
        if (res.status === "backoff") log(`${src.label} 处于退避冷却期，本轮跳过`);
        else if (res.status === "cancelled") log(`${src.label} 已取消`);
        else if (res.status === "ok") log(`${src.label} fetched ${res.count} posts (${res.newCount ?? "?"} new) in ${(res.ms / 1000).toFixed(1)}s`);
        else log(`${src.label} failed: ${res.error}`);
      }));
    }
    throwIfCancelled();

    const maxUnprocessed = options.maxUnprocessed || 900;
    let unprocessed = getUnprocessedPostsWithStaged(runId, (options.onlyPostSourceKeys || options.onlyPostIds) ? 1500 : maxUnprocessed);
    if (Array.isArray(options.onlyPostIds) && options.onlyPostIds.length) {
      const allowedIds = new Set(options.onlyPostIds.map(String));
      unprocessed = unprocessed.filter((p) => allowedIds.has(p.id));
    }
    if (Array.isArray(options.onlyPostSourceKeys) && options.onlyPostSourceKeys.length) {
      const allowedSrc = new Set(options.onlyPostSourceKeys);
      unprocessed = unprocessed.filter((p) => allowedSrc.has(p.source_key || p.platform)).slice(0, maxUnprocessed);
    }
    const maxKimiPosts = options.maxKimiPosts || 650;
    setStage("extracting", `模型提炼帖子链接 (${unprocessed.length} 篇)`);
    const extracted = await extractRecommendationsFromPosts(unprocessed, maxKimiPosts, {
      signal, chat: chatForPosts, fetchBundle: doFetchRepoBundle, logger: localLog,
      deferMarking: true, runId, cache: repoCacheAdapter,
    });
    throwIfCancelled();

    const focused = options.focused === true;
    const coreRepos = focused ? [] : (options.coreRepos || CORE_SKILL_REPOS);
    const discoveredRepos = new Map();
    const subMentionsByRepo = new Map();
    for (const item of extracted) {
      const itemIsRepoSeed = item.repoSeed === true;
      for (const rec of item.items || []) {
        const repoLow = rec.repo.toLowerCase();
        const hint = normalizeSubHint(rec.subPathHint);
        const discovery = itemIsRepoSeed || rec.discovery === "github" ? "github" : "social";
        mergeRepoTaskInto(discoveredRepos, { repo: rec.repo, hints: hint ? [hint] : [], maxPaths: hint ? 20 : 8, priority: discovery === "github" ? 25 : 40 }, {
          mentions: discovery === "social" ? { [item.postId]: rec.note || "" } : {},
          discovery,
        });
        if (discovery !== "social") continue;
        const repoObj = discoveredRepos.get(repoLow);
        if (hint) {
          if (!subMentionsByRepo.has(repoLow)) subMentionsByRepo.set(repoLow, {});
          const sub = subMentionsByRepo.get(repoLow);
          sub[hint] = { ...(sub[hint] || {}), [item.postId]: rec.note || "" };
          if (repoObj) repoObj.subMentions = { ...(repoObj.subMentions || {}), [hint]: { ...(repoObj.subMentions?.[hint] || {}), [item.postId]: rec.note || "" } };
        } else {
          // Root-only repo mentions stay in repoObj.mentions and are partitioned
          // per skill path at repo scan time via shouldKeepPostMention.
        }
      }
    }
    for (const c of coreRepos) {
      mergeRepoTaskInto(discoveredRepos, { repo: c.repo, priority: c.priority || 100, maxPaths: 5000, discovery: "core" }, { discovery: "core" });
    }
    setStage("code_search", "GitHub 代码检索补充 SKILL.md 本体");
    const seeds = (options.skipCodeSearch || focused) ? [] : await collectCodeSearchSeeds(signal, localLog);
    throwIfCancelled();
    for (const s of seeds) {
      mergeRepoTaskInto(discoveredRepos, {
        repo: s.repo, hints: (s.paths || []).slice(0, 2).map((p) => p.replace(/\/SKILL\.md$/i, "")),
        meta: { stars: s.stars || 0 }, priority: 10 + Math.min(20, Math.floor((s.stars || 0) / 500)),
      }, { discovery: "github" });
    }

    for (const t of discoveredRepos.values()) {
      const subM = subMentionsByRepo.get(t.repo) || t.subMentions || {};
      const metaWithSubs = Object.keys(subM).length ? { ...t.meta, subMentions: subM } : t.meta;
      if (!signal.aborted) stagePipelineTask(runId, { ...t, meta: metaWithSubs, subMentions: subM });
    }

    const maxRepos = options.maxRepos || 180;
    const mergedRepos = new Map(discoveredRepos);
    const persistedRepoTasks = focused ? [] : getPipelineTasks({ kind: "repo", status: ["pending", "failed"], dueOnly: true, limit: Math.max(maxRepos * 5, 600) });
    for (const t of persistedRepoTasks) {
      const full = rowToRepoTask(t);
      full.subMentions = { ...(t.meta?.subMentions || {}), ...(discoveredRepos.get(t.targetKey)?.subMentions || {}) };
      full.meta = { ...full.meta, ...(Object.keys(full.subMentions).length ? { subMentions: full.subMentions } : {}) };
      mergeRepoTaskInto(mergedRepos, { ...full, hints: t.hints, mentions: t.mentions, maxPaths: t.maxPaths }, { priority: t.priority });
    }
    for (const t of getStagedTasks(runId, "repo")) {
      mergeRepoTaskInto(mergedRepos, t);
    }
    const staleCutoff = Date.now() - 24 * 3600 * 1000;
    for (const t of (focused ? [] : getPipelineTasks({ kind: "repo", status: "done", limit: 40 }))) {
      if (new Date(t.updatedAt).getTime() < staleCutoff && !mergedRepos.has(t.targetKey)) {
        mergeRepoTaskInto(mergedRepos, rowToRepoTask(t));
      }
    }
    const allTargets = [...mergedRepos.values()].sort((a, b) => {
      const coreDiff = (b.discovery === "core" ? 1 : 0) - (a.discovery === "core" ? 1 : 0);
      if (coreDiff !== 0) return coreDiff;
      return (b.priority - a.priority) || (Object.keys(b.mentions).length - Object.keys(a.mentions).length);
    });
    const selectedRepoTasks = allTargets.slice(0, maxRepos);

    const resolvedTasks = [];
    setStage("resolving", `扫描 GitHub 仓库 SKILL.md 实现 (0/${selectedRepoTasks.length})`);
    let resolvedCount = 0;
    let repoFetchFailed = 0;

    await mapLimit(selectedRepoTasks, 4, async (t) => {
      if (signal.aborted) return;
      const hints = t.hints || [];
      const hint = hints.length ? [...hints].sort((a, b) => a.length - b.length)[0] : null;
      try {
        const bundle = await doFetchRepoBundle(t.repo, hint, { signal });
        throwIfCancelled();
        resolvedCount++;
        if (!bundle) {
          stats.skillsSkipped++;
          if (!options.skipAvailabilityCheck) stageAvailability(runId, "repo", t.repo, "repo_missing");
          markDoneTask("repo", t.targetKey);
          return;
        }
        if (!options.skipAvailabilityCheck && Array.isArray(bundle.allSkillPaths || bundle.skillPaths)) {
          stageAvailability(runId, "repo_paths", bundle.meta.fullName || t.repo, "active", bundle.allSkillPaths || bundle.skillPaths);
        }
        if (resolvedCount % 15 === 0) {
          crawlState.stageLabel = `扫描 GitHub 仓库 SKILL.md 实现 (${resolvedCount}/${selectedRepoTasks.length})`;
          localLog(`Repo scan progress: ${resolvedCount}/${selectedRepoTasks.length}`);
        }
        if (!bundle.skillPaths || bundle.skillPaths.length === 0) {
          stats.skillsSkipped++;
          if (bundle.readmeLinks && bundle.readmeLinks.length && (t.discovery === "social" || t.discovery !== "core")) {
            for (const childRepo of bundle.readmeLinks.slice(0, 8)) {
              const child = mergeRepoTaskInto(new Map(), {
                repo: childRepo, maxPaths: 6, priority: Math.max(10, (t.priority || 0) - 5),
              }, {
                mentions: t.mentions,
                discovery: "social",
              });
              if (child && child.repo !== t.repo && !signal.aborted) {
                child.postIds = getPipelineTaskPostIds("repo", t.targetKey);
                stagePipelineTask(runId, child);
              }
            }
          }
          markDoneTask("repo", t.targetKey);
          return;
        }
        const paths = orderAllSkillPaths(t, bundle);
        const postRows = [];
        const allRelatedPids = new Set([
          ...Object.keys(t.mentions || {}),
          ...Object.values(t.subMentions || {}).flatMap((m) => Object.keys(m || {})),
          ...(!options.focused ? getPipelineTaskPostIds("repo", t.targetKey) : []),
        ]);
        for (const pid of allRelatedPids) {
          const pr = getPostWithStaged(runId, pid);
          if (pr) postRows.push(pr);
        }
        const postCache = new Map(postRows.map((r) => [r.id, r]));
        const repoLowKey = (bundle.meta.fullName || t.repo).toLowerCase();
        const repoRootMap = { ...(t.mentions || {}) };
        for (const pid of (!options.focused ? getPipelineTaskPostIds("repo", t.targetKey) : [])) {
          if (!(pid in repoRootMap) && postCache.has(pid)) repoRootMap[pid] = "";
        }
        const hasRootSkillMd = (bundle.skillPaths || []).some((sp) => String(sp).toLowerCase() === "skill.md");
        const matchedSpecificPids = new Set();
        if (!hasRootSkillMd) {
          for (const [pid, note] of Object.entries(repoRootMap)) {
            const p = postCache.get(pid);
            if (!p) continue;
            const textLower = `${p.title || ""}\n${p.content || ""}`.toLowerCase();
            const prof = analyzePostMentionProfile(p, 0);
            const anySpecific = bundle.skillPaths.some((sp) => shouldKeepPostMention({ postTextLower: textLower, postProfile: prof, repoLow: repoLowKey, skillPath: sp }))
              || Object.keys(t.subMentions || {}).some((hp) => hp && textLower.includes(hp.toLowerCase()));
            if (!anySpecific && !matchedSpecificPids.has(pid) && shouldKeepRepoMention({ postTextLower: textLower, postProfile: prof, repoLow: repoLowKey, hasRootSkill: false })) {
              stageLinkRepoMention(runId, repoLowKey, pid, note);
            }
          }
        }
        for (const p of paths) {
          const taskObj = Object.keys(repoRootMap).length ? { ...t, mentions: repoRootMap } : t;
          const mentionsMap = mentionsForSkillPath({ t: taskObj, skillPath: p, postCache });
          for (const pid of mentionsMap.keys()) matchedSpecificPids.add(pid);
          const repoFull = repoLowKey;
          const discovery = mentionsMap.size > 0 ? "social" : "github";
          const priority = mentionsMap.size > 0
            ? 60
            : officialRepoBasePriority(repoFull, t.discovery === "core" ? Math.max(40, t.priority || 40) : 20);
          const skillTask = {
            kind: "skill",
            targetKey: taskKeyOf("skill", repoFull, p),
            repo: repoFull,
            path: p,
            stage: "analyze_skill",
            meta: bundle.meta,
            mentions: Object.fromEntries(mentionsMap),
            postIds: [...mentionsMap.keys()],
            priority,
            discovery,
          };
          if (!signal.aborted) stagePipelineTask(runId, skillTask);
          resolvedTasks.push({ ...skillTask, mentionsMap, repoPriority: priority });
        }
        markDoneTask("repo", t.targetKey);
      } catch (e) {
        if (isAbortError(e, signal) || signal.aborted) return;
        repoFetchFailed++;
        resolvedCount++;
        markRetryTask("repo", t.targetKey, t.attempts, e.message);
        localLog(`Repo scan failed ${t.repo}: ${e.message}`, { stage: "resolving", failureType: e.code || "repo_fetch" });
      }
    });
    throwIfCancelled();
    stats.reposFetchFailed = repoFetchFailed;

    const taskMap = new Map();
    const addSkillTask = (task) => {
      const key = taskKeyOf("skill", task.repo, task.path);
      const mentionsMap = task.mentionsMap || new Map(Object.entries(task.mentions || {}));
      const meta = task.meta && task.meta.fullName ? task.meta : { fullName: task.repo, stars: task.meta?.stars || 0, description: task.meta?.description || "", defaultBranch: task.meta?.defaultBranch || "main", pushedAt: task.meta?.pushedAt };
      if (!taskMap.has(key)) taskMap.set(key, { ...task, key, meta, mentionsMap, attempts: task.attempts || 0 });
      else {
        const ex = taskMap.get(key);
        for (const [pid, note] of mentionsMap) ex.mentionsMap.set(pid, note);
        ex.priority = Math.max(ex.priority || 0, task.priority || 0);
      }
    };
    for (const t of (focused ? [] : getPipelineTasks({ kind: "skill", status: ["pending", "failed"], dueOnly: true, limit: Math.max((options.maxSkills || 480) * 3, 1500) }))) {
      addSkillTask({ ...t, key: t.targetKey, meta: t.meta || {} });
    }
    for (const t of resolvedTasks) {
      const key = taskKeyOf("skill", t.repo, t.path);
      if (taskMap.has(key)) {
        const ex = taskMap.get(key);
        for (const [pid, note] of t.mentionsMap) ex.mentionsMap.set(pid, note);
        if (ex.discovery !== "social" && t.mentionsMap.size > 0) {
          ex.discovery = "social";
          stagePipelineTask(runId, { ...t, mentions: Object.fromEntries(ex.mentionsMap), postIds: [...ex.mentionsMap.keys()] });
        }
        continue;
      }
      addSkillTask(t);
      stagePipelineTask(runId, { ...t, mentions: Object.fromEntries(t.mentionsMap), postIds: [...t.mentionsMap.keys()] });
    }
    for (const t of getStagedTasks(runId, "skill")) {
      if (!taskMap.has(taskKeyOf("skill", t.repo, t.path))) addSkillTask(t);
    }

    const isCached = (task) => isCachedValidSkill(task, options);
    for (const task of taskMap.values()) {
      if (signal.aborted) break;
      const cached = isCached(task);
      if (cached) {
        for (const [pid, note] of task.mentionsMap) stageLinkMention(runId, cached.id, pid, note);
        markDoneTask("skill", task.targetKey);
        task._skipAnalysis = true;
      }
    }
    const freshTasks = [...taskMap.values()].filter((t) => !t._skipAnalysis);
    const byRepoGroup = new Map();
    for (const t of freshTasks) {
      const rk = `${Math.floor((t.priority || 0) / 10)}:${t.repo}`;
      if (!byRepoGroup.has(rk)) byRepoGroup.set(rk, []);
      byRepoGroup.get(rk).push(t);
    }
    const repoGroups = [...byRepoGroup.values()].sort((a, b) =>
      (b[0].priority || 0) - (a[0].priority || 0) ||
      b[0].mentionsMap.size - a[0].mentionsMap.size ||
      (b[0].meta.stars || 0) - (a[0].meta.stars || 0)
    );
    const maxSkills = options.maxSkills || 480;
    const interleavedSocial = [];
    for (let round = 0; round < 64 && interleavedSocial.length < maxSkills; round++) {
      for (const g of repoGroups) {
        if (g[round]) interleavedSocial.push(g[round]);
        if (interleavedSocial.length >= maxSkills) break;
      }
    }
    const finalTasks = interleavedSocial.slice(0, maxSkills);

    setStage("analyzing", `阅读 SKILL.md 并生成档案 (0/${finalTasks.length})`);
    let analyzedDone = 0;
    let llmPauseReason = "";
    const deferSkillTask = (task, reason) => {
      // Write back accumulated mentions/notes from this run without touching attempts or backoff.
      stageTaskOutcome(runId, "skill", task.targetKey, "defer", { lastError: "" });
      if (reason) llmPauseReason = reason;
    };
    await mapLimit(finalTasks, 4, async (task) => {
      if (signal.aborted) return;
      try {
        const existing = isCached(task);
        if (existing) {
          stageSkill(runId, {
            id: existing.id, repo: existing.repo, path: existing.path, name: existing.name,
            summary: existing.summary, category: existing.category, tags: JSON.parse(existing.tags || "[]"),
            needs: JSON.parse(existing.needs || "[]"), install_cmd: existing.install_cmd, clients: JSON.parse(existing.clients || "[]"),
            deps: JSON.parse(existing.deps || "[]"), security: existing.security, runtime: existing.runtime,
            skill_md: existing.skill_md, stars: task.meta.stars || existing.stars, repo_desc: task.meta.description || existing.repo_desc,
            pushed_at: task.meta.pushedAt || existing.pushed_at, discovery: existing.discovery, duplicate_of: existing.duplicate_of,
            capabilities_json: existing.capabilities_json, md_quality: existing.md_quality,
            availability: "active", last_verified_at: new Date().toISOString(),
          });
          for (const [pid, note] of task.mentionsMap) stageLinkMention(runId, existing.id, pid, note);
          markDoneTask("skill", task.targetKey);
          stats.skillsReused++;
          return;
        }
        if (llmPauseReason || getLaneCircuitState("crawl").open) {
          deferSkillTask(task, llmPauseReason || "Model circuit open");
          return;
        }
        const branch = task.meta.defaultBranch || "main";
        const mdText = await doFetchSkillMd(task.repo, branch, task.path, { signal });
        throwIfCancelled();
        if (!mdText || mdText.length < 120) {
          stats.skillsSkipped++;
          markRetryTask("skill", task.targetKey, task.attempts, "SKILL.md fetch empty or too short");
          return;
        }
        const metaNorm = { fullName: task.meta.fullName || task.repo, stars: task.meta.stars || 0, language: task.meta.language || "", description: task.meta.description || "", pushedAt: task.meta.pushedAt, defaultBranch: branch };
        const profile = await doAnalyzeSkill(task.repo, task.path, mdText, metaNorm, { signal });
        throwIfCancelled();
        if (!profile) {
          stats.skillsSkipped++;
          markDoneTask("skill", task.targetKey);
          return;
        }
        if (!profile.capabilities_json) profile.capabilities_json = JSON.stringify(extractCapabilities(mdText, profile.deps, profile.security));
        stageSkill(runId, { ...profile, discovery: task.discovery, duplicate_of: null });
        for (const [pid, note] of task.mentionsMap) stageLinkMention(runId, profile.id, pid, note);
        markDoneTask("skill", task.targetKey);
        stats.skillsAnalyzed++;
      } catch (e) {
        if (isAbortError(e, signal) || signal.aborted) return;
        if (isModelPauseError(e) || getLaneCircuitState("crawl").open) {
          deferSkillTask(task, e.message || "Model circuit open");
          return;
        }
        markRetryTask("skill", task.targetKey, task.attempts, e.message);
        log(`Analyze failed ${task.repo}/${task.path}: ${e.message}`);
      } finally {
        analyzedDone++;
        if (analyzedDone % 5 === 0 || analyzedDone === finalTasks.length) {
          crawlState.stageLabel = `阅读 SKILL.md 并生成档案 (${analyzedDone}/${finalTasks.length})`;
        }
      }
    });
    throwIfCancelled();
    if (llmPauseReason) {
      stats.modelPaused = llmPauseReason;
      log(`模型调用暂停（${llmPauseReason}）：未分析的 Skill 任务保持原状态留待下轮，不计入失败次数`);
    }

    setStage("dedup", "候选对语义去重与原子发布");
    // Keep root-level SKILL.md rows linked to root-only mentions; sub-skills only keep
    // mentions that specifically reference their path or an explicit skill name.
    const allRootSkillStmt = db.prepare("SELECT id FROM skills WHERE repo = ? AND path = 'SKILL.md' AND duplicate_of IS NULL");
    for (const t of selectedRepoTasks) {
      const rootMentions = Object.keys(t.mentions || {}).length ? t.mentions : null;
      if (!rootMentions || signal.aborted) continue;
      const repoLow = t.repo.toLowerCase();
      for (const sk of allRootSkillStmt.all(t.repo.toLowerCase())) {
        for (const [pid, note] of Object.entries(rootMentions)) {
          const pr = getPostWithStaged(runId, pid);
          if (pr && shouldKeepPostMention({ postTextLower: `${pr.title || ""}\n${pr.content || ""}`.toLowerCase(), postProfile: analyzePostMentionProfile(pr, 0), repoLow, skillPath: sk.path })) {
            stageLinkMention(runId, sk.id, pid, note);
          }
        }
      }
    }
    const dd = (options.skipLlmDedup || focused) ? { proposedMerges: 0, llmPairsChecked: 0 } : await semanticDedup({ runId, signal, chat: chatForPosts, logger: localLog });
    stats.dedupProposed = dd.proposedMerges;
    stats.llmDedupPairsChecked = dd.llmPairsChecked;
    throwIfCancelled();

    const preserveMap = new Map(db.prepare("SELECT loser_id, winner_id FROM dedup_stage WHERE run_id = ?").all(runId).map((r) => [r.loser_id, r.winner_id]));
    const pub = publishRunStaging(runId, {
      mentionProvenanceFilter: true,
      reconcileMerges: (preserve) => reconcileSkillMerges({ preserve: new Map([...preserveMap, ...(preserve || new Map())]) }),
    });
    stats.duplicatesMerged = pub.netNewDuplicates || 0;
    stats.taskOutcomesApplied = pub.taskOutcomes;
    log(`Published run #${runId} atomically (${stats.skillsAnalyzed} new, ${stats.skillsReused} reused, ${pub.netNewDuplicates} merged, ${pub.taskOutcomes.done} tasks done)`);

    const backlogStats = getTaskBacklogStats();
    stats.backlog = backlogStats;
    stats.partialCoverage = backlogStats.totalBacklog > 0;
    stats.backlogRemaining = backlogStats.totalBacklog;
    stats.deferred = {
      unprocessedPostsRemaining: backlogStats.unprocessedPosts,
      pendingRepoTasks: backlogStats.pendingRepoTasks,
      pendingRepoRetryWait: backlogStats.pendingRepoRetryWait,
      pendingSkillTasks: backlogStats.pendingSkillTasks,
      pendingSkillRetryWait: backlogStats.pendingSkillRetryWait,
      parkedTasks: backlogStats.parkedTasks,
      deferredTotal: backlogStats.totalBacklog,
    };
    if (stats.partialCoverage) {
      log(`持久队列待续跑：未处理帖子 ${backlogStats.unprocessedPosts}，待扫仓库 ${backlogStats.pendingRepoTasks}（退避中 ${backlogStats.pendingRepoRetryWait}），待析技能 ${backlogStats.pendingSkillTasks}（退避中 ${backlogStats.pendingSkillRetryWait}），已停放 ${backlogStats.parkedTasks}`);
    }

    try { stats.pruned = pruneOldData(); } catch (e) { log(`Maintenance prune skipped: ${e.message}`); }
    if (!options.skipFeedbackBackfill && process.env.NODE_ENV !== "test" && process.env.FEEDBACK_AUTO_BACKFILL !== "0") {
      try {
        setStage("feedback", "补充历史帖子社区评价");
        const { runFeedbackBackfill } = await import("./pipeline/feedback.mjs");
        stats.feedbackBackfill = await runFeedbackBackfill({ limit: options.feedbackBackfillLimit || 12, signal, logger: localLog });
      } catch (e) {
        log(`Feedback backfill skipped: ${e.message}`);
      }
    }
    const finalStats = getStats();
    stats.totalSkills = finalStats.skills;
    stats.totalPosts = finalStats.posts;
    stats.byPlatform = finalStats.byPlatform;
    crawlState.stats = stats;
    crawlState.stage = "done";
    crawlState.stageLabel = stats.partialCoverage ? "完成（持久队列将在后续轮次续跑）" : "完成";
    finishRun(runId, "ok", stats, crawlState.logs.map((l) => l.text));
    db.prepare("UPDATE runs SET staging_published = 1 WHERE id = ?").run(runId);
    logEvent("crawl.run.finished", { runId, status: "ok", durationMs: Date.now() - tStart, partialCoverage: stats.partialCoverage, skillsAnalyzed: stats.skillsAnalyzed });
  } catch (e) {
    stats.cancelled = e.code === "ABORTED" || signal.aborted;
    try { clearRunStaging(runId); } catch {}
    crawlState.stage = stats.cancelled ? "idle" : "error";
    crawlState.stageLabel = stats.cancelled ? "已中止（本轮副作用未发布）" : "出错";
    crawlState.error = stats.cancelled ? null : e.message;
    log(`Pipeline ${stats.cancelled ? "cancelled" : "error"}: ${e.message}`);
    const finalStats = getStats();
    stats.totalSkills = finalStats.skills;
    stats.totalPosts = finalStats.posts;
    crawlState.stats = stats;
    finishRun(runId, stats.cancelled ? "cancelled" : "error", stats, crawlState.logs.map((l) => l.text));
    logEvent("crawl.run.finished", { runId, status: stats.cancelled ? "cancelled" : "error", durationMs: Date.now() - tStart, error: e.message });
  } finally {
    crawlState.running = false;
    crawlState.finishedAt = new Date().toISOString();
    abortController = null;
    currentRunId = null;
  }
  return stats;
}

export function cancelPipeline() {
  if (abortController) abortController.abort();
}

export async function runSourceBatch(options = {}) {
  const keys = Array.isArray(options.keys) ? [...new Set(options.keys.map(String))] : [];
  if (!keys.length) throw new Error("keys 不能为空");
  reconcileRuns();
  ensureBuiltinSourcesRegistered();
  const ext = getActiveExternalRun();
  if (crawlState.running || ext) throw new Error("已有抓取或提炼批次正在运行，请稍后再试");
  const allDefs = listSourceDefs({ enabledOnly: false });
  const byKey = new Map(allDefs.map((s) => [s.key, s]));
  const defs = keys.map((k) => byKey.get(k)).filter(Boolean);
  if (!defs.length) throw new Error(`未找到信源：${keys.join(", ")}`);

  crawlState.running = true;
  crawlState.stage = "crawling";
  crawlState.stageLabel = `正在抓取信源：${defs.map((d) => d.label).join("、")}`;
  crawlState.startedAt = new Date().toISOString();
  crawlState.finishedAt = null;
  crawlState.logs = [];
  crawlState.sources = [];
  crawlState.stats = null;
  crawlState.error = null;
  abortController = new AbortController();
  const signal = abortController.signal;
  const runId = createRun();
  currentRunId = runId;
  const localLog = (msg) => log(msg);
  const started = Date.now();

  try {
    await Promise.all(defs.map(async (src) => {
      const record = { key: src.key, label: src.label, status: "running", count: 0, ms: 0, error: null };
      crawlState.sources.push(record);
      const res = await runSourceWithTimeout(src, {
        parentSignal: signal,
        logger: localLog,
        maxRetries: options.maxRetries ?? 0,
        respectBackoff: options.respectBackoff !== false,
        runId,
      });
      Object.assign(record, res);
      if (res.status === "ok") log(`${src.label} fetched ${res.count} posts (${res.newCount ?? "?"} new) in ${(res.ms / 1000).toFixed(1)}s`);
      else if (res.status === "backoff") log(`${src.label} 处于失败退避期，本轮跳过`);
      else if (res.status === "error") log(`${src.label} failed: ${res.error}`);
    }));
    if (signal.aborted) throw cancelledError();
    crawlState.stageLabel = "发布采集结果与信源健康度";
    publishRunStaging(runId, { mentionProvenanceFilter: false, reconcileMerges: null });
    const unprocessed = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE processed = 0").get().c;
    const stats = {
      mode: "source_batch",
      sources: Object.fromEntries(defs.map((d) => [d.key, crawlState.sources.find((s) => s.key === d.key)?.count || 0])),
      postsFetched: crawlState.sources.reduce((acc, s) => acc + (s.count || 0), 0),
      newPosts: crawlState.sources.reduce((acc, s) => acc + (s.newCount || 0), 0),
      unprocessedPosts: unprocessed,
      skillsAnalyzed: 0,
      partialCoverage: unprocessed > 0,
    };
    crawlState.stats = stats;
    crawlState.stage = "done";
    crawlState.stageLabel = `信源采集完成（新增 ${stats.newPosts} 篇，待模型提炼 ${unprocessed} 篇）`;
    finishRun(runId, "ok", stats, crawlState.logs.map((l) => l.text));
    db.prepare("UPDATE runs SET staging_published = 1 WHERE id = ?").run(runId);
    logEvent("crawl.source_batch.finished", { runId, durationMs: Date.now() - started, newPosts: stats.newPosts });
    if (options.runAnalysisAfter !== false && !signal.aborted && options.runAnalysisAfter === true) {
      // Only explicit admin runs chain straight into incremental extraction; background
      // adaptive sweeps stay lightweight and defer extraction to cron / manual trigger.
      const pendingCount = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE processed = 0").get().c;
      if (pendingCount > 0) {
      const batchKeys = new Set(defs.map((d) => d.key));
        logEvent("source_batch_followup_analysis", { keys: defs.map((d) => d.key), pendingCount });
        return await runPipeline({
          skipCrawl: true,
          skipExternalCheck: true,
          focused: true,
          respectBackoff: false,
          maxUnprocessed: 200,
          maxKimiPosts: 160,
          maxRepos: 80,
          maxSkills: 140,
          onlyPostSourceKeys: [...batchKeys],
        });
      }
      return stats;
    }
    return stats;
  } catch (e) {
    try { clearRunStaging(runId); } catch {}
    const cancelled = e.code === "ABORTED" || signal.aborted;
    crawlState.stage = cancelled ? "idle" : "error";
    crawlState.stageLabel = cancelled ? "已中止" : "信源采集出错";
    crawlState.error = cancelled ? null : e.message;
    finishRun(runId, cancelled ? "cancelled" : "error", { mode: "source_batch", error: e.message }, crawlState.logs.map((l) => l.text));
    throw e;
  } finally {
    crawlState.running = false;
    crawlState.finishedAt = new Date().toISOString();
    abortController = null;
    currentRunId = null;
  }
}
