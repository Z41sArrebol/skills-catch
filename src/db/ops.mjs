import crypto from "node:crypto";
import { db, inTransaction } from "./connection.mjs";
import { isPidAlive } from "./schema.mjs";
import { computeSourceHealthRow, clearRunStaging, STAGING_TABLES } from "./staging.mjs";
import { bumpDataEpoch, bumpIndexEpoch, upsertPost, refreshSkillVerificationState, invalidateSkillCaches } from "./skills.mjs";
import { reconcilePipelineTasks } from "./tasks.mjs";
import { reconcileAllMentionEvidence } from "../repo-mentions.mjs";

// Unique per process launch so container restarts that reuse PID 1 cannot
// masquerade a dead predecessor's run as still running.
export const PROCESS_INSTANCE_ID = crypto.randomUUID();

export function reconcileRuns() {
  const running = db.prepare("SELECT id, pid, started_at, instance_id FROM runs WHERE status = 'running'").all();
  for (const r of running) {
    let alive;
    if (r.pid === process.pid && r.instance_id === PROCESS_INSTANCE_ID) {
      alive = true;
    } else if (r.pid === process.pid && r.instance_id !== PROCESS_INSTANCE_ID) {
      // Same PID as ourselves but created by a previous process/container instance.
      alive = false;
    } else if (r.pid && isPidAlive(r.pid)) {
      // Another live process (e.g. a parallel CLI crawl) owns it.
      alive = true;
    } else {
      alive = !r.pid ? (Date.now() - new Date(r.started_at).getTime() < 60 * 60 * 1000) : false;
    }
    if (!alive) {
      const now = new Date().toISOString();
      db.prepare("UPDATE runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE id = ?").run(now, r.id);
      clearRunStaging(r.id);
    }
  }
  reconcilePipelineTasks();
}

export function recordSourceResult(source, info) {
  const prev = db.prepare("SELECT * FROM source_health WHERE source = ?").get(source);
  const next = computeSourceHealthRow(prev, info);
  db.prepare(`
    INSERT INTO source_health (source, label, kind, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      label = COALESCE(NULLIF(excluded.label, ''), source_health.label),
      kind = COALESCE(NULLIF(excluded.kind, ''), source_health.kind),
      last_attempt_at = excluded.last_attempt_at,
      last_success_at = excluded.last_success_at,
      last_count = excluded.last_count,
      fail_count = excluded.fail_count,
      consecutive_failures = excluded.consecutive_failures,
      next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error,
      last_duration_ms = excluded.last_duration_ms
  `).run(
    source, info.label || prev?.label || "", info.kind || prev?.kind || "builtin",
    next.last_attempt_at, next.last_success_at, next.last_count, next.fail_count,
    next.consecutive_failures, next.next_retry_at, next.last_error, next.last_duration_ms,
  );
  db.prepare(`
    UPDATE source_health SET
      new_count = COALESCE(?, new_count), last_new_at = COALESCE(?, last_new_at),
      empty_runs = COALESCE(?, empty_runs), parse_empty_runs = COALESCE(?, parse_empty_runs),
      cursor_json = COALESCE(?, cursor_json),
      participation = COALESCE(?, participation),
      next_run_at = COALESCE(?, next_run_at),
      interval_minutes = COALESCE(?, interval_minutes)
    WHERE source = ?
  `).run(
    next.new_count ?? null, next.last_new_at ?? null, next.empty_runs ?? null, next.parse_empty_runs ?? null,
    next.cursor_json ?? null, next.participation ?? null, next.next_run_at ?? null, next.interval_minutes ?? null, source,
  );
  return { consecutiveFailures: next.consecutive_failures, nextRetryAt: next.next_retry_at };
}

export function getSourceHealth() {
  return db.prepare("SELECT * FROM source_health ORDER BY source").all();
}

export function markSkillAvailability(repo, availability) {
  const now = new Date().toISOString();
  db.prepare("UPDATE skills SET availability = ?, last_verified_at = ?, repo_verified_at = CASE WHEN ? != 'repo_missing' THEN ? ELSE repo_verified_at END WHERE repo = ?")
    .run(availability, now, availability, now, String(repo).toLowerCase());
  for (const r of db.prepare("SELECT id FROM skills WHERE repo = ?").all(String(repo).toLowerCase())) refreshSkillVerificationState(r.id);
  bumpDataEpoch();
  bumpIndexEpoch();
  invalidateSkillCaches();
}

