import "./schema.mjs";
import { db } from "./connection.mjs";
const RETRY_BASE_MS = 15 * 60 * 1000;
const RETRY_MAX_MS = 6 * 3600 * 1000;

export function taskKeyOf(kind, repo, path = "") {
  const r = String(repo || "").toLowerCase();
  return kind === "skill" ? `${r}::${path}` : r;
}

const parseJson = (s, fallback) => {
  try { const v = JSON.parse(s || ""); return v ?? fallback; } catch { return fallback; }
};

function rowToTask(r) {
  if (!r) return null;
  return {
    kind: r.kind,
    targetKey: r.target_key,
    repo: r.repo,
    path: r.path,
    stage: r.stage,
    status: r.status,
    priority: r.priority,
    maxPaths: r.max_paths,
    hints: parseJson(r.hints_json, []),
    discovery: r.discovery,
    meta: parseJson(r.meta_json, {}),
    mentions: parseJson(r.mentions_json, {}),
    attempts: r.attempts,
    nextRetryAt: r.next_retry_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastRunId: r.last_run_id,
  };
}

function insertTaskPostLinks(kind, targetKey, postIds) {
  if (!postIds?.length) return;
  const ins = db.prepare("INSERT OR IGNORE INTO pipeline_task_posts (kind, target_key, post_id) VALUES (?, ?, ?)");
  for (const pid of new Set(postIds.filter(Boolean))) ins.run(kind, targetKey, String(pid));
}

// Enqueue or merge a repo/skill task without losing previously accumulated hints or mentions.
export function enqueuePipelineTask(task, { runId = null, replaceDone = true } = {}) {
  const kind = task.kind === "skill" ? "skill" : "repo";
  const repo = String(task.repo || "").toLowerCase();
  const path = kind === "skill" ? String(task.path || "") : "";
  const targetKey = task.targetKey || taskKeyOf(kind, repo, path);
  const nowIso = new Date().toISOString();
  const existing = db.prepare("SELECT * FROM pipeline_tasks WHERE kind = ? AND target_key = ?").get(kind, targetKey);
  const prev = existing ? rowToTask(existing) : null;

  const hints = [...new Set([...(prev?.hints || []), ...(task.hints || [])].filter(Boolean))];
  const mentions = { ...(prev?.mentions || {}), ...(task.mentions || {}) };
  const priority = Math.max(prev?.priority || 0, Number(task.priority || 0));
  const maxPaths = Math.max(prev?.maxPaths || 0, Number(task.maxPaths || 8));
  const prevSub = prev?.meta?.subMentions || {};
  const inSub = task.subMentions || task.meta?.subMentions || {};
  const mergedSub = { ...prevSub };
  for (const [hp, mmap] of Object.entries(inSub)) {
    if (!hp || !mmap || typeof mmap !== "object") continue;
    mergedSub[hp] = { ...(prevSub[hp] || {}), ...mmap };
  }
  const meta = { ...(prev?.meta || {}), ...(task.meta || {}), ...(Object.keys(mergedSub).length ? { subMentions: mergedSub } : {}) };
  const discovery = task.discovery || prev?.discovery || "social";
  const stage = task.stage || prev?.stage || (kind === "repo" ? "scan_repo" : "analyze_skill");

  // A task that previously completed may still have brand-new post mentions or explicit requeue.
  const subPostIds = Object.values(mergedSub).flatMap((m) => Object.keys(m || {}));
  const candidatePostIds = new Set([...(task.postIds || []), ...Object.keys(task.mentions || {}), ...subPostIds]);
  const prevKnownPids = new Set([
    ...Object.keys(prev?.mentions || {}),
    ...Object.values(prevSub).flatMap((m) => Object.keys(m || {})),
  ]);
  const hasNewPosts = [...candidatePostIds].some((pid) => !prevKnownPids.has(pid));
  const prevHintKeys = new Set([...(prev?.hints || []), ...Object.keys(prevSub)].map((h) => String(h).toLowerCase()));
  const hasNewHints = [...hints, ...Object.keys(mergedSub)].some((h) => !prevHintKeys.has(String(h).toLowerCase()));
  let status = prev?.status || "pending";
  if (status === "parked") {
    if (task.force || hasNewPosts) status = "pending";
  } else if (status === "done" || status === "failed") {
    if (status === "failed" && replaceDone && task.requeueFailed) status = "pending";
    else if (task.force || hasNewPosts || (kind === "repo" && hasNewHints)) {
      status = "pending";
    }
  }
  const attempts = status === "pending" && prev?.status === "done" ? 0 : (prev?.attempts || 0);
  const nextRetryAt = status !== "pending"
    ? (prev?.nextRetryAt || 0)
    : (task.force || !prev || prev.status === "done" ? Number(task.nextRetryAt || 0) || 0 : (prev.nextRetryAt || Number(task.nextRetryAt || 0) || 0));

  db.prepare(`
    INSERT INTO pipeline_tasks (kind, target_key, repo, path, stage, status, priority, max_paths, hints_json, discovery, meta_json, mentions_json, attempts, next_retry_at, last_error, created_at, updated_at, last_run_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, target_key) DO UPDATE SET
      repo = excluded.repo, path = excluded.path, stage = excluded.stage, status = excluded.status,
      priority = excluded.priority, max_paths = excluded.max_paths, hints_json = excluded.hints_json,
      discovery = excluded.discovery, meta_json = excluded.meta_json, mentions_json = excluded.mentions_json,
      attempts = excluded.attempts, next_retry_at = excluded.next_retry_at, last_error = excluded.last_error,
      updated_at = excluded.updated_at, last_run_id = excluded.last_run_id
  `).run(
    kind, targetKey, repo, path, stage, status, priority, maxPaths,
    JSON.stringify(hints), discovery, JSON.stringify(meta), JSON.stringify(mentions),
    attempts, nextRetryAt, prev?.lastError || "", prev?.createdAt || nowIso, nowIso, runId ?? prev?.lastRunId ?? null,
  );
  insertTaskPostLinks(kind, targetKey, [...new Set([...(task.postIds || []), ...Object.keys(task.mentions || {}), ...subPostIds])]);
  return targetKey;
}

