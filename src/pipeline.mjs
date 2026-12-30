import { chatJson, mapLimit } from "./kimi.mjs";
import { fetchRepoBundle, fetchSkillMd, extractGithubUrls } from "./github.mjs";
import db, {
  getSkillByRepoPath, createRun, finishRun, appendRunLog, reconcileRuns, getStats,
  stageSkill, stageLinkMention, publishRunStaging, clearRunStaging, getActiveExternalRun,
  stageAvailability, stagePipelineTask, getStagedTasks, getUnprocessedPostsWithStaged,
  pruneOldData, getTaskBacklogStats, getPipelineTasks, getPipelineTaskPostIds,
  stageTaskOutcome, taskKeyOf, taskRetryDelayMs,
} from "./db.mjs";
import { getStagedOrCanonicalRepoCache, stageRepoCache } from "./db/staging.mjs";
import { reconcileSkillMerges } from "./dedup.mjs";
import { extractCapabilities } from "./capabilities.mjs";
import { logEvent } from "./logger.mjs";
import { isAbortError } from "./crawlers/common.mjs";
import { crawlX } from "./crawlers/x.mjs";
import { crawlReddit } from "./crawlers/reddit.mjs";
import { crawlGithubIssues } from "./crawlers/githubIssues.mjs";
import { crawlGithubRepos } from "./crawlers/githubRepos.mjs";
import { crawlHN } from "./crawlers/hn.mjs";
import { crawlDevto } from "./crawlers/devto.mjs";
import { crawlV2ex } from "./crawlers/v2ex.mjs";
import { crawlJuejin } from "./crawlers/juejin.mjs";
import {
  skillIdOf, parseFrontmatter, pickRepresentativePaths, analyzeSkillWithKimi,
  normalizeSubHint, leafNameOfPath,
} from "./pipeline/analyze.mjs";
import { sortPostsForExtraction, extractRecommendationsFromPosts } from "./pipeline/extract-posts.mjs";
import { CORE_SKILL_REPOS, PLATFORM_PRIORITY, collectCodeSearchSeeds, runSourceWithTimeout } from "./pipeline/sources.mjs";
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
    try { appendRunLog(currentRunId, crawlState.logs); } catch {}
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

function defaultSources() {
  return [
    { key: "x", label: "X (Twitter)", fn: (sig, l) => crawlX(sig, l), timeoutMs: 360000 },
    { key: "reddit", label: "Reddit", fn: (sig, l) => crawlReddit(sig, l), timeoutMs: 360000 },
    { key: "github", label: "GitHub Issues & Topics", fn: async (sig, l) => [...await crawlGithubIssues(sig, l), ...await crawlGithubRepos(sig, l)], timeoutMs: 60000 },
    { key: "hackernews", label: "Hacker News", fn: (sig, l) => crawlHN(sig, l), timeoutMs: 45000 },
    { key: "devto", label: "dev.to", fn: (sig, l) => crawlDevto(sig, l), timeoutMs: 60000 },
    { key: "v2ex", label: "V2EX", fn: (sig, l) => crawlV2ex(sig, l), timeoutMs: 90000 },
    { key: "juejin", label: "掘金", fn: (sig, l) => crawlJuejin(sig, l), timeoutMs: 120000 },
  ];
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
  subMentions: t.subMentions || {},
  rootMentions: t.rootMentions || {},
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
  next.meta = { ...(next.meta || {}), ...(t.meta || {}) };
  if (t.discovery === "core" || extra.discovery === "core") next.discovery = "core";
  if (t.subMentions || extra.subMentions) {
    next.subMentions = next.subMentions || {};
    for (const src of [t.subMentions || {}, extra.subMentions || {}]) {
      for (const [hp, m] of Object.entries(src)) next.subMentions[hp] = { ...(next.subMentions[hp] || {}), ...m };
    }
  }
  if (t.rootMentions || extra.rootMentions) next.rootMentions = { ...(next.rootMentions || {}), ...(t.rootMentions || {}), ...(extra.rootMentions || {}) };
  map.set(targetKey, next);
  return next;
}

function isCachedValidSkill(task, options) {
  if (options.reanalyze) return null;
  const ex = getSkillByRepoPath(task.repo, task.path);
  return !!(ex && ex.summary && ex.summary.length >= 8 && !/^[>|]+$/.test(ex.summary) && ex.skill_md) ? ex : null;
}

function pickRepoPaths(t, bundle, coreMaxPaths) {
  const repoLow = (bundle.meta.fullName || t.repo).toLowerCase();
  const maxAllowed = t.maxPaths || 8;
  if (coreMaxPaths.has(repoLow)) {
    const all = [...bundle.skillPaths].sort((a, b) => (a.split("/").length - b.split("/").length) || a.localeCompare(b));
    return all.slice(0, Math.max(coreMaxPaths.get(repoLow), maxAllowed));
  }
  const hints = (t.hints || []).filter(Boolean);
  const hintPaths = bundle.skillPaths.filter((p) => hints.some((h) => p.toLowerCase().includes(h.toLowerCase().replace(/\/skill\.md$/, ""))));
  const otherPaths = bundle.skillPaths.filter((p) => !hintPaths.includes(p));
  const hintQuota = Math.min(hintPaths.length, Math.max(1, Math.floor(maxAllowed / 2)));
  return [...new Set([
    ...hintPaths.slice(0, hintQuota),
    ...pickRepresentativePaths(otherPaths, Math.max(0, maxAllowed - hintQuota)),
  ])].slice(0, maxAllowed);
}