export function markSkillsMissingPaths(repo, presentPaths) {
  const repoLow = String(repo).toLowerCase();
  const present = new Set(presentPaths);
  const now = new Date().toISOString();
  const rows = db.prepare("SELECT id, path FROM skills WHERE repo = ?").all(repoLow);
  const upd = db.prepare("UPDATE skills SET availability = ?, last_verified_at = ?, repo_verified_at = ? WHERE id = ?");
  for (const r of rows) {
    upd.run(present.has(r.path) ? "active" : "missing_path", now, now, r.id);
    refreshSkillVerificationState(r.id);
  }
  bumpDataEpoch();
  bumpIndexEpoch();
  invalidateSkillCaches();
}

// source_health was introduced in schema v2 while the last completed crawl batch ran
// before that migration. Backfill missing platform rows from completed runs + posts
// without inventing failure counters or error strings. Idempotent.
export function backfillSourceHealthFromHistory() {
  const existing = new Set(db.prepare("SELECT source FROM source_health").all().map((r) => r.source));
  const candidateKeys = new Set(["x", "reddit", "github", "hackernews", "devto", "v2ex", "juejin"]);
  for (const r of db.prepare("SELECT DISTINCT platform AS k FROM posts WHERE COALESCE(platform, '') != '' UNION SELECT DISTINCT source_key AS k FROM posts WHERE COALESCE(source_key, '') != ''").all()) {
    candidateKeys.add(r.k);
  }
  const missing = [...candidateKeys].filter((s) => !existing.has(s));
  if (!missing.length) return { backfilled: 0 };
  const okRuns = db.prepare("SELECT id, started_at, finished_at, stats FROM runs WHERE status = 'ok' ORDER BY id DESC LIMIT 50").all();
  const runs = okRuns.map((r) => ({ ...r, sources: JSON.parse(r.stats || "{}").sources || {} }));
  const postAgg = new Map(db.prepare("SELECT platform, COUNT(*) AS c, MAX(fetched_at) AS m FROM posts GROUP BY platform").all().map((r) => [r.platform, r]));
  const ins = db.prepare(`
    INSERT INTO source_health (source, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
    VALUES (?, ?, ?, ?, 0, 0, NULL, '', 0)
    ON CONFLICT(source) DO NOTHING
  `);
  let backfilled = 0;
  inTransaction(() => {
    for (const src of missing) {
      const run = runs.find((r) => Number.isFinite(r.sources[src])) || runs[0];
      const agg = postAgg.get(src) || {};
      const lastAttempt = run ? (run.finished_at || run.started_at) : (agg.m || null);
      const lastCount = run && Number.isFinite(run.sources[src]) ? run.sources[src] : (agg.c || 0);
      if (ins.run(src, lastAttempt, lastAttempt, lastCount).changes) backfilled++;
    }
  });
  return { backfilled };
}

