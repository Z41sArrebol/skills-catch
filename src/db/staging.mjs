import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import {
  upsertSkillRow, upsertPostToTable, safeParseArr, linkMention, bumpIndexEpoch, bumpDataEpoch, invalidateSkillCaches,
} from "./skills.mjs";
import { linkRepoMention, reconcileAllMentionEvidence } from "../repo-mentions.mjs";
import { applyTaskOutcomes, enqueuePipelineTask } from "./tasks.mjs";
import { publishFeedbackStage, stagePostReplies } from "./feedback.mjs";

export function stageSkill(runId, s) {
  upsertSkillRow("skills_stage", { ...s, run_id: runId });
}

export function stageLinkMention(runId, skillId, postId, note = "") {
  db.prepare(`
    INSERT INTO mentions_stage (run_id, skill_id, post_id, note) VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id, skill_id, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE mentions_stage.note END
  `).run(runId, skillId, postId, String(note || "").slice(0, 500));
}

export function stageLinkRepoMention(runId, repo, postId, note = "") {
  db.prepare(`
    INSERT INTO repo_mentions_stage (run_id, repo, post_id, note) VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id, repo, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE repo_mentions_stage.note END
  `).run(runId, String(repo || "").toLowerCase(), postId, String(note || "").slice(0, 500));
}

export function stageMerge(runId, loserId, winnerId) {
  if (!loserId || !winnerId || loserId === winnerId) return;
  db.prepare(`
    INSERT INTO dedup_stage (run_id, loser_id, winner_id) VALUES (?, ?, ?)
    ON CONFLICT(run_id, loser_id) DO UPDATE SET winner_id = excluded.winner_id
  `).run(runId, loserId, winnerId);
}

export function stagePost(runId, p) {
  upsertPostToTable("posts_stage", runId, p);
  if (Array.isArray(p.replies) && p.replies.length) stagePostReplies(runId, p.id, p.replies);
}

export function stageProcessedPost(runId, postId) {
  db.prepare("INSERT OR IGNORE INTO processed_posts_stage (run_id, post_id) VALUES (?, ?)").run(runId, postId);
}

export function stageRepoCache(runId, repo, meta, skillPaths, readmeLinks) {
  db.prepare(`
    INSERT INTO repo_cache_stage (run_id, repo, meta, skill_paths, readme_links, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, repo) DO UPDATE SET
      meta = excluded.meta, skill_paths = excluded.skill_paths, readme_links = excluded.readme_links, fetched_at = excluded.fetched_at
  `).run(runId, String(repo).toLowerCase(), JSON.stringify(meta), JSON.stringify(skillPaths), JSON.stringify(readmeLinks), new Date().toISOString());
}

export function getStagedOrCanonicalRepoCache(runId, repo) {
  const key = String(repo).toLowerCase();
  const parseRow = (row) => {
    if (!row) return null;
    if (Date.now() - new Date(row.fetched_at).getTime() > 12 * 3600 * 1000) return null;
    return { meta: JSON.parse(row.meta), skillPaths: JSON.parse(row.skill_paths), readmeLinks: JSON.parse(row.readme_links || "[]") };
  };
  if (runId) {
    const staged = parseRow(db.prepare("SELECT * FROM repo_cache_stage WHERE run_id = ? AND repo = ?").get(runId, key));
    if (staged) return staged;
  }
  return parseRow(db.prepare("SELECT * FROM repo_cache WHERE repo = ?").get(key));
}

export function stageAvailability(runId, targetKind, targetKey, availability, presentPaths = null) {
  db.prepare(`
    INSERT INTO availability_stage (run_id, target_kind, target_key, availability, last_verified_at, present_paths_json) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, target_kind, target_key) DO UPDATE SET availability = excluded.availability, last_verified_at = excluded.last_verified_at, present_paths_json = excluded.present_paths_json
  `).run(runId, targetKind, targetKind === "repo" || targetKind === "repo_paths" ? String(targetKey).toLowerCase() : targetKey, availability, new Date().toISOString(), presentPaths ? JSON.stringify(presentPaths) : null);
}

