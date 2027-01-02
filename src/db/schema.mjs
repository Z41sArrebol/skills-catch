import { db, inTransaction } from "./connection.mjs";
import { extractCapabilities } from "../capabilities.mjs";
import { computeQualityScore } from "../scoring.mjs";

db.exec(`
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  fetched_at TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_posts_platform ON posts(platform);
CREATE INDEX IF NOT EXISTS idx_posts_processed ON posts(processed);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'dev',
  tags TEXT NOT NULL DEFAULT '[]',
  needs TEXT NOT NULL DEFAULT '[]',
  install_cmd TEXT NOT NULL DEFAULT '',
  clients TEXT NOT NULL DEFAULT '[]',
  deps TEXT NOT NULL DEFAULT '[]',
  security TEXT NOT NULL DEFAULT '',
  runtime TEXT NOT NULL DEFAULT 'prompt',
  skill_md TEXT NOT NULL DEFAULT '',
  stars INTEGER NOT NULL DEFAULT 0,
  repo_desc TEXT NOT NULL DEFAULT '',
  pushed_at TEXT,
  discovery TEXT NOT NULL DEFAULT 'social',
  duplicate_of TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(repo, path)
);
CREATE INDEX IF NOT EXISTS idx_skills_category ON skills(category);
CREATE INDEX IF NOT EXISTS idx_skills_dup ON skills(duplicate_of);

CREATE TABLE IF NOT EXISTS mentions (
  skill_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (skill_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_mentions_skill ON mentions(skill_id);
CREATE INDEX IF NOT EXISTS idx_mentions_post ON mentions(post_id);

CREATE TABLE IF NOT EXISTS repo_cache (
  repo TEXT PRIMARY KEY,
  meta TEXT NOT NULL,
  skill_paths TEXT NOT NULL,
  readme_links TEXT NOT NULL DEFAULT '[]',
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS votes (
  skill_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (skill_id, kind)
);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  stats TEXT NOT NULL DEFAULT '{}',
  log TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS llm_usage (
  day TEXT PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS vote_records (
  ip_hash TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (ip_hash, skill_id, kind)
);

CREATE TABLE IF NOT EXISTS daily_counters (
  day_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS search_cache (
  cache_key TEXT PRIMARY KEY,
  result TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS llm_receipts (
  receipt_key TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  error_code TEXT NOT NULL DEFAULT '',
  retryable INTEGER NOT NULL DEFAULT 1,
  auto_released INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_llm_receipts_status ON llm_receipts(status, updated_at);

CREATE TABLE IF NOT EXISTS llm_receipt_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  lane TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT NOT NULL DEFAULT '',
  auto_released INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE(receipt_key, attempt)
);
CREATE INDEX IF NOT EXISTS idx_llm_attempts_time ON llm_receipt_attempts(lane, started_at);

CREATE TABLE IF NOT EXISTS skill_index (
  cache_key TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL,
  schema_version TEXT NOT NULL,
  profile TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

function tableColumns(table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function addColumnIfMissing(table, column, definition) {
  if (!tableColumns(table).includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export const SCHEMA_VERSION = 14;

const TRUST_COLUMN_DEFS = [
  ["verification_state", "TEXT NOT NULL DEFAULT 'discovered'"],
  ["repo_verified_at", "TEXT"],
  ["install_verified_at", "TEXT"],
  ["install_last_status", "TEXT NOT NULL DEFAULT ''"],
  ["install_last_message", "TEXT NOT NULL DEFAULT ''"],
  ["install_verify_json", "TEXT NOT NULL DEFAULT ''"],
  ["install_origin", "TEXT NOT NULL DEFAULT ''"],
  ["risk_level", "TEXT NOT NULL DEFAULT 'unaudited'"],
  ["risk_json", "TEXT NOT NULL DEFAULT ''"],
  ["field_evidence_json", "TEXT NOT NULL DEFAULT ''"],
  ["io_example_json", "TEXT NOT NULL DEFAULT ''"],
  ["author_name", "TEXT NOT NULL DEFAULT ''"],
  ["license_spdx", "TEXT NOT NULL DEFAULT ''"],
  ["license_url", "TEXT NOT NULL DEFAULT ''"],
  ["commit_sha", "TEXT NOT NULL DEFAULT ''"],
  ["repo_fork", "INTEGER NOT NULL DEFAULT 0"],
  ["repo_archived", "INTEGER NOT NULL DEFAULT 0"],
  ["claim_status", "TEXT NOT NULL DEFAULT 'unclaimed'"],
  ["takedown_status", "TEXT NOT NULL DEFAULT 'none'"],
];

function runMigrations() {
  let version = Number(db.prepare("PRAGMA user_version").get().user_version || 0);
  if (version === 0) {
    inTransaction(() => {
      addColumnIfMissing("llm_receipts", "auto_released", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing("runs", "pid", "INTEGER");
      const siCols = tableColumns("skill_index");
      if (siCols.length && !siCols.includes("cache_key")) {
        db.exec("DROP TABLE skill_index");
        db.exec(`
          CREATE TABLE skill_index (
            cache_key TEXT PRIMARY KEY,
            epoch INTEGER NOT NULL,
            schema_version TEXT NOT NULL,
            profile TEXT NOT NULL,
            created_at INTEGER NOT NULL
          )
        `);
      }
      db.exec("PRAGMA user_version = 1");
    });
    version = 1;
  }
  if (version < 2) {
    inTransaction(() => {
      db.exec("DROP TABLE IF EXISTS skills_fts");
      addColumnIfMissing("skills", "capabilities_json", "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing("skills", "md_quality", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing("skills", "availability", "TEXT NOT NULL DEFAULT 'active'");
      addColumnIfMissing("skills", "last_verified_at", "TEXT");
      db.exec(`
        CREATE TABLE IF NOT EXISTS source_health (
          source TEXT PRIMARY KEY,
          last_attempt_at TEXT,
          last_success_at TEXT,
          last_count INTEGER NOT NULL DEFAULT 0,
          fail_count INTEGER NOT NULL DEFAULT 0,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          next_retry_at TEXT,
          last_error TEXT NOT NULL DEFAULT '',
          last_duration_ms INTEGER NOT NULL DEFAULT 0
        );
      `);
      db.exec("PRAGMA user_version = 2");
    });
    version = 2;
  }
  if (version < 3) {
    inTransaction(() => {
      addColumnIfMissing("runs", "staging_published", "INTEGER NOT NULL DEFAULT 1");
      db.exec(`
        CREATE TABLE IF NOT EXISTS skills_stage (
          run_id INTEGER NOT NULL,
          id TEXT NOT NULL,
          repo TEXT NOT NULL,
          path TEXT NOT NULL,
          name TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          category TEXT NOT NULL DEFAULT 'dev',
          tags TEXT NOT NULL DEFAULT '[]',
          needs TEXT NOT NULL DEFAULT '[]',
          install_cmd TEXT NOT NULL DEFAULT '',
          clients TEXT NOT NULL DEFAULT '[]',
          deps TEXT NOT NULL DEFAULT '[]',
          security TEXT NOT NULL DEFAULT '',
          runtime TEXT NOT NULL DEFAULT 'prompt',
          skill_md TEXT NOT NULL DEFAULT '',
          stars INTEGER NOT NULL DEFAULT 0,
          repo_desc TEXT NOT NULL DEFAULT '',
          pushed_at TEXT,
          discovery TEXT NOT NULL DEFAULT 'social',
          duplicate_of TEXT,
          updated_at TEXT NOT NULL,
          capabilities_json TEXT NOT NULL DEFAULT '',
          md_quality INTEGER NOT NULL DEFAULT 0,
          availability TEXT NOT NULL DEFAULT 'active',
          last_verified_at TEXT,
          PRIMARY KEY (run_id, id)
        );
        CREATE TABLE IF NOT EXISTS mentions_stage (
          run_id INTEGER NOT NULL,
          skill_id TEXT NOT NULL,
          post_id TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (run_id, skill_id, post_id)
        );
        CREATE TABLE IF NOT EXISTS dedup_stage (
          run_id INTEGER NOT NULL,
          loser_id TEXT NOT NULL,
          winner_id TEXT NOT NULL,
          PRIMARY KEY (run_id, loser_id)
        );
      `);
      db.exec("PRAGMA user_version = 3");
    });
    version = 3;
  }
  if (version < 4) {
    inTransaction(() => {
      db.prepare("INSERT INTO meta_kv (key, value) VALUES ('list_epoch', '1') ON CONFLICT(key) DO NOTHING").run();
      db.exec("CREATE INDEX IF NOT EXISTS idx_skills_stars ON skills(stars)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_skills_runtime ON skills(runtime)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_posts_fetched ON posts(fetched_at)");
      const pending = db.prepare("SELECT id, skill_md, deps, security, summary, tags, needs, install_cmd FROM skills WHERE capabilities_json = '' OR md_quality = 0").all();
      const upd = db.prepare("UPDATE skills SET capabilities_json = ?, md_quality = ?, last_verified_at = COALESCE(last_verified_at, updated_at) WHERE id = ?");
      for (const r of pending) {
        let deps = [];
        try { deps = JSON.parse(r.deps || "[]"); } catch {}
        upd.run(JSON.stringify(extractCapabilities(r.skill_md, deps, r.security)), computeQualityScore(r), r.id);
      }
      db.exec("PRAGMA user_version = 4");
    });
    version = 4;
  }
  if (version < 5) {
    inTransaction(() => {
      addColumnIfMissing("runs", "pid", "INTEGER");
      db.exec(`
        CREATE TABLE IF NOT EXISTS pipeline_tasks (
          kind TEXT NOT NULL,
          target_key TEXT NOT NULL,
          repo TEXT NOT NULL DEFAULT '',
          path TEXT NOT NULL DEFAULT '',
          stage TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'pending',
          priority INTEGER NOT NULL DEFAULT 0,
          max_paths INTEGER NOT NULL DEFAULT 8,
          hints_json TEXT NOT NULL DEFAULT '[]',
          discovery TEXT NOT NULL DEFAULT 'social',
          meta_json TEXT NOT NULL DEFAULT '{}',
          mentions_json TEXT NOT NULL DEFAULT '{}',
          attempts INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_run_id INTEGER,
          PRIMARY KEY (kind, target_key)
        );
        CREATE INDEX IF NOT EXISTS idx_pipeline_tasks_status ON pipeline_tasks(status, next_retry_at, priority);

        CREATE TABLE IF NOT EXISTS pipeline_task_posts (
          kind TEXT NOT NULL,
          target_key TEXT NOT NULL,
          post_id TEXT NOT NULL,
          PRIMARY KEY (kind, target_key, post_id)
        );
        CREATE INDEX IF NOT EXISTS idx_pipeline_task_posts_post ON pipeline_task_posts(post_id);

        CREATE TABLE IF NOT EXISTS pipeline_task_outcomes (
          run_id INTEGER NOT NULL,
          kind TEXT NOT NULL,
          target_key TEXT NOT NULL,
          outcome TEXT NOT NULL,
          next_retry_at INTEGER NOT NULL DEFAULT 0,
          last_error TEXT NOT NULL DEFAULT '',
          finished_at INTEGER NOT NULL,
          PRIMARY KEY (run_id, kind, target_key)
        );

        CREATE TABLE IF NOT EXISTS posts_stage (
          run_id INTEGER NOT NULL,
          id TEXT NOT NULL,
          platform TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          score INTEGER NOT NULL DEFAULT 0,
          created_at TEXT,
          fetched_at TEXT NOT NULL,
          PRIMARY KEY (run_id, id)
        );
        CREATE TABLE IF NOT EXISTS processed_posts_stage (
          run_id INTEGER NOT NULL,
          post_id TEXT NOT NULL,
          PRIMARY KEY (run_id, post_id)
        );
        CREATE TABLE IF NOT EXISTS repo_cache_stage (
          run_id INTEGER NOT NULL,
          repo TEXT NOT NULL,
          meta TEXT NOT NULL,
          skill_paths TEXT NOT NULL,
          readme_links TEXT NOT NULL DEFAULT '[]',
          fetched_at TEXT NOT NULL,
          PRIMARY KEY (run_id, repo)
        );
        CREATE TABLE IF NOT EXISTS availability_stage (
          run_id INTEGER NOT NULL,
          target_kind TEXT NOT NULL,
          target_key TEXT NOT NULL,
          availability TEXT NOT NULL,
          last_verified_at TEXT NOT NULL,
          PRIMARY KEY (run_id, target_kind, target_key)
        );
        CREATE TABLE IF NOT EXISTS source_health_stage (
          run_id INTEGER NOT NULL,
          source TEXT NOT NULL,
          last_attempt_at TEXT,
          last_success_at TEXT,
          last_count INTEGER NOT NULL DEFAULT 0,
          fail_count INTEGER NOT NULL DEFAULT 0,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          next_retry_at TEXT,
          last_error TEXT NOT NULL DEFAULT '',
          last_duration_ms INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (run_id, source)
        );
        CREATE TABLE IF NOT EXISTS rate_limit_buckets (
          key TEXT PRIMARY KEY,
          tokens REAL NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      db.exec("PRAGMA user_version = 5");
    });
    version = 5;
  }
  if (version < 6) {
    inTransaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pipeline_task_stage (
          run_id INTEGER NOT NULL,
          kind TEXT NOT NULL,
          target_key TEXT NOT NULL,
          task_json TEXT NOT NULL,
          PRIMARY KEY (run_id, kind, target_key)
        );
      `);
      addColumnIfMissing("availability_stage", "present_paths_json", "TEXT");
      db.exec("PRAGMA user_version = 6");
    });
    version = 6;
  }
  if (version < 7) {
    inTransaction(() => {
      for (const [col, def] of TRUST_COLUMN_DEFS) {
        addColumnIfMissing("skills", col, def);
        addColumnIfMissing("skills_stage", col, def);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_skills_verification ON skills(verification_state);
        CREATE INDEX IF NOT EXISTS idx_skills_risk ON skills(risk_level);
        CREATE TABLE IF NOT EXISTS skill_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event TEXT NOT NULL,
          skill_id TEXT,
          position INTEGER,
          page TEXT NOT NULL DEFAULT '',
          device TEXT NOT NULL DEFAULT '',
          query_hash TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_skill_events_event_time ON skill_events(event, created_at);
        CREATE INDEX IF NOT EXISTS idx_skill_events_skill_time ON skill_events(skill_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_skill_events_query_time ON skill_events(query_hash, created_at);

        CREATE TABLE IF NOT EXISTS skill_reports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ticket TEXT UNIQUE NOT NULL,
          skill_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          detail TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          admin_note TEXT NOT NULL DEFAULT '',
          ip_hash TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_skill_reports_skill ON skill_reports(skill_id, status);
        CREATE INDEX IF NOT EXISTS idx_skill_reports_status ON skill_reports(status, created_at);

        CREATE TABLE IF NOT EXISTS skill_bundles (
          skill_id TEXT PRIMARY KEY,
          repo TEXT NOT NULL,
          commit_sha TEXT NOT NULL DEFAULT '',
          files_json TEXT NOT NULL DEFAULT '[]',
          file_count INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          complete INTEGER NOT NULL DEFAULT 1,
          fetched_at TEXT NOT NULL
        );
      `);
      addColumnIfMissing("llm_usage", "tokens", "INTEGER NOT NULL DEFAULT 0");
      db.exec("PRAGMA user_version = 7");
    });
    version = 7;
  }

  if (version < 8) {
    inTransaction(() => {
      addColumnIfMissing("llm_usage", "tokens", "INTEGER NOT NULL DEFAULT 0");
      addColumnIfMissing("skill_events", "ip_hash", "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing("skill_events", "verified", "INTEGER NOT NULL DEFAULT 0");
      db.exec(`
        CREATE TABLE IF NOT EXISTS event_dedup (
          event_id TEXT PRIMARY KEY,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_event_dedup_time ON event_dedup(created_at);
        CREATE INDEX IF NOT EXISTS idx_skill_events_ip_skill ON skill_events(ip_hash, skill_id, event, created_at);

        CREATE TABLE IF NOT EXISTS admin_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          request_id TEXT NOT NULL DEFAULT '',
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          target TEXT NOT NULL DEFAULT '',
          detail_json TEXT NOT NULL DEFAULT '{}',
          ip_hash TEXT NOT NULL DEFAULT '',
          result TEXT NOT NULL DEFAULT 'ok',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_admin_audit_time ON admin_audit(created_at);
        CREATE INDEX IF NOT EXISTS idx_admin_audit_action ON admin_audit(action, created_at);

        CREATE TABLE IF NOT EXISTS verify_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trigger_kind TEXT NOT NULL DEFAULT 'admin',
          actor_hash TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'running',
          limit_n INTEGER NOT NULL DEFAULT 0,
          sandbox_limit INTEGER NOT NULL DEFAULT 0,
          summary_json TEXT NOT NULL DEFAULT '{}',
          repos_checked INTEGER NOT NULL DEFAULT 0,
          sandbox_attempted INTEGER NOT NULL DEFAULT 0,
          sandbox_passed INTEGER NOT NULL DEFAULT 0,
          error TEXT NOT NULL DEFAULT '',
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_verify_runs_started ON verify_runs(started_at);
      `);
      db.exec("PRAGMA user_version = 8");
    });
    version = 8;
  }

  if (version < 9) {
    inTransaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS search_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          norm_query TEXT NOT NULL,
          display_query TEXT NOT NULL,
          vector BLOB,
          intent_sig TEXT NOT NULL DEFAULT '{}',
          skill_ids_json TEXT NOT NULL DEFAULT '[]',
          skill_feedback TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'pending',
          origin TEXT NOT NULL DEFAULT 'user',
          distinct_actors INTEGER NOT NULL DEFAULT 1,
          verified_signals INTEGER NOT NULL DEFAULT 0,
          trust_score REAL NOT NULL DEFAULT 1.0,
          hit_count INTEGER NOT NULL DEFAULT 1,
          last_used_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(norm_query, intent_sig)
        );
        CREATE INDEX IF NOT EXISTS idx_search_history_status ON search_history(status, last_used_at);
        CREATE TABLE IF NOT EXISTS search_history_actors (
          history_id INTEGER NOT NULL,
          actor_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (history_id, actor_hash)
        );
        CREATE INDEX IF NOT EXISTS idx_search_history_actors_time ON search_history_actors(created_at);
      `);
      db.exec("PRAGMA user_version = 9");
    });
  }

  if (version < 10) {
    inTransaction(() => {
      db.exec("PRAGMA user_version = 10");
    });
  }

  if (version < 11) {
    inTransaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS repo_mentions (
          repo TEXT NOT NULL,
          post_id TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (repo, post_id)
        );
        CREATE INDEX IF NOT EXISTS idx_repo_mentions_post ON repo_mentions(post_id);
        CREATE TABLE IF NOT EXISTS repo_mentions_stage (
          run_id INTEGER NOT NULL,
          repo TEXT NOT NULL,
          post_id TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (run_id, repo, post_id)
        );
        PRAGMA user_version = 11;
      `);
    });
    version = 11;
  }
  if (version < 12) {
    inTransaction(() => {
      addColumnIfMissing("runs", "instance_id", "TEXT NOT NULL DEFAULT ''");
      db.exec("PRAGMA user_version = 12");
    });
    version = 12;
  }
  if (version < 13) {
    inTransaction(() => {
      addColumnIfMissing("posts", "cluster_key", "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing("posts_stage", "cluster_key", "TEXT NOT NULL DEFAULT ''");
      db.exec("CREATE INDEX IF NOT EXISTS idx_posts_cluster_key ON posts(cluster_key)");
      db.exec("PRAGMA user_version = 13");
    });
    version = 13;
  }
  if (version < 14) {
    inTransaction(() => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS post_replies (
          post_id TEXT NOT NULL,
          reply_key TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          likes INTEGER NOT NULL DEFAULT 0,
          created_at TEXT,
          url TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (post_id, reply_key)
        );
        CREATE TABLE IF NOT EXISTS post_replies_stage (
          run_id INTEGER NOT NULL,
          post_id TEXT NOT NULL,
          reply_key TEXT NOT NULL,
          author TEXT NOT NULL DEFAULT '',
          content TEXT NOT NULL DEFAULT '',
          likes INTEGER NOT NULL DEFAULT 0,
          created_at TEXT,
          url TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (run_id, post_id, reply_key)
        );
        CREATE INDEX IF NOT EXISTS idx_post_replies_post ON post_replies(post_id);
        CREATE TABLE IF NOT EXISTS mention_feedback (
          post_id TEXT NOT NULL,
          repo TEXT NOT NULL,
          skill_hint TEXT NOT NULL DEFAULT '',
          quote TEXT NOT NULL,
          stance TEXT NOT NULL DEFAULT 'neutral',
          relation TEXT NOT NULL DEFAULT 'third_party',
          scenario TEXT NOT NULL DEFAULT '',
          caveat TEXT NOT NULL DEFAULT '',
          source_kind TEXT NOT NULL DEFAULT 'post',
          feedback_key TEXT NOT NULL DEFAULT '',
          content_hash TEXT NOT NULL DEFAULT '',
          analyzed_at TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (post_id, repo, quote)
        );
        CREATE INDEX IF NOT EXISTS idx_mention_feedback_repo ON mention_feedback(repo);
        CREATE INDEX IF NOT EXISTS idx_mention_feedback_post ON mention_feedback(post_id);
        CREATE TABLE IF NOT EXISTS mention_feedback_stage (
          run_id INTEGER NOT NULL,
          post_id TEXT NOT NULL,
          repo TEXT NOT NULL,
          skill_hint TEXT NOT NULL DEFAULT '',
          quote TEXT NOT NULL,
          stance TEXT NOT NULL DEFAULT 'neutral',
          relation TEXT NOT NULL DEFAULT 'third_party',
          scenario TEXT NOT NULL DEFAULT '',
          caveat TEXT NOT NULL DEFAULT '',
          source_kind TEXT NOT NULL DEFAULT 'post',
          feedback_key TEXT NOT NULL DEFAULT '',
          content_hash TEXT NOT NULL DEFAULT '',
          analyzed_at TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (run_id, post_id, repo, quote)
        );
        CREATE TABLE IF NOT EXISTS post_feedback_meta (
          post_id TEXT PRIMARY KEY,
          content_hash TEXT NOT NULL,
          analyzed_at TEXT NOT NULL DEFAULT '',
          opinion_count INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT 'llm'
        );
        PRAGMA user_version = 14;
      `);
    });
    version = 14;
  }
  addColumnIfMissing("skills", "third_party_audit", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("skills_stage", "third_party_audit", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("mention_feedback", "skill_hint", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("mention_feedback_stage", "skill_hint", "TEXT NOT NULL DEFAULT ''");

  // Idempotent additive columns for databases already at user_version = 8.
  addColumnIfMissing("llm_usage", "tokens", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("skill_events", "ip_hash", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("skill_events", "verified", "INTEGER NOT NULL DEFAULT 0");
  for (const table of ["posts", "posts_stage"]) {
    if (!tableColumns(table).length) continue;
    for (const col of ["stars", "likes", "comments"]) {
      addColumnIfMissing(table, col, "INTEGER");
    }
    addColumnIfMissing(table, "source_key", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(table, "content_hash", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(table, "processed_hash", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(table, "cluster_key", "TEXT NOT NULL DEFAULT ''");
  }
  if (tableColumns("posts").length) db.exec("CREATE INDEX IF NOT EXISTS idx_posts_cluster_key ON posts(cluster_key)");
  for (const table of ["source_health", "source_health_stage"]) {
    if (!tableColumns(table).length) continue;
    addColumnIfMissing(table, "label", "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(table, "kind", "TEXT NOT NULL DEFAULT 'builtin'");
    addColumnIfMissing(table, "enabled", "INTEGER NOT NULL DEFAULT 1");
    addColumnIfMissing(table, "participation", "TEXT NOT NULL DEFAULT 'editorial'");
    addColumnIfMissing(table, "interval_minutes", "INTEGER NOT NULL DEFAULT 360");
    addColumnIfMissing(table, "next_run_at", "TEXT");
    addColumnIfMissing(table, "new_count", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(table, "last_new_at", "TEXT");
    addColumnIfMissing(table, "empty_runs", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(table, "parse_empty_runs", "INTEGER NOT NULL DEFAULT 0");
    addColumnIfMissing(table, "config_json", "TEXT NOT NULL DEFAULT '{}'");
    addColumnIfMissing(table, "cursor_json", "TEXT NOT NULL DEFAULT '{}'");
  }
  if (tableColumns("source_health_stage").length) {
    addColumnIfMissing("source_health_stage", "extra_json", "TEXT NOT NULL DEFAULT ''");
  }
  if (tableColumns("search_history").length) {
    addColumnIfMissing("search_history", "skill_feedback", "TEXT NOT NULL DEFAULT '{}'");
    addColumnIfMissing("search_history", "feedback_actors_json", "TEXT NOT NULL DEFAULT '{}'");
  }
  if (tableColumns("runs").length) addColumnIfMissing("runs", "instance_id", "TEXT NOT NULL DEFAULT ''");
  db.prepare("INSERT INTO meta_kv (key, value) VALUES ('history_epoch', '1') ON CONFLICT(key) DO NOTHING").run();
}

runMigrations();

export function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