export function pruneOldData() {
  const now = Date.now();
  const isoDaysAgo = (days) => new Date(now - days * 86400_000).toISOString();
  const postRetentionDays = Math.max(30, Number(process.env.POST_RETENTION_DAYS || 90));
  const out = inTransaction(() => {
    const searchDeleted = db.prepare("DELETE FROM search_cache WHERE expires_at < ?").run(now).changes;
    const attemptsDeleted = db.prepare("DELETE FROM llm_receipt_attempts WHERE started_at < ? OR receipt_key NOT IN (SELECT receipt_key FROM llm_receipts)").run(now - 30 * 86400_000).changes;
    const receiptsDeleted = db.prepare("DELETE FROM llm_receipts WHERE updated_at < ?").run(now - 30 * 86400_000).changes;
    db.prepare("DELETE FROM daily_counters WHERE day_key < ?").run(isoDaysAgo(10).slice(0, 10));
    db.prepare("DELETE FROM llm_usage WHERE day < ?").run(isoDaysAgo(30).slice(0, 10));
    db.prepare("DELETE FROM rate_limit_buckets WHERE updated_at < ?").run(now - 2 * 3600_000);
    db.prepare("DELETE FROM runs WHERE id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT 200)");
    // Never delete posts referenced by unfinished persisted tasks.
    db.prepare("UPDATE posts SET content = substr(content, 1, 1200) WHERE length(content) > 1200 AND fetched_at < ? AND NOT EXISTS (SELECT 1 FROM post_feedback_meta fm WHERE fm.post_id = posts.id)")
      .run(isoDaysAgo(postRetentionDays));
    const postsDeleted = db.prepare(`
      DELETE FROM posts WHERE processed = 1
        AND fetched_at < ?
        AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.post_id = posts.id)
        AND NOT EXISTS (SELECT 1 FROM repo_mentions rm WHERE rm.post_id = posts.id)
        AND NOT EXISTS (SELECT 1 FROM mention_feedback mf WHERE mf.post_id = posts.id)
        AND NOT EXISTS (SELECT 1 FROM pipeline_task_posts tp JOIN pipeline_tasks t ON t.kind = tp.kind AND t.target_key = tp.target_key WHERE tp.post_id = posts.id AND t.status IN ('pending', 'failed'))
    `).run(isoDaysAgo(postRetentionDays));
    db.prepare("DELETE FROM mention_feedback WHERE post_id NOT IN (SELECT id FROM posts)").run();
    db.prepare("DELETE FROM post_feedback_meta WHERE post_id NOT IN (SELECT id FROM posts)").run();
    db.prepare("DELETE FROM post_replies WHERE post_id NOT IN (SELECT id FROM posts)").run();
    db.prepare("DELETE FROM vote_records WHERE created_at < ?").run(isoDaysAgo(62));
    db.prepare("DELETE FROM skill_events WHERE created_at < ?").run(now - 90 * 86400_000);
    db.prepare("DELETE FROM skill_reports WHERE status IN ('resolved', 'dismissed') AND updated_at < ?").run(isoDaysAgo(180));
    db.prepare("DELETE FROM event_dedup WHERE created_at < ?").run(now - 3 * 86400_000);
    db.prepare("DELETE FROM admin_audit WHERE created_at < ?").run(isoDaysAgo(180));
    db.prepare("DELETE FROM verify_runs WHERE started_at < ?").run(isoDaysAgo(90));
    for (const table of STAGING_TABLES) {
      db.prepare(`DELETE FROM ${table} WHERE run_id NOT IN (SELECT id FROM runs WHERE status = 'running')`).run();
    }
    return { searchDeleted, attemptsDeleted, receiptsDeleted, postsDeleted: postsDeleted.changes };
  });
  db.prepare("PRAGMA optimize").run();
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  if (process.env.ALLOW_INLINE_VACUUM !== "1") return out;
  const lastVacuum = Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'last_vacuum_at'").get()?.value || 0);
  if (now - lastVacuum > 7 * 86400_000) {
    try {
      db.exec("VACUUM");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.prepare("INSERT INTO meta_kv (key, value) VALUES ('last_vacuum_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now));
      out.vacuumed = true;
    } catch {}
  }
  return out;
}

export function cleanHistoricalMentionSpam() {
  const key = "mention_quality_v6";
  if (db.prepare("SELECT value FROM meta_kv WHERE key = ?").get(key)) return { ran: false, removed: 0 };
  let removed = 0;
  let removedSpecific = 0;
  inTransaction(() => {
    const before = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c + db.prepare("SELECT COUNT(*) AS c FROM repo_mentions").get().c;
    const specificBefore = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c;
    reconcileAllMentionEvidence();
    const after = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c + db.prepare("SELECT COUNT(*) AS c FROM repo_mentions").get().c;
    const specificAfter = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c;
    removed = Math.max(0, before - after);
    removedSpecific = Math.max(0, specificBefore - specificAfter);
    db.prepare("INSERT INTO meta_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(key, new Date().toISOString());
  });
  if (removed > 0 || removedSpecific > 0) {
    bumpDataEpoch();
    invalidateSkillCaches();
  }
  return { ran: true, removed, removedSpecific };
}

export function createRun() {
  const info = db.prepare("INSERT INTO runs (started_at, status, pid, instance_id) VALUES (?, 'running', ?, ?)")
    .run(new Date().toISOString(), process.pid, PROCESS_INSTANCE_ID);
  return Number(info.lastInsertRowid);
}

export function appendRunLog(id, logs) {
  db.prepare("UPDATE runs SET log = ? WHERE id = ?").run(JSON.stringify(logs.slice(-200)), id);
}

export function getActiveExternalRun() {
  const row = db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id DESC LIMIT 1").get();
  if (!row) return null;
  const ownedByUs = row.pid === process.pid && row.instance_id === PROCESS_INSTANCE_ID;
  if (!ownedByUs) {
    const staleSelfPid = row.pid === process.pid && row.instance_id !== PROCESS_INSTANCE_ID;
    if (staleSelfPid || !row.pid || !isPidAlive(row.pid)) {
      const now = new Date().toISOString();
      db.prepare("UPDATE runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status = 'running'").run(now, row.id);
      clearRunStaging(row.id);
      return null;
    }
  }
  return row;
}

export function finishRun(id, status, stats, logs) {
  db.prepare("UPDATE runs SET finished_at = ?, status = ?, stats = ?, log = ? WHERE id = ?")
    .run(new Date().toISOString(), status, JSON.stringify(stats), JSON.stringify(logs.slice(-200)), id);
}

export function getLastRun() {
  return db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 1").get() || null;
}

export { bumpDataEpoch, bumpIndexEpoch, upsertPost };