export function computeSourceHealthRow(prev, { ok, count = 0, ms = 0, error = "", newCount, cursor, participation, nextRunAt, emptyRuns, parseEmptyRuns, intervalMinutes }, now = new Date()) {
  const consecutive = ok ? 0 : (prev?.consecutive_failures || 0) + 1;
  const backoffMs = ok ? 0 : Math.min(120, 15 * Math.pow(2, Math.min(3, consecutive - 1))) * 60 * 1000;
  const nextRetryAt = ok ? null : new Date(now.getTime() + backoffMs).toISOString();
  return {
    last_attempt_at: now.toISOString(),
    last_success_at: ok ? now.toISOString() : (prev?.last_success_at || null),
    last_count: ok ? count : (prev?.last_count || 0),
    fail_count: (prev?.fail_count || 0) + (ok ? 0 : 1),
    consecutive_failures: consecutive,
    next_retry_at: nextRetryAt,
    last_error: ok ? "" : String(error || "").slice(0, 300),
    last_duration_ms: ms,
    consecutiveFailures: consecutive,
    nextRetryAt,
    new_count: ok ? (newCount ?? count) : (prev?.new_count ?? 0),
    last_new_at: ok && (newCount ?? count) > 0 ? now.toISOString() : (prev?.last_new_at || null),
    empty_runs: ok && (newCount ?? count) === 0 ? (prev?.empty_runs || 0) + 1 : (ok ? 0 : (prev?.empty_runs || 0)),
    parse_empty_runs: ok && count === 0 ? (prev?.parse_empty_runs || 0) + 1 : (ok ? 0 : (prev?.parse_empty_runs || 0)),
    cursor_json: cursor !== undefined ? JSON.stringify(cursor) : (prev?.cursor_json ?? null),
    participation: participation || prev?.participation || null,
    next_run_at: ok ? (nextRunAt === undefined ? (prev?.next_run_at ?? null) : nextRunAt) : (prev?.next_run_at ?? null),
    interval_minutes: intervalMinutes !== undefined ? intervalMinutes : (prev?.interval_minutes ?? null),
  };
}

export function stageSourceHealth(runId, source, info) {
  const prev = db.prepare("SELECT * FROM source_health_stage WHERE run_id = ? AND source = ?").get(runId, source)
    || db.prepare("SELECT * FROM source_health WHERE source = ?").get(source);
  const next = computeSourceHealthRow(prev, info);
  const label = info.label || prev?.label || "";
  const kind = info.kind || prev?.kind || "builtin";
  db.prepare(`
    INSERT INTO source_health_stage (run_id, source, label, kind, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms, extra_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, source) DO UPDATE SET
      label = COALESCE(NULLIF(excluded.label, ''), source_health_stage.label),
      kind = COALESCE(NULLIF(excluded.kind, ''), source_health_stage.kind),
      last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
      last_count = excluded.last_count, fail_count = excluded.fail_count,
      consecutive_failures = excluded.consecutive_failures, next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, last_duration_ms = excluded.last_duration_ms, extra_json = excluded.extra_json
  `).run(runId, source, label, kind, next.last_attempt_at, next.last_success_at, next.last_count, next.fail_count, next.consecutive_failures, next.next_retry_at, next.last_error, next.last_duration_ms, JSON.stringify({
    new_count: next.new_count, last_new_at: next.last_new_at, empty_runs: next.empty_runs, parse_empty_runs: next.parse_empty_runs,
    cursor_json: next.cursor_json, participation: next.participation, next_run_at: next.next_run_at, interval_minutes: next.interval_minutes,
  }));
  return next;
}

export function stagePipelineTask(runId, task) {
  const kind = task.kind === "skill" ? "skill" : "repo";
  const targetKey = task.targetKey || (kind === "skill" ? `${String(task.repo).toLowerCase()}::${task.path}` : String(task.repo).toLowerCase());
  const prevRow = db.prepare("SELECT task_json FROM pipeline_task_stage WHERE run_id = ? AND kind = ? AND target_key = ?").get(runId, kind, targetKey);
  let merged = { ...task, kind, targetKey };
  if (prevRow) {
    try {
      const prev = JSON.parse(prevRow.task_json);
      const mergedSub = { ...(prev.meta?.subMentions || {}), ...(prev.subMentions || {}) };
      for (const [hp, mmap] of Object.entries(task.subMentions || task.meta?.subMentions || {})) {
        mergedSub[hp] = { ...(mergedSub[hp] || {}), ...(mmap || {}) };
      }
      merged = {
        ...prev,
        ...merged,
        meta: { ...(prev.meta || {}), ...(merged.meta || {}), ...(Object.keys(mergedSub).length ? { subMentions: mergedSub } : {}) },
        subMentions: mergedSub,
        mentions: { ...(prev.mentions || {}), ...(merged.mentions || {}) },
        hints: [...new Set([...(prev.hints || []), ...(merged.hints || [])].filter(Boolean))],
        postIds: [...new Set([...(prev.postIds || []), ...(merged.postIds || []), ...Object.keys(prev.mentions || {}), ...Object.keys(merged.mentions || {})])],
        priority: Math.max(prev.priority || 0, merged.priority || 0),
        maxPaths: Math.max(prev.maxPaths || 0, merged.maxPaths || 0) || 8,
      };
    } catch {}
  }
  db.prepare(`
    INSERT INTO pipeline_task_stage (run_id, kind, target_key, task_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id, kind, target_key) DO UPDATE SET task_json = excluded.task_json
  `).run(runId, kind, targetKey, JSON.stringify(merged));
}