export function getPipelineTasks({ kind = "", status = "", dueOnly = false, limit = 500, now = Date.now() } = {}) {
  const conds = ["1=1"];
  const args = [];
  if (kind) { conds.push("kind = ?"); args.push(kind); }
  if (Array.isArray(status) && status.length) {
    conds.push(`status IN (${status.map(() => "?").join(",")})`);
    args.push(...status);
  } else if (status) { conds.push("status = ?"); args.push(status); }
  if (dueOnly) { conds.push("next_retry_at <= ?"); args.push(now); }
  return db.prepare(`
    SELECT * FROM pipeline_tasks WHERE ${conds.join(" AND ")}
    ORDER BY priority DESC, next_retry_at ASC, updated_at ASC
    LIMIT ?
  `).all(...args, limit).map(rowToTask);
}

export function getPipelineTaskPostIds(kind, targetKey) {
  return db.prepare("SELECT post_id FROM pipeline_task_posts WHERE kind = ? AND target_key = ?").all(kind, targetKey).map((r) => r.post_id);
}

export function getPostIdsForTasks(kind, tasks) {
  const out = new Set();
  const stmt = db.prepare("SELECT post_id FROM pipeline_task_posts WHERE kind = ? AND target_key = ?");
  for (const t of tasks) {
    const key = t.targetKey || t.target_key || taskKeyOf(kind, t.repo, t.path);
    for (const r of stmt.all(kind, key)) out.add(r.post_id);
  }
  return [...out];
}

export function taskRetryDelayMs(attempts) {
  const a = Math.max(1, Number(attempts) || 1);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.min(5, a - 1)));
}

// Staged outcomes are applied to pipeline_tasks only when the run publishes.
export function stageTaskOutcome(runId, kind, targetKey, outcome, { nextRetryAt = 0, lastError = "" } = {}) {
  db.prepare(`
    INSERT INTO pipeline_task_outcomes (run_id, kind, target_key, outcome, next_retry_at, last_error, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, kind, target_key) DO UPDATE SET
      outcome = excluded.outcome, next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, finished_at = excluded.finished_at
  `).run(runId, kind, targetKey, outcome, nextRetryAt, String(lastError || "").slice(0, 300), Date.now());
}