export async function runPipeline(options = {}) {
  reconcileRuns();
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
      await Promise.all((options.sources || defaultSources()).map(async (src) => {
        const record = { key: src.key, label: src.label, status: "running", count: 0, ms: 0, error: null };
        crawlState.sources.push(record);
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
        else if (res.status === "ok") log(`${src.label} fetched ${res.count} posts in ${(res.ms / 1000).toFixed(1)}s`);
        else log(`${src.label} failed: ${res.error}`);
      }));
    }
    throwIfCancelled();

    const maxUnprocessed = options.maxUnprocessed || 900;
    const unprocessed = getUnprocessedPostsWithStaged(runId, maxUnprocessed);
    const maxKimiPosts = options.maxKimiPosts || 650;
    setStage("extracting", `模型提炼帖子链接 (${unprocessed.length} 篇)`);
    const extracted = await extractRecommendationsFromPosts(unprocessed, maxKimiPosts, {
      signal, chat: chatForPosts, fetchBundle: doFetchRepoBundle, logger: localLog,
      deferMarking: true, runId, cache: repoCacheAdapter,
    });
    throwIfCancelled();

    const coreRepos = options.coreRepos || CORE_SKILL_REPOS;
    const coreMaxPaths = new Map(coreRepos.map((c) => [c.repo.toLowerCase(), c.maxPaths]));
    const discoveredRepos = new Map();
    const subMentionsByRepo = new Map();
    const rootMentionsByRepo = new Map();
    for (const item of extracted) {
      for (const rec of item.items || []) {
        const repoLow = rec.repo.toLowerCase();
        const hint = normalizeSubHint(rec.subPathHint);
        mergeRepoTaskInto(discoveredRepos, { repo: rec.repo, hints: hint ? [hint] : [], maxPaths: coreMaxPaths.get(repoLow) || 8, priority: 40 }, {
          mentions: { [item.postId]: rec.note || "" },
          discovery: "social",
        });
        if (hint) {
          if (!subMentionsByRepo.has(repoLow)) subMentionsByRepo.set(repoLow, {});
          const sub = subMentionsByRepo.get(repoLow);
          sub[hint] = { ...(sub[hint] || {}), [item.postId]: rec.note || "" };
        } else {
          rootMentionsByRepo.set(repoLow, { ...(rootMentionsByRepo.get(repoLow) || {}), [item.postId]: rec.note || "" });
        }
      }
    }
    for (const c of coreRepos) {
      mergeRepoTaskInto(discoveredRepos, { repo: c.repo, priority: 100, maxPaths: c.maxPaths, discovery: "core" }, { discovery: "core" });
    }
    setStage("code_search", "GitHub 代码检索补充 SKILL.md 本体");
    const seeds = options.skipCodeSearch ? [] : await collectCodeSearchSeeds(signal, localLog);
    throwIfCancelled();
    for (const s of seeds) {
      mergeRepoTaskInto(discoveredRepos, {
        repo: s.repo, hints: (s.paths || []).slice(0, 2).map((p) => p.replace(/\/SKILL\.md$/i, "")),
        meta: { stars: s.stars || 0 }, priority: 10 + Math.min(20, Math.floor((s.stars || 0) / 500)),
      }, { discovery: "github" });
    }

    for (const t of discoveredRepos.values()) {
      if (!signal.aborted) stagePipelineTask(runId, { ...t, subMentions: subMentionsByRepo.get(t.repo) || t.subMentions || {}, rootMentions: rootMentionsByRepo.get(t.repo) || t.rootMentions || {} });
    }

    const maxRepos = options.maxRepos || 320;
    const mergedRepos = new Map(discoveredRepos);
    const persistedRepoTasks = getPipelineTasks({ kind: "repo", status: ["pending", "failed"], dueOnly: true, limit: Math.max(maxRepos * 3, 300) });
    for (const t of persistedRepoTasks) {
      const full = rowToRepoTask(t);
      full.subMentions = (discoveredRepos.get(t.targetKey)?.subMentions) || {};
      full.rootMentions = (discoveredRepos.get(t.targetKey)?.rootMentions) || {};
      mergeRepoTaskInto(mergedRepos, { ...full, hints: t.hints, mentions: t.mentions, maxPaths: t.maxPaths }, { priority: t.priority });
    }
    for (const t of getStagedTasks(runId, "repo")) {
      mergeRepoTaskInto(mergedRepos, t);
    }
    const staleCutoff = Date.now() - 24 * 3600 * 1000;
    for (const t of getPipelineTasks({ kind: "repo", status: "done", limit: 40 })) {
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
        const paths = pickRepoPaths(t, bundle, coreMaxPaths);
        const rootMentions = t.rootMentions && Object.keys(t.rootMentions).length ? t.rootMentions : t.mentions;
        const subMentions = { ...(t.subMentions || {}), ...(subMentionsByRepo.get(t.repo) || {}) };
        for (const p of paths) {
          const mentionsMap = new Map(Object.entries(rootMentions || {}));
          for (const [hintPath, mMap] of Object.entries(subMentions || {})) {
            const leaf = leafNameOfPath(hintPath).toLowerCase();
            const pl = p.toLowerCase();
            if (pl.includes(hintPath.toLowerCase().replace(/\/skill\.md$/, "/")) || pl.endsWith("/" + leaf + "/skill.md") || pl.includes("/" + leaf + "/")) {
              for (const [pid, note] of Object.entries(mMap || {})) mentionsMap.set(pid, note);
            }
          }
          const repoFull = (bundle.meta.fullName || t.repo).toLowerCase();
          const discovery = t.discovery === "social" || mentionsMap.size > 0 ? "social" : "github";
          const skillTask = {
            kind: "skill",
            targetKey: taskKeyOf("skill", repoFull, p),
            repo: repoFull,
            path: p,
            stage: "analyze_skill",
            meta: bundle.meta,
            mentions: Object.fromEntries(mentionsMap),
            postIds: [...mentionsMap.keys()],
            priority: discovery === "social" ? 50 : 20,
            discovery,
          };
          if (!signal.aborted) stagePipelineTask(runId, skillTask);
          resolvedTasks.push({ ...skillTask, mentionsMap });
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
      }
    };
    for (const t of getPipelineTasks({ kind: "skill", status: ["pending", "failed"], dueOnly: true, limit: Math.max((options.maxSkills || 480) * 3, 500) })) {
      addSkillTask({ ...t, key: t.targetKey, meta: t.meta || {} });
    }
    for (const t of resolvedTasks) addSkillTask(t);
    for (const t of getStagedTasks(runId, "skill")) {
      if (!taskMap.has(taskKeyOf("skill", t.repo, t.path))) addSkillTask(t);
    }

    const isCached = (task) => isCachedValidSkill(task, options);
    for (const task of taskMap.values()) {
      if (signal.aborted) break;
      if (task.discovery !== "social") continue;
      const cached = isCached(task);
      if (cached) {
        for (const [pid, note] of task.mentionsMap) stageLinkMention(runId, cached.id, pid, note);
        markDoneTask("skill", task.targetKey);
      }
    }
    const freshTasks = [...taskMap.values()].filter((t) => !isCached(t));
    const socialTasks = freshTasks.filter((t) => t.discovery === "social");
    const githubTasks = freshTasks.filter((t) => t.discovery !== "social");
    const byRepoSocial = new Map();
    for (const t of socialTasks) {
      if (!byRepoSocial.has(t.repo)) byRepoSocial.set(t.repo, []);
      byRepoSocial.get(t.repo).push(t);
    }
    const repoGroups = [...byRepoSocial.values()].sort((a, b) => b[0].mentionsMap.size - a[0].mentionsMap.size || (b[0].meta.stars || 0) - (a[0].meta.stars || 0));
    const maxSkills = options.maxSkills || 480;
    const interleavedSocial = [];
    for (let round = 0; round < 24 && interleavedSocial.length < maxSkills; round++) {
      for (const g of repoGroups) {
        if (g[round]) interleavedSocial.push(g[round]);
        if (interleavedSocial.length >= maxSkills) break;
      }
    }
    githubTasks.sort((a, b) => (b.meta.stars || 0) - (a.meta.stars || 0));
    const finalTasks = [...interleavedSocial, ...githubTasks].slice(0, maxSkills);

    setStage("analyzing", `阅读 SKILL.md 并生成档案 (0/${finalTasks.length})`);
    let analyzedDone = 0;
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
        const branch = task.meta.defaultBranch || "main";
        const mdText = await doFetchSkillMd(task.repo, branch, task.path, { signal });
        throwIfCancelled();
        if (!mdText || mdText.length < 120) {
          stats.skillsSkipped++;
          markRetryTask("skill", task.targetKey, task.attempts, "SKILL.md fetch empty or too short");
          return;
        }
        const metaNorm = { fullName: task.meta.fullName || task.repo, stars: task.meta.stars || 0, language: task.meta.language || "", description: task.meta.description || "", pushedAt: task.meta.pushedAt };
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

    setStage("dedup", "候选对语义去重与原子发布");
    const allRepoSkillsStmt = db.prepare("SELECT id FROM skills WHERE repo = ? AND duplicate_of IS NULL");
    for (const t of selectedRepoTasks) {
      const rootMentions = Object.keys(t.rootMentions || {}).length ? t.rootMentions : null;
      if (!rootMentions || signal.aborted) continue;
      for (const sk of allRepoSkillsStmt.all(t.repo.toLowerCase())) {
        for (const [pid, note] of Object.entries(rootMentions)) stageLinkMention(runId, sk.id, pid, note);
      }
    }
    const dd = options.skipLlmDedup ? { proposedMerges: 0, llmPairsChecked: 0 } : await semanticDedup({ runId, signal, chat: chatForPosts, logger: localLog });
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