export function getStagedTasks(runId, kind = "") {
  const rows = kind
    ? db.prepare("SELECT task_json FROM pipeline_task_stage WHERE run_id = ? AND kind = ?").all(runId, kind)
    : db.prepare("SELECT task_json FROM pipeline_task_stage WHERE run_id = ?").all(runId);
  const out = [];
  for (const r of rows) {
    try { out.push(JSON.parse(r.task_json)); } catch {}
  }
  return out;
}

export function getUnprocessedPostsWithStaged(runId, limit = 900) {
  return db.prepare(`
    SELECT id, platform, title, url, author, content, score, created_at, fetched_at, source_key, cluster_key, 0 AS processed
    FROM posts WHERE processed = 0
    UNION
    SELECT s.id, s.platform, s.title, s.url, s.author, s.content, s.score, s.created_at, s.fetched_at, s.source_key, s.cluster_key, 0 AS processed
    FROM posts_stage s
    WHERE s.run_id = ? AND NOT EXISTS (
      SELECT 1 FROM posts p WHERE p.id = s.id AND p.processed = 1
    ) AND NOT EXISTS (
      SELECT 1 FROM processed_posts_stage pp WHERE pp.run_id = s.run_id AND pp.post_id = s.id
    )
    LIMIT ?
  `).all(runId, limit);
}

export function getStagedProcessedPostIds(runId) {
  return new Set(db.prepare("SELECT post_id FROM processed_posts_stage WHERE run_id = ?").all(runId).map((r) => r.post_id));
}

export function getPostWithStaged(runId, postId) {
  return db.prepare(`
    SELECT * FROM (
      SELECT id, title, content, author, platform FROM posts WHERE id = ?
      UNION ALL
      SELECT id, title, content, author, platform FROM posts_stage WHERE run_id = ? AND id = ?
    ) LIMIT 1
  `).get(postId, runId, postId);
}

export const STAGING_TABLES = [
  "skills_stage", "mentions_stage", "repo_mentions_stage", "dedup_stage", "posts_stage",
  "processed_posts_stage", "repo_cache_stage", "availability_stage",
  "source_health_stage", "pipeline_task_outcomes", "pipeline_task_stage",
  "post_replies_stage", "mention_feedback_stage",
];

export function clearRunStaging(runId) {
  for (const table of STAGING_TABLES) {
    db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
  }
}