export function applyTaskOutcomes(runId) {
  const rows = db.prepare("SELECT * FROM pipeline_task_outcomes WHERE run_id = ?").all(runId);
  let done = 0, retry = 0, parked = 0;
  const nowIso = new Date().toISOString();
  for (const o of rows) {
    const cur = db.prepare("SELECT status, attempts FROM pipeline_tasks WHERE kind = ? AND target_key = ?").get(o.kind, o.target_key);
    if (!cur) continue;
    if (o.outcome === "done") {
      db.prepare("UPDATE pipeline_tasks SET status = 'done', next_retry_at = 0, last_error = '', updated_at = ?, last_run_id = ? WHERE kind = ? AND target_key = ?")
        .run(nowIso, runId, o.kind, o.target_key);
      // Remove provenance links for posts that have already been processed so
      // completed tasks never pin old processed posts against retention cleanup.
      db.prepare(`
        DELETE FROM pipeline_task_posts WHERE kind = ? AND target_key = ? AND post_id IN (SELECT id FROM posts WHERE processed = 1)
      `).run(o.kind, o.target_key);
      done++;
    } else if (o.outcome === "defer") {
      // LLM budget/circuit pause: do not increment attempts, do not set backoff,
      // do not penalise status; also clear accidental staged failure errors.
      db.prepare(`
        UPDATE pipeline_tasks SET status = CASE WHEN status = 'failed' THEN 'pending' ELSE status END,
          last_error = CASE WHEN last_error IN ('Model circuit open', 'Daily LLM budget exceeded') THEN '' ELSE last_error END,
          next_retry_at = CASE WHEN status = 'failed' THEN 0 ELSE next_retry_at END,
          updated_at = ?, last_run_id = ?
        WHERE kind = ? AND target_key = ?
      `).run(nowIso, runId, o.kind, o.target_key);
      retry++;
    } else {
      const nextAttempts = (cur.attempts || 0) + 1;
      const nextStatus = o.outcome === "parked" || nextAttempts >= 6 ? "parked" : "failed";
      db.prepare("UPDATE pipeline_tasks SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ?, last_run_id = ? WHERE kind = ? AND target_key = ?")
        .run(nextStatus, nextAttempts, o.next_retry_at || (Date.now() + taskRetryDelayMs(nextAttempts)), o.last_error, nowIso, runId, o.kind, o.target_key);
      if (nextStatus === "parked") parked++; else retry++;
    }
  }
  db.prepare("DELETE FROM pipeline_task_outcomes WHERE run_id = ?").run(runId);
  return { done, retry, parked };
}

export function requeueParkedTasks(maxCount = 40, { now = Date.now() } = {}) {
  const rows = db.prepare(`
    SELECT kind, target_key, attempts FROM pipeline_tasks
    WHERE status = 'parked' OR (status = 'failed' AND next_retry_at <= ?)
    ORDER BY updated_at ASC LIMIT ?
  `).all(now, maxCount);
  const upd = db.prepare("UPDATE pipeline_tasks SET status = 'pending', next_retry_at = 0 WHERE kind = ? AND target_key = ?");
  for (const r of rows) upd.run(r.kind, r.target_key);
  return rows.length;
}

export function reconcilePipelineTasks() {
  // Tasks are only marked done inside publishRunStaging; interrupted runs never touched
  // pipeline_tasks rows, so we only discard orphan staged outcomes from dead runs.
  db.prepare("DELETE FROM pipeline_task_outcomes WHERE run_id IN (SELECT id FROM runs WHERE status IN ('error', 'cancelled', 'interrupted'))").run();
}

export function getTaskBacklogStats(now = Date.now()) {
  const unprocessedPosts = db.prepare("SELECT COUNT(*) AS c FROM posts WHERE processed = 0").get().c;
  const byKind = (kind) => {
    const due = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks WHERE kind = ? AND status IN ('pending', 'failed') AND next_retry_at <= ?").get(kind, now).c;
    const retryWait = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks WHERE kind = ? AND status IN ('pending', 'failed') AND next_retry_at > ?").get(kind, now).c;
    return { due, retryWait };
  };
  const repo = byKind("repo");
  const skill = byKind("skill");
  const parkedTasks = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks WHERE status = 'parked'").get().c;
  const pendingRepoTasks = repo.due + repo.retryWait;
  const pendingSkillTasks = skill.due + skill.retryWait;
  return {
    unprocessedPosts,
    pendingRepoTasks,
    pendingRepoDue: repo.due,
    pendingRepoRetryWait: repo.retryWait,
    pendingSkillTasks,
    pendingSkillDue: skill.due,
    pendingSkillRetryWait: skill.retryWait,
    parkedTasks,
    totalBacklog: unprocessedPosts + pendingRepoTasks + pendingSkillTasks,
  };
}

export function getLlmBudgetSnapshot(searchLimit, crawlLimit) {
  const day = new Date().toISOString().slice(0, 10);
  const read = (lane) => db.prepare("SELECT COALESCE(calls, 0) AS c FROM llm_usage WHERE day = ?").get(`${day}:${lane}`)?.c || 0;
  const globalRow = db.prepare("SELECT COALESCE(calls, 0) AS c, COALESCE(tokens, 0) AS t FROM llm_usage WHERE day = ?").get(`${day}:global`) || { c: 0, t: 0 };
  return {
    unit: "http_attempts_and_tokens",
    searchLimit,
    crawlLimit: crawlLimit ?? Number(process.env.CRAWL_LLM_DAILY_BUDGET || 6000),
    searchUsed: read("search"),
    crawlUsed: read("crawl"),
    globalLimit: Number(process.env.LLM_GLOBAL_DAILY_HTTP_BUDGET || 1500),
    globalUsed: globalRow.c,
    tokenLimit: Number(process.env.LLM_GLOBAL_DAILY_TOKEN_BUDGET || 8000000),
    tokensUsed: globalRow.t,
    searchTokensUsed: db.prepare("SELECT COALESCE(tokens, 0) AS t FROM llm_usage WHERE day = ?").get(`${day}:search`)?.t || 0,
  };
}
