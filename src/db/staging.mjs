import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import {
  upsertSkillRow, upsertPostToTable, safeParseArr, linkMention, bumpIndexEpoch, bumpDataEpoch, invalidateSkillCaches,
} from "./skills.mjs";
import { applyTaskOutcomes, enqueuePipelineTask } from "./tasks.mjs";

export function stageSkill(runId, s) {
  upsertSkillRow("skills_stage", { ...s, run_id: runId });
}

export function stageLinkMention(runId, skillId, postId, note = "") {
  db.prepare(`
    INSERT INTO mentions_stage (run_id, skill_id, post_id, note) VALUES (?, ?, ?, ?)
    ON CONFLICT(run_id, skill_id, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE mentions_stage.note END
  `).run(runId, skillId, postId, String(note || "").slice(0, 500));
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

export function computeSourceHealthRow(prev, { ok, count = 0, ms = 0, error = "" }, now = new Date()) {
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
  };
}

export function stageSourceHealth(runId, source, info) {
  const prev = db.prepare("SELECT * FROM source_health_stage WHERE run_id = ? AND source = ?").get(runId, source)
    || db.prepare("SELECT * FROM source_health WHERE source = ?").get(source);
  const next = computeSourceHealthRow(prev, info);
  db.prepare(`
    INSERT INTO source_health_stage (run_id, source, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, source) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
      last_count = excluded.last_count, fail_count = excluded.fail_count,
      consecutive_failures = excluded.consecutive_failures, next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error, last_duration_ms = excluded.last_duration_ms
  `).run(runId, source, next.last_attempt_at, next.last_success_at, next.last_count, next.fail_count, next.consecutive_failures, next.next_retry_at, next.last_error, next.last_duration_ms);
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
      merged = {
        ...prev,
        ...merged,
        meta: { ...(prev.meta || {}), ...(merged.meta || {}) },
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
    SELECT id, platform, title, url, author, content, score, created_at, fetched_at, 0 AS processed
    FROM posts WHERE processed = 0
    UNION
    SELECT s.id, s.platform, s.title, s.url, s.author, s.content, s.score, s.created_at, s.fetched_at, 0 AS processed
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

export const STAGING_TABLES = [
  "skills_stage", "mentions_stage", "dedup_stage", "posts_stage",
  "processed_posts_stage", "repo_cache_stage", "availability_stage",
  "source_health_stage", "pipeline_task_outcomes", "pipeline_task_stage",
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
      INSERT INTO posts (id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, processed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, author = excluded.author, content = excluded.content,
        score = excluded.score, fetched_at = excluded.fetched_at,
        created_at = COALESCE(excluded.created_at, posts.created_at),
        stars = COALESCE(excluded.stars, posts.stars),
        likes = COALESCE(excluded.likes, posts.likes),
        comments = COALESCE(excluded.comments, posts.comments)
    `);
    for (const p of stagedPosts) {
      insPost.run(p.id, p.platform, p.title, p.url, p.author, p.content, p.score, p.stars ?? null, p.likes ?? null, p.comments ?? null, p.created_at, p.fetched_at);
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
      INSERT INTO source_health (source, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
        last_count = excluded.last_count, fail_count = excluded.fail_count,
        consecutive_failures = excluded.consecutive_failures, next_retry_at = excluded.next_retry_at,
        last_error = excluded.last_error, last_duration_ms = excluded.last_duration_ms
    `);
    for (const h of shRows) {
      upsertSh.run(h.source, h.last_attempt_at, h.last_success_at, h.last_count, h.fail_count, h.consecutive_failures, h.next_retry_at, h.last_error, h.last_duration_ms);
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

    const processedRows = db.prepare("SELECT post_id FROM processed_posts_stage WHERE run_id = ?").all(runId);
    const markStmt = db.prepare("UPDATE posts SET processed = 1 WHERE id = ?");
    for (const r of processedRows) markStmt.run(r.post_id);

    const stagedTasks = db.prepare("SELECT task_json FROM pipeline_task_stage WHERE run_id = ?").all(runId);
    for (const row of stagedTasks) {
      try { enqueuePipelineTask(JSON.parse(row.task_json), { runId, replaceDone: false }); } catch {}
    }

    const taskOutcomeSummary = applyTaskOutcomes(runId);

    if (mentionProvenanceFilter) reconcileMentionProvenance();

    // Deterministic dedup reconciliation runs on the unified table inside this same transaction.
    let reconcile = { mergedCount: 0, totalDuplicates: 0 };
    if (reconcileMerges) {
      const preserve = new Map(merges.map((m) => [m.loser_id, resolveTarget(m.winner_id)]));
      reconcile = reconcileMerges(preserve) || reconcile;
    }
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

export function reconcileMentionProvenance() {
  const skills = db.prepare("SELECT id, repo, path, duplicate_of FROM skills").all();
  const skillById = new Map(skills.map((s) => [s.id, s]));
  const loserReposByCanonical = new Map();
  for (const s of skills) {
    if (!s.duplicate_of) continue;
    if (!loserReposByCanonical.has(s.duplicate_of)) loserReposByCanonical.set(s.duplicate_of, []);
    loserReposByCanonical.get(s.duplicate_of).push({ repo: s.repo.toLowerCase(), path: s.path });
  }
  const mentions = db.prepare("SELECT skill_id, post_id FROM mentions").all();
  const postStmt = db.prepare("SELECT id, title, content FROM posts WHERE id = ?");
  const postCache = new Map();
  const textCache = new Map();
  const deleteLink = db.prepare("DELETE FROM mentions WHERE skill_id = ? AND post_id = ?");

  for (const m of mentions) {
    const sk = skillById.get(m.skill_id);
    const p = sk ? (postCache.get(m.post_id) || postStmt.get(m.post_id)) : null;
    if (!sk || !p) { deleteLink.run(m.skill_id, m.post_id); continue; }
    postCache.set(m.post_id, p);
    let info = textCache.get(m.post_id);
    if (!info) {
      const text = (p.title + "\n" + p.content).toLowerCase();
      info = { text, repoSubCache: new Map() };
      textCache.set(m.post_id, info);
    }
    // When a skill is a merged mirror/fork whose canonical row lives in another repo,
    // provenance is valid if the post mentions either the canonical repo or the mirror repo.
    const candidates = [{ repo: sk.repo.toLowerCase(), path: sk.path }, ...(loserReposByCanonical.get(m.skill_id) || []), ...(loserReposByCanonical.get(sk.duplicate_of) || [])];
    const matchedRepo = candidates.find((c) => info.text.includes(c.repo));
    if (!matchedRepo) { deleteLink.run(m.skill_id, m.post_id); continue; }
    const repoLow = matchedRepo.repo;
    if (!info.repoSubCache.has(repoLow)) {
      const repoEsc = repoLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const subRe = new RegExp(`github\\.com/${repoEsc}/(?:tree|blob)/[^/\\s]+/([^\\s"'<>),\\]]+)`, "gi");
      const subDirs = new Set();
      for (const match of info.text.matchAll(subRe)) {
        const sub = match[1].replace(/\/+$/, "");
        if (sub && sub !== "skills" && sub !== ".claude/skills" && sub !== "skill") subDirs.add(sub);
      }
      let rootMention = new RegExp(`github\\.com/${repoEsc}(?:\\s|$|[)"'<>\\]，。、；])`, "i").test(info.text)
        || new RegExp(`skills\\s+add\\s+(?:https?://github\\.com/)?${repoEsc}`).test(info.text);
      for (const match of info.text.matchAll(new RegExp(`github\\.com/${repoEsc}/(?:tree|blob)/[^/\\s]+/(?:skills|\\.claude/skills)(?:\\s|$|[)"'<>\\]，。、；])`, "gi"))) {
        rootMention = true;
      }
      info.repoSubCache.set(repoLow, { subDirs, rootMention });
    }
    const { subDirs, rootMention } = info.repoSubCache.get(repoLow);
    if (rootMention || !subDirs.size) continue;
    const skDir = String(matchedRepo.path || sk.path).toLowerCase().replace(/\/skill\.md$/, "");
    const skLeaf = skDir.split("/").pop();
    const matched = [...subDirs].some((sd) => {
      const cleanSd = sd.replace(/\/skill\.md$/i, "");
      return skDir === cleanSd || skDir.endsWith("/" + cleanSd) || cleanSd.endsWith("/" + skDir) || (cleanSd.split("/").length === 1 && skLeaf === cleanSd);
    });
    if (!matched) deleteLink.run(m.skill_id, m.post_id);
  }
}