// Atomically publish one run's staged posts, repo cache, availability, source health,
// skills, dedup merges, mentions and task outcomes. Any failure rolls back everything.
export function publishRunStaging(runId, { mentionProvenanceFilter = true, reconcileMerges = null } = {}) {
  const result = inTransaction(() => {
    const dupBefore = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NOT NULL").get().c;
    const merges = db.prepare("SELECT loser_id, winner_id FROM dedup_stage WHERE run_id = ?").all(runId);
    const mergeMap = new Map();
    const resolveTarget = (id) => {
      let cur = id;
      const seen = new Set();
      while (mergeMap.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = mergeMap.get(cur);
      }
      return cur;
    };
    for (const m of merges) mergeMap.set(m.loser_id, m.winner_id);

    const stagedPosts = db.prepare("SELECT * FROM posts_stage WHERE run_id = ?").all(runId);
    const insPost = db.prepare(`
      INSERT INTO posts (id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, processed, source_key, content_hash, processed_hash, cluster_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, '', ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, author = excluded.author, content = excluded.content,
        score = excluded.score, fetched_at = excluded.fetched_at,
        created_at = COALESCE(excluded.created_at, posts.created_at),
        stars = COALESCE(excluded.stars, posts.stars),
        likes = COALESCE(excluded.likes, posts.likes),
        comments = COALESCE(excluded.comments, posts.comments),
        source_key = COALESCE(NULLIF(excluded.source_key, ''), posts.source_key),
        content_hash = excluded.content_hash,
        cluster_key = CASE WHEN excluded.cluster_key != '' THEN excluded.cluster_key ELSE posts.cluster_key END,
        processed = CASE WHEN excluded.content_hash != COALESCE(posts.processed_hash, '') THEN 0 ELSE posts.processed END
    `);
    for (const p of stagedPosts) {
      insPost.run(
        p.id, p.platform, p.title, p.url, p.author, p.content, p.score,
        p.stars ?? null, p.likes ?? null, p.comments ?? null, p.created_at, p.fetched_at,
        p.source_key || "", p.content_hash || "", p.cluster_key || "",
      );
    }

    const rcRows = db.prepare("SELECT * FROM repo_cache_stage WHERE run_id = ?").all(runId);
    const upsertRc = db.prepare(`
      INSERT INTO repo_cache (repo, meta, skill_paths, readme_links, fetched_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repo) DO UPDATE SET meta = excluded.meta, skill_paths = excluded.skill_paths, readme_links = excluded.readme_links, fetched_at = excluded.fetched_at
    `);
    for (const r of rcRows) upsertRc.run(r.repo, r.meta, r.skill_paths, r.readme_links, r.fetched_at);

    const availRows = db.prepare("SELECT * FROM availability_stage WHERE run_id = ?").all(runId);
    for (const a of availRows) {
      if (a.target_kind === "repo") {
        db.prepare("UPDATE skills SET availability = ?, last_verified_at = ? WHERE repo = ?").run(a.availability, a.last_verified_at, a.target_key);
      } else if (a.target_kind === "repo_paths" && a.present_paths_json) {
        const present = new Set(JSON.parse(a.present_paths_json));
        const rows = db.prepare("SELECT id, path FROM skills WHERE repo = ?").all(a.target_key);
        const upd = db.prepare("UPDATE skills SET availability = ?, last_verified_at = ? WHERE id = ?");
        for (const r of rows) upd.run(present.has(r.path) ? "active" : "missing_path", a.last_verified_at, r.id);
      } else {
        db.prepare("UPDATE skills SET availability = ?, last_verified_at = ? WHERE id = ?").run(a.availability, a.last_verified_at, a.target_key);
      }
    }

    const shRows = db.prepare("SELECT * FROM source_health_stage WHERE run_id = ?").all(runId);
    const upsertSh = db.prepare(`
      INSERT INTO source_health (source, label, kind, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        label = COALESCE(NULLIF(excluded.label, ''), source_health.label),
        kind = COALESCE(NULLIF(excluded.kind, ''), source_health.kind),
        last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
        last_count = excluded.last_count, fail_count = excluded.fail_count,
        consecutive_failures = excluded.consecutive_failures, next_retry_at = excluded.next_retry_at,
        last_error = excluded.last_error, last_duration_ms = excluded.last_duration_ms
    `);
    for (const h of shRows) {
      upsertSh.run(h.source, h.label || "", h.kind || "builtin", h.last_attempt_at, h.last_success_at, h.last_count, h.fail_count, h.consecutive_failures, h.next_retry_at, h.last_error, h.last_duration_ms);
      if (h.extra_json) {
        try {
          const ex = JSON.parse(h.extra_json);
          db.prepare(`
            UPDATE source_health SET
              new_count = COALESCE(?, new_count), last_new_at = COALESCE(?, last_new_at),
              empty_runs = COALESCE(?, empty_runs), parse_empty_runs = COALESCE(?, parse_empty_runs),
              cursor_json = COALESCE(?, cursor_json),
              participation = COALESCE(?, participation),
              next_run_at = COALESCE(?, next_run_at), interval_minutes = COALESCE(?, interval_minutes)
            WHERE source = ?
          `).run(
            ex.new_count ?? null, ex.last_new_at ?? null, ex.empty_runs ?? null, ex.parse_empty_runs ?? null,
            ex.cursor_json ?? null, ex.participation ?? null, ex.next_run_at ?? null, ex.interval_minutes ?? null, h.source,
          );
        } catch {}
      }
    }

    const loserSet = new Set(merges.map((m) => m.loser_id));
    const staged = db.prepare("SELECT * FROM skills_stage WHERE run_id = ?").all(runId);
    for (const s of staged) {
      const existing = db.prepare("SELECT duplicate_of FROM skills WHERE id = ?").get(s.id);
      const dupTarget = loserSet.has(s.id)
        ? resolveTarget(s.id)
        : (s.duplicate_of ? resolveTarget(s.duplicate_of) : (existing?.duplicate_of || null));
      upsertSkillRow("skills", {
        ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== "run_id")),
        tags: safeParseArr(s.tags),
        needs: safeParseArr(s.needs),
        clients: safeParseArr(s.clients),
        deps: safeParseArr(s.deps),
        duplicate_of: dupTarget && dupTarget !== s.id ? dupTarget : null,
      });
    }

    const mergeStmt = db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?");
    const collapseChainStmt = db.prepare("UPDATE skills SET duplicate_of = ? WHERE duplicate_of = ?");
    const moveMentionsStmt = db.prepare("UPDATE OR IGNORE mentions SET skill_id = ? WHERE skill_id = ?");
    const cleanMentionsStmt = db.prepare("DELETE FROM mentions WHERE skill_id = ?");
    let appliedMerges = 0;
    for (const m of merges) {
      const target = resolveTarget(m.loser_id);
      if (target !== m.loser_id) {
        mergeStmt.run(target, m.loser_id);
        collapseChainStmt.run(target, m.loser_id);
        moveMentionsStmt.run(target, m.loser_id);
        cleanMentionsStmt.run(m.loser_id);
        appliedMerges++;
      }
    }

    const stMentions = db.prepare("SELECT skill_id, post_id, note FROM mentions_stage WHERE run_id = ?").all(runId);
    const existsStmt = db.prepare("SELECT id FROM skills WHERE id = ?");
    for (const m of stMentions) {
      const targetId = resolveTarget(m.skill_id);
      if (!existsStmt.get(targetId)) continue;
      linkMention(targetId, m.post_id, m.note);
    }
    const stRepoMentions = db.prepare("SELECT repo, post_id, note FROM repo_mentions_stage WHERE run_id = ?").all(runId);
    for (const rm of stRepoMentions) {
      if (!rm.repo) continue;
      linkRepoMention(rm.repo, rm.post_id, rm.note);
    }

    const processedRows = db.prepare("SELECT post_id FROM processed_posts_stage WHERE run_id = ?").all(runId);
    const markStmt = db.prepare("UPDATE posts SET processed = 1, processed_hash = COALESCE(NULLIF(content_hash, ''), processed_hash) WHERE id = ?");
    for (const r of processedRows) markStmt.run(r.post_id);

    const stagedTasks = db.prepare("SELECT task_json FROM pipeline_task_stage WHERE run_id = ?").all(runId);
    for (const row of stagedTasks) {
      try { enqueuePipelineTask(JSON.parse(row.task_json), { runId, replaceDone: false }); } catch {}
    }

    const taskOutcomeSummary = applyTaskOutcomes(runId);

    // Deterministic dedup reconciliation runs on the unified table inside this same transaction.
    let reconcile = { mergedCount: 0, totalDuplicates: 0 };
    if (reconcileMerges) {
      const preserve = new Map(merges.map((m) => [m.loser_id, resolveTarget(m.winner_id)]));
      reconcile = reconcileMerges(preserve) || reconcile;
    }
    if (mentionProvenanceFilter) {
      const scopePostIds = new Set([
        ...stagedPosts.map((p) => p.id),
        ...stMentions.map((m) => m.post_id),
        ...stRepoMentions.map((r) => r.post_id),
      ]);
      const scopeRepos = new Set(stRepoMentions.map((r) => String(r.repo).toLowerCase()).filter(Boolean));
      const skillRepoStmt = db.prepare("SELECT LOWER(repo) AS r FROM skills WHERE id = ?");
      for (const m of stMentions) {
        const rawR = skillRepoStmt.get(m.skill_id)?.r;
        const targetR = skillRepoStmt.get(resolveTarget(m.skill_id))?.r;
        if (rawR) scopeRepos.add(rawR);
        if (targetR) scopeRepos.add(targetR);
      }
      reconcileAllMentionEvidence({ scopePostIds, scopeRepos });
    }
    publishFeedbackStage(runId);
    const afterDupCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NOT NULL").get().c;

    for (const table of STAGING_TABLES) {
      db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
    }
    bumpIndexEpoch();
    bumpDataEpoch();
    return {
      netNewDuplicates: Math.max(0, afterDupCount - dupBefore),
      appliedMerges,
      reconcileMerged: reconcile.mergedCount || 0,
      totalDuplicates: reconcile.totalDuplicates || 0,
      taskOutcomes: taskOutcomeSummary,
      processedPosts: processedRows.length,
    };
  });
  invalidateSkillCaches();
  return result;
}
