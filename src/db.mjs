import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT } from "./env.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore } from "./scoring.mjs";
import { extractCapabilities, redactPersonalInfo, redactDeep } from "./capabilities.mjs";

export const DATA_DIR = process.env.SKILLS_CATCH_DATA_DIR
  ? path.resolve(process.env.SKILLS_CATCH_DATA_DIR)
  : path.join(ROOT, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = process.env.SKILLS_CATCH_DB_PATH
  ? path.resolve(process.env.SKILLS_CATCH_DB_PATH)
  : path.join(DATA_DIR, "skills.db");
const db = new DatabaseSync(dbPath);
let txDepth = 0;
let txSavepoint = 0;
export function inTransaction(fn, { immediate = true } = {}) {
  if (txDepth > 0) {
    const sp = "sp_" + (++txSavepoint);
    db.exec("SAVEPOINT " + sp);
    txDepth++;
    try {
      const out = fn();
      db.exec("RELEASE " + sp);
      return out;
    } catch (e) {
      db.exec("ROLLBACK TO " + sp);
      db.exec("RELEASE " + sp);
      throw e;
    } finally {
      txDepth--;
    }
  }
  db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
  txDepth = 1;
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  } finally {
    txDepth = 0;
  }
}
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");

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

// Explicit forward-only schema migrations tracked via PRAGMA user_version.
export const SCHEMA_VERSION = 4;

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
  }
}

runMigrations();

export function bumpDataEpoch() {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('list_epoch', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
  `).run();
}

export function getDataEpoch() {
  return Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'list_epoch'").get()?.value || 0);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

export function reconcileRuns() {
  const running = db.prepare("SELECT id, pid, started_at FROM runs WHERE status = 'running'").all();
  for (const r of running) {
    const alive = r.pid ? isPidAlive(r.pid) : (Date.now() - new Date(r.started_at).getTime() < 60 * 60 * 1000);
    if (!alive) {
      const now = new Date().toISOString();
      db.prepare("UPDATE runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE id = ?").run(now, r.id);
      clearRunStaging(r.id);
    }
  }
}

reconcileRuns();

export function upsertPost(p) {
  db.prepare(`
    INSERT INTO posts (id, platform, title, url, author, content, score, created_at, fetched_at, processed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      content = excluded.content,
      score = excluded.score,
      fetched_at = excluded.fetched_at
  `).run(p.id, p.platform, p.title || "", p.url, p.author || "", (p.content || "").slice(0, 30000), p.score || 0, p.created_at || null, new Date().toISOString());
}

export function getUnprocessedPosts(limit = 500) {
  return db.prepare("SELECT * FROM posts WHERE processed = 0 ORDER BY fetched_at DESC LIMIT ?").all(limit);
}

export function getAllPosts(limit = 1000) {
  return db.prepare("SELECT * FROM posts ORDER BY created_at DESC LIMIT ?").all(limit);
}

export function markPostsProcessed(ids) {
  const stmt = db.prepare("UPDATE posts SET processed = 1 WHERE id = ?");
  for (const id of ids) stmt.run(id);
}

export function getRepoCache(repo) {
  const row = db.prepare("SELECT * FROM repo_cache WHERE repo = ?").get(repo.toLowerCase());
  if (!row) return null;
  if (Date.now() - new Date(row.fetched_at).getTime() > 12 * 3600 * 1000) return null;
  return { meta: JSON.parse(row.meta), skillPaths: JSON.parse(row.skill_paths), readmeLinks: JSON.parse(row.readme_links) };
}

export function setRepoCache(repo, meta, skillPaths, readmeLinks) {
  db.prepare(`
    INSERT INTO repo_cache (repo, meta, skill_paths, readme_links, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(repo) DO UPDATE SET meta = excluded.meta, skill_paths = excluded.skill_paths, readme_links = excluded.readme_links, fetched_at = excluded.fetched_at
  `).run(repo.toLowerCase(), JSON.stringify(meta), JSON.stringify(skillPaths), JSON.stringify(readmeLinks), new Date().toISOString());
}

export function getSkillByRepoPath(repo, skillPath) {
  return db.prepare("SELECT * FROM skills WHERE repo = ? AND path = ?").get(repo.toLowerCase(), skillPath);
}

export function getSkillById(id) {
  return db.prepare("SELECT * FROM skills WHERE id = ?").get(id);
}

export function upsertSkill(s) {
  return upsertSkillRow("skills", s);
}

function upsertSkillRow(table, s) {
  const now = new Date().toISOString();
  const caps = s.capabilities_json || JSON.stringify(extractCapabilities(s.skill_md, safeParseArr(s.deps), s.security));
  const mdQuality = s.md_quality || computeQualityScore({ ...s, tags: JSON.stringify(s.tags || []), needs: JSON.stringify(s.needs || []), deps: JSON.stringify(s.deps || []), skill_md: s.skill_md || "" });
  const availability = s.availability || "active";
  const lastVerifiedAt = s.last_verified_at || now;
  const targetTable = table === "skills_stage" ? "skills_stage" : "skills";
  db.prepare(`
    INSERT INTO ${targetTable} (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, skill_md, stars, repo_desc, pushed_at, discovery, duplicate_of, updated_at, capabilities_json, md_quality, availability, last_verified_at${table === "skills_stage" ? ", run_id" : ""})
    VALUES (@id, @repo, @path, @name, @summary, @category, @tags, @needs, @install_cmd, @clients, @deps, @security, @runtime, @skill_md, @stars, @repo_desc, @pushed_at, @discovery, @duplicate_of, @updated_at, @capabilities_json, @md_quality, @availability, @last_verified_at${table === "skills_stage" ? ", @run_id" : ""})
    ON CONFLICT(${table === "skills_stage" ? "run_id, id" : "id"}) DO UPDATE SET
      summary = excluded.summary, category = excluded.category, tags = excluded.tags, needs = excluded.needs,
      install_cmd = excluded.install_cmd, clients = excluded.clients, deps = excluded.deps,
      security = excluded.security, runtime = excluded.runtime, skill_md = excluded.skill_md,
      stars = excluded.stars, repo_desc = excluded.repo_desc, pushed_at = excluded.pushed_at,
      duplicate_of = excluded.duplicate_of, updated_at = excluded.updated_at,
      capabilities_json = excluded.capabilities_json, md_quality = excluded.md_quality,
      availability = excluded.availability, last_verified_at = excluded.last_verified_at
  `).run({
    ...(table === "skills_stage" ? { run_id: s.run_id || 0 } : {}),
    id: s.id, repo: String(s.repo || "").toLowerCase(), path: s.path, name: s.name || "",
    summary: s.summary || "", category: s.category || "dev",
    install_cmd: s.install_cmd || "", security: s.security || "", runtime: s.runtime || "prompt",
    skill_md: s.skill_md || "", stars: s.stars || 0, repo_desc: s.repo_desc || "",
    pushed_at: s.pushed_at || null, discovery: s.discovery || "social",
    tags: JSON.stringify(s.tags || []),
    needs: JSON.stringify(s.needs || []),
    clients: JSON.stringify(s.clients || []),
    deps: JSON.stringify(s.deps || []),
    duplicate_of: s.duplicate_of || null,
    updated_at: now,
    capabilities_json: caps,
    md_quality: mdQuality,
    availability,
    last_verified_at: lastVerifiedAt,
  });
  if (table !== "skills_stage") {
    bumpDataEpoch();
    bumpIndexEpoch();
  }
}

function safeParseArr(v) {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || "[]"); return Array.isArray(x) ? x : []; } catch { return []; }
}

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

// Atomically publish one run's staged skills, dedup decisions and mention links.
// Existing canonical skills touched by dedup are resolved to their winning ids.
export function publishRunStaging(runId, { mentionProvenanceFilter = true } = {}) {
  inTransaction(() => {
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

    const mergeStmt = db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?");
    const moveMentionsStmt = db.prepare("UPDATE OR IGNORE mentions SET skill_id = ? WHERE skill_id = ?");
    const cleanMentionsStmt = db.prepare("DELETE FROM mentions WHERE skill_id = ?");
    for (const m of merges) {
      const target = resolveTarget(m.loser_id);
      if (target !== m.loser_id) {
        mergeStmt.run(target, m.loser_id);
        moveMentionsStmt.run(target, m.loser_id);
        cleanMentionsStmt.run(m.loser_id);
      }
    }

    const staged = db.prepare("SELECT * FROM skills_stage WHERE run_id = ?").all(runId);
    for (const s of staged) {
      const existing = db.prepare("SELECT duplicate_of FROM skills WHERE id = ?").get(s.id);
      const dupTarget = s.duplicate_of ? resolveTarget(s.duplicate_of) : (existing?.duplicate_of || null);
      upsertSkillRow("skills", {
        ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== "run_id")),
        tags: safeParseArr(s.tags),
        needs: safeParseArr(s.needs),
        clients: safeParseArr(s.clients),
        deps: safeParseArr(s.deps),
        duplicate_of: dupTarget && dupTarget !== s.id ? dupTarget : null,
      });
    }

    const stMentions = db.prepare("SELECT skill_id, post_id, note FROM mentions_stage WHERE run_id = ?").all(runId);
    const existsStmt = db.prepare("SELECT id FROM skills WHERE id = ?");
    for (const m of stMentions) {
      const targetId = resolveTarget(m.skill_id);
      if (!existsStmt.get(targetId)) continue;
      linkMention(targetId, m.post_id, m.note);
    }
    if (mentionProvenanceFilter) reconcileMentionProvenance();
    db.prepare("DELETE FROM skills_stage WHERE run_id = ?").run(runId);
    db.prepare("DELETE FROM mentions_stage WHERE run_id = ?").run(runId);
    db.prepare("DELETE FROM dedup_stage WHERE run_id = ?").run(runId);
    bumpIndexEpoch();
    bumpDataEpoch();
  });
}

export function clearRunStaging(runId) {
  db.prepare("DELETE FROM skills_stage WHERE run_id = ?").run(runId);
  db.prepare("DELETE FROM mentions_stage WHERE run_id = ?").run(runId);
  db.prepare("DELETE FROM dedup_stage WHERE run_id = ?").run(runId);
}

export function reconcileMentionProvenance() {
  const skills = db.prepare("SELECT id, repo, path FROM skills").all();
  const skillById = new Map(skills.map((s) => [s.id, s]));
  const mentions = db.prepare("SELECT skill_id, post_id FROM mentions").all();
  const postStmt = db.prepare("SELECT id, title, content FROM posts WHERE id = ?");
  const delStmt = db.prepare("DELETE FROM mentions WHERE skill_id = ? AND post_id = ?");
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
    const repoLow = sk.repo.toLowerCase();
    if (!info.text.includes(repoLow)) { deleteLink.run(m.skill_id, m.post_id); continue; }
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
    const skDir = sk.path.toLowerCase().replace(/\/skill\.md$/, "");
    const skLeaf = skDir.split("/").pop();
    const matched = [...subDirs].some((sd) => {
      const cleanSd = sd.replace(/\/skill\.md$/i, "");
      return skDir === cleanSd || skDir.endsWith("/" + cleanSd) || cleanSd.endsWith("/" + skDir) || (cleanSd.split("/").length === 1 && skLeaf === cleanSd);
    });
    if (!matched) delStmt.run(m.skill_id, m.post_id);
  }
}

export function recordSourceResult(source, { ok, count = 0, ms = 0, error = "" }) {
  const now = new Date();
  const prev = db.prepare("SELECT * FROM source_health WHERE source = ?").get(source);
  const consecutive = ok ? 0 : (prev?.consecutive_failures || 0) + 1;
  // Bounded exponential backoff for failing sources: 15m, 30m, 60m (cap 120m).
  const backoffMs = ok ? 0 : Math.min(120, 15 * Math.pow(2, Math.min(3, consecutive - 1))) * 60 * 1000;
  const nextRetryAt = ok ? null : new Date(now.getTime() + backoffMs).toISOString();
  db.prepare(`
    INSERT INTO source_health (source, last_attempt_at, last_success_at, last_count, fail_count, consecutive_failures, next_retry_at, last_error, last_duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      last_attempt_at = excluded.last_attempt_at,
      last_success_at = excluded.last_success_at,
      last_count = excluded.last_count,
      fail_count = excluded.fail_count,
      consecutive_failures = excluded.consecutive_failures,
      next_retry_at = excluded.next_retry_at,
      last_error = excluded.last_error,
      last_duration_ms = excluded.last_duration_ms
  `).run(
    source,
    now.toISOString(),
    ok ? now.toISOString() : (prev?.last_success_at || null),
    ok ? count : (prev?.last_count || 0),
    (prev?.fail_count || 0) + (ok ? 0 : 1),
    consecutive,
    nextRetryAt,
    ok ? "" : String(error || "").slice(0, 300),
    ms,
  );
  return { consecutiveFailures: consecutive, nextRetryAt };
}

export function getSourceHealth() {
  return db.prepare("SELECT * FROM source_health ORDER BY source").all();
}

export function markSkillAvailability(repo, availability) {
  const now = new Date().toISOString();
  db.prepare("UPDATE skills SET availability = ?, last_verified_at = ? WHERE repo = ?")
    .run(availability, now, String(repo).toLowerCase());
  bumpDataEpoch();
}

export function markSkillsMissingPaths(repo, presentPaths) {
  const repoLow = String(repo).toLowerCase();
  const present = new Set(presentPaths);
  const now = new Date().toISOString();
  const rows = db.prepare("SELECT id, path FROM skills WHERE repo = ?").all(repoLow);
  const upd = db.prepare("UPDATE skills SET availability = ?, last_verified_at = ? WHERE id = ?");
  for (const r of rows) {
    upd.run(present.has(r.path) ? "active" : "missing_path", now, r.id);
  }
  bumpDataEpoch();
}

export function pruneOldData() {
  const now = Date.now();
  const isoDaysAgo = (days) => new Date(now - days * 86400_000).toISOString();
  const out = inTransaction(() => {
    const searchDeleted = db.prepare("DELETE FROM search_cache WHERE expires_at < ?").run(now).changes;
    const attemptsDeleted = db.prepare("DELETE FROM llm_receipt_attempts WHERE started_at < ? OR receipt_key NOT IN (SELECT receipt_key FROM llm_receipts)").run(now - 30 * 86400_000).changes;
    const receiptsDeleted = db.prepare("DELETE FROM llm_receipts WHERE updated_at < ?").run(now - 30 * 86400_000).changes;
    db.prepare("DELETE FROM daily_counters WHERE day_key < ?").run(isoDaysAgo(10).slice(0, 10));
    db.prepare("DELETE FROM llm_usage WHERE day < ?").run(isoDaysAgo(30).slice(0, 10));
    db.prepare("DELETE FROM runs WHERE id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT 200)").run();
    const postsDeleted = db.prepare(`
      DELETE FROM posts WHERE processed = 1
        AND fetched_at < ?
        AND NOT EXISTS (SELECT 1 FROM mentions m WHERE m.post_id = posts.id)
    `).run(isoDaysAgo(45));
    db.prepare("DELETE FROM vote_records WHERE created_at < ?").run(isoDaysAgo(180));
    db.prepare("DELETE FROM skills_stage WHERE run_id NOT IN (SELECT id FROM runs WHERE status = 'running')").run();
    db.prepare("DELETE FROM mentions_stage WHERE run_id NOT IN (SELECT id FROM runs WHERE status = 'running')").run();
    db.prepare("DELETE FROM dedup_stage WHERE run_id NOT IN (SELECT id FROM runs WHERE status = 'running')").run();
    return { searchDeleted, attemptsDeleted, receiptsDeleted, postsDeleted: postsDeleted.changes };
  });
  db.prepare("PRAGMA optimize").run();
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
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

export function updateDuplicateOf(id, targetId) {
  db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?").run(targetId, id);
  bumpIndexEpoch();
  bumpDataEpoch();
}

export function getIndexEpoch() {
  const row = db.prepare("SELECT value FROM meta_kv WHERE key = 'index_epoch'").get();
  return Number(row?.value || 0);
}

export function bumpIndexEpoch() {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('index_epoch', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
  `).run();
}

export function linkMention(skillId, postId, note = "") {
  db.prepare(`
    INSERT INTO mentions (skill_id, post_id, note) VALUES (?, ?, ?)
    ON CONFLICT(skill_id, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE mentions.note END
  `).run(skillId, postId, note.slice(0, 500));
}

export function getMentionsForSkill(skillId) {
  return db.prepare(`
    SELECT m.note, p.id AS post_id, p.platform, p.title, p.url, p.author, p.score, p.created_at, p.content
    FROM mentions m JOIN posts p ON p.id = m.post_id
    WHERE m.skill_id = ?
    ORDER BY p.score DESC, p.created_at DESC
    LIMIT 20
  `).all(skillId);
}

export function addVote(skillId, kind, delta) {
  db.prepare(`
    INSERT INTO votes (skill_id, kind, count) VALUES (?, ?, MAX(0, ?))
    ON CONFLICT(skill_id, kind) DO UPDATE SET count = MAX(0, count + ?)
  `).run(skillId, kind, Math.max(0, delta), delta);
  bumpDataEpoch();
  return db.prepare("SELECT count FROM votes WHERE skill_id = ? AND kind = ?").get(skillId, kind)?.count || 0;
}

export function getVotesMap() {
  const map = {};
  for (const r of db.prepare("SELECT skill_id, kind, count FROM votes").all()) {
    map[r.skill_id] = map[r.skill_id] || { up: 0, save: 0 };
    map[r.skill_id][r.kind] = r.count;
  }
  return map;
}

export function toggleVote(skillId, kind, ipHash) {
  const exists = db.prepare("SELECT 1 AS x FROM vote_records WHERE ip_hash = ? AND skill_id = ? AND kind = ?").get(ipHash, skillId, kind);
  const delta = exists ? -1 : 1;
  if (exists) db.prepare("DELETE FROM vote_records WHERE ip_hash = ? AND skill_id = ? AND kind = ?").run(ipHash, skillId, kind);
  else db.prepare("INSERT INTO vote_records (ip_hash, skill_id, kind, created_at) VALUES (?, ?, ?, ?)").run(ipHash, skillId, kind, new Date().toISOString());
  const count = addVote(skillId, kind, delta);
  return { active: !exists, count };
}

export function getUserVotes(ipHash) {
  const map = {};
  for (const r of db.prepare("SELECT skill_id, kind FROM vote_records WHERE ip_hash = ?").all(ipHash)) {
    map[r.skill_id] = map[r.skill_id] || { up: 0, save: 0 };
    map[r.skill_id][r.kind] = 1;
  }
  return map;
}

export function consumeLlmBudget(lane, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  db.prepare("INSERT INTO llm_usage (day, calls) VALUES (?, 0) ON CONFLICT(day) DO NOTHING").run(day + ":" + lane);
  const info = db.prepare("UPDATE llm_usage SET calls = calls + 1 WHERE day = ? AND calls < ?").run(day + ":" + lane, maxCalls);
  return info.changes > 0;
}

export function consumeDailyQuota(scope, identity, maxCalls) {
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}:${scope}:${identity}`;
  db.prepare("INSERT INTO daily_counters (day_key, count) VALUES (?, 0) ON CONFLICT(day_key) DO NOTHING").run(key);
  const info = db.prepare("UPDATE daily_counters SET count = count + 1 WHERE day_key = ? AND count < ?").run(key, maxCalls);
  return info.changes > 0;
}

export function createRun() {
  const info = db.prepare("INSERT INTO runs (started_at, status, pid) VALUES (?, 'running', ?)").run(new Date().toISOString(), process.pid);
  return Number(info.lastInsertRowid);
}

export function appendRunLog(id, logs) {
  db.prepare("UPDATE runs SET log = ? WHERE id = ?").run(JSON.stringify(logs.slice(-200)), id);
}

export function getActiveExternalRun() {
  const row = db.prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id DESC LIMIT 1").get();
  if (!row || !isPidAlive(row.pid)) return null;
  return row;
}

export function finishRun(id, status, stats, logs) {
  db.prepare("UPDATE runs SET finished_at = ?, status = ?, stats = ?, log = ? WHERE id = ?")
    .run(new Date().toISOString(), status, JSON.stringify(stats), JSON.stringify(logs.slice(-200)), id);
}

export function getLastRun() {
  return db.prepare("SELECT * FROM runs ORDER BY id DESC LIMIT 1").get() || null;
}

export function getStats() {
  const skillCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL").get().c;
  const postCount = db.prepare("SELECT COUNT(*) AS c FROM posts").get().c;
  const mentionCount = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c;
  const byPlatform = {};
  for (const r of db.prepare(`
    SELECT p.platform, COUNT(DISTINCT m.skill_id) AS skills, COUNT(DISTINCT p.id) AS posts
    FROM mentions m JOIN posts p ON p.id = m.post_id
    GROUP BY p.platform
  `).all()) {
    byPlatform[r.platform] = { skills: r.skills, posts: r.posts };
  }
  const postPlatforms = {};
  for (const r of db.prepare("SELECT platform, COUNT(*) AS c FROM posts GROUP BY platform").all()) {
    postPlatforms[r.platform] = r.c;
  }
  const lastUpdated = db.prepare("SELECT MAX(updated_at) AS m FROM skills").get().m;
  return { skills: skillCount, posts: postCount, mentions: mentionCount, byPlatform, postPlatforms, lastUpdated };
}

let metricsCache = { at: 0, map: null, platforms: null };

export function getSkillSocialMetrics() {
  if (metricsCache.map && Date.now() - metricsCache.at < 30_000) return metricsCache;
  return rebuildSkillSocialMetrics();
}

let listCache = { key: "", at: 0, payload: null };
const CATEGORY_KEYS_LIST = ["dev", "writing", "office", "data", "design", "media", "research", "automation", "security", "learning"];

export function invalidateSkillCaches() {
  metricsCache = { at: 0, map: null, platforms: null };
  listCache = { key: "", at: 0, payload: null };
}

const SKILL_LIST_COLUMNS = "id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, stars, repo_desc, pushed_at, discovery, updated_at, capabilities_json, md_quality, availability, last_verified_at";

export function querySkillList(params = {}) {
  const category = String(params.category || "");
  const platform = String(params.platform || "");
  const runtime = String(params.runtime || "");
  const discovery = String(params.discovery || "");
  const sort = String(params.sort || "hot");
  const q = String(params.q || "").trim().toLowerCase().slice(0, 80);
  const minStars = Math.max(0, parseInt(params.minStars || "0", 10) || 0);
  const offset = Math.max(0, parseInt(params.offset || "0", 10) || 0);
  const limit = Math.min(60, Math.max(1, parseInt(params.limit || "30", 10) || 30));

  const cacheKey = JSON.stringify({ category, platform, runtime, discovery, sort, q, minStars, offset, limit, epoch: getDataEpoch() });
  if (listCache.key === cacheKey && Date.now() - listCache.at < 15_000) {
    return { ...listCache.payload, fromCache: true };
  }

  const social = getSkillSocialMetrics();
  const votes = getVotesMap();
  const sqlConds = ["s.duplicate_of IS NULL", "s.availability != 'deleted'"];
  const sqlArgs = [];
  if (category) { sqlConds.push("s.category = ?"); sqlArgs.push(category); }
  if (runtime) { sqlConds.push("s.runtime = ?"); sqlArgs.push(runtime); }
  if (discovery) { sqlConds.push("s.discovery = ?"); sqlArgs.push(discovery); }
  if (minStars) { sqlConds.push("s.stars >= ?"); sqlArgs.push(minStars); }
  if (platform) {
    sqlConds.push("EXISTS (SELECT 1 FROM mentions m JOIN posts p ON p.id = m.post_id WHERE m.skill_id = s.id AND p.platform = ?)");
    sqlArgs.push(platform);
  }
  if (q) {
    const tokens = q.split(/\s+/).filter(Boolean).slice(0, 8);
    for (const tok of tokens) {
      sqlConds.push("(LOWER(s.name) LIKE ? OR LOWER(s.summary) LIKE ? OR LOWER(s.repo) LIKE ? OR LOWER(s.tags) LIKE ?)");
      const like = `%${tok}%`;
      sqlArgs.push(like, like, like, like);
    }
  }
  const whereSql = sqlConds.join(" AND ");
  const total = db.prepare(`SELECT COUNT(*) AS c FROM skills s WHERE ${whereSql}`).get(...sqlArgs).c;

  // SQL-side pre-ordering narrows the candidate window before computing social/base scores;
  // full scoring only runs on the bounded candidate slice (or exact page for non-computed sorts).
  const needsComputedSort = sort === "hot" || sort === "mentions" || sort === "top";
  const sqlOrder = sort === "stars"
    ? "s.stars DESC, s.id"
    : (sort === "recent" ? "COALESCE(s.pushed_at, '') DESC, s.id" : "s.stars DESC, s.id");
  const poolLimit = needsComputedSort ? Math.min(2000, Math.max(800, offset + limit * 4)) : Math.min(2000, offset + limit + 80);
  const rows = db.prepare(`
    SELECT ${SKILL_LIST_COLUMNS} FROM skills s
    WHERE ${whereSql}
    ORDER BY ${sqlOrder}
    LIMIT ? OFFSET ?
  `).all(...sqlArgs, poolLimit, needsComputedSort ? 0 : offset);

  let items = rows.map((r) => {
    const s = social.map.get(r.id) || { mentionsCount: 0, platformCount: 0, authorCount: 0, engagement: 0 };
    const platforms = social.platforms.get(r.id) || [];
    const v = votes[r.id] || { up: 0, save: 0 };
    const qualityScores = {
      trust: computeTrustScore(r.stars, r.path),
      social: computeSocialScore({ ...s, votesUp: v.up }),
      maintain: computeMaintainScore(r.pushed_at),
      quality: r.md_quality || 0,
    };
    const baseScore = Math.round(qualityScores.trust * 0.25 + qualityScores.social * 0.35 + qualityScores.maintain * 0.2 + qualityScores.quality * 0.2);
    return rowToSkill(r, {
      mentionsCount: s.mentionsCount || 0,
      platforms,
      votes: v,
      qualityScores,
      baseScore,
    });
  });

  const voteUp = (s) => s.votes?.up || 0;
  if (sort === "stars") items.sort((a, b) => b.stars - a.stars || b.mentionsCount - a.mentionsCount);
  else if (sort === "mentions") items.sort((a, b) => b.mentionsCount - a.mentionsCount || voteUp(b) - voteUp(a) || b.stars - a.stars);
  else if (sort === "recent") items.sort((a, b) => String(b.pushedAt || "").localeCompare(String(a.pushedAt || "")));
  else if (sort === "top") items.sort((a, b) => voteUp(b) - voteUp(a) || b.stars - a.stars);
  else items.sort((a, b) => b.baseScore - a.baseScore || b.mentionsCount - a.mentionsCount || b.stars - a.stars);
  if (sort === "hot") {
    const out = [], deferred = [], counts = new Map();
    for (const item of items) {
      if (counts.get(item.repo) >= 4) { deferred.push(item); continue; }
      counts.set(item.repo, (counts.get(item.repo) || 0) + 1);
      out.push(item);
    }
    items = [...out, ...deferred];
  }

  // Facet counts from SQL for sidebar/category pills are derived from the full filtered base
  // only for tags on a bounded sample to keep response fast.
  const tagCounts = new Map();
  for (const s of items.slice(0, 120)) for (const t of s.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const tags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 28).map(([t, c]) => ({ tag: t, count: c }));

  const pageItems = needsComputedSort ? items.slice(offset, offset + limit) : items.slice(0, limit);
  const payload = { items: pageItems, total, tags, limit, offset };
  listCache = { key: cacheKey, at: Date.now(), payload };
  return payload;
}

export function listSkillsForSearch() {
  return db.prepare("SELECT * FROM skills WHERE duplicate_of IS NULL AND availability != 'deleted'").all();
}

function rebuildSkillSocialMetrics() {
  const map = new Map();
  for (const r of db.prepare(`
    SELECT m.skill_id AS skillId,
      COUNT(DISTINCT m.post_id) AS mentionsCount,
      COUNT(DISTINCT p.platform) AS platformCount,
      COUNT(DISTINCT p.author) AS authorCount,
      COUNT(DISTINCT CASE WHEN p.id NOT LIKE 'ghrepo:%' THEN p.author END) AS socialAuthors,
      COUNT(DISTINCT CASE WHEN p.id NOT LIKE 'ghrepo:%' THEN p.platform END) AS socialPlatforms,
      COALESCE(SUM(p.score), 0) AS engagement,
      COALESCE(SUM(CASE WHEN p.id NOT LIKE 'ghrepo:%' THEN COALESCE(p.score, 0) * 1.0 / sq.cnt ELSE 0 END), 0) AS weightedEngagement,
      COALESCE(SUM(1.0 / sq.cnt), 0) AS specificMentions,
      COALESCE(SUM(EXP(-(julianday('now') - julianday(COALESCE(p.created_at, p.fetched_at))) / 90.0)), 0) AS recencyWeight
    FROM mentions m JOIN posts p ON p.id = m.post_id
    JOIN (SELECT post_id, COUNT(DISTINCT skill_id) AS cnt FROM mentions GROUP BY post_id) sq ON sq.post_id = m.post_id
    GROUP BY m.skill_id
  `).all()) {
    map.set(r.skillId, r);
  }
  const platforms = new Map();
  for (const r of db.prepare("SELECT DISTINCT m.skill_id AS skillId, p.platform FROM mentions m JOIN posts p ON p.id = m.post_id").all()) {
    if (!platforms.has(r.skillId)) platforms.set(r.skillId, []);
    platforms.get(r.skillId).push(r.platform);
  }
  metricsCache = { at: Date.now(), map, platforms };
  return metricsCache;
}

export function getCachedSearch(cacheKey) {
  const row = db.prepare("SELECT result, expires_at FROM search_cache WHERE cache_key = ?").get(cacheKey);
  if (!row) return null;
  if (Date.now() > row.expires_at) {
    db.prepare("DELETE FROM search_cache WHERE cache_key = ?").run(cacheKey);
    return null;
  }
  try { return JSON.parse(row.result); } catch { return null; }
}

export function setCachedSearch(cacheKey, payload, ttlMs = 30 * 60 * 1000) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO search_cache (cache_key, result, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET result = excluded.result, expires_at = excluded.expires_at
  `).run(cacheKey, JSON.stringify(payload), now + ttlMs);
  db.prepare("DELETE FROM search_cache WHERE expires_at < ?").run(now);
}

const RECEIPT_STALE_MS = 10 * 60 * 1000;
const RECEIPT_AUTO_RELEASE_MS = 30 * 60 * 1000;
const RECEIPT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function settlePendingAsUnknown(receiptKey, now, note) {
  db.prepare(`
    UPDATE llm_receipt_attempts SET status = 'unknown', error_code = ?, finished_at = ?
    WHERE receipt_key = ? AND status = 'pending'
  `).run(note, now, receiptKey);
  db.prepare(`
    UPDATE llm_receipts SET status = 'unknown', error_code = ?, retryable = 0, updated_at = ?
    WHERE receipt_key = ? AND status = 'pending'
  `).run(note, now, receiptKey);
}

export function markStaleReceipts(now = Date.now()) {
  const stale = db.prepare("SELECT receipt_key FROM llm_receipts WHERE status = 'pending' AND updated_at < ?")
    .all(now - RECEIPT_STALE_MS);
  for (const r of stale) settlePendingAsUnknown(r.receipt_key, now, "stale_pending");
  return stale.length;
}

export function peekReceipt(receiptKey) {
  const r = db.prepare("SELECT * FROM llm_receipts WHERE receipt_key = ?").get(receiptKey);
  if (!r) return null;
  const now = Date.now();
  if (r.status === "received") return { kind: "received", content: r.content };
  if (r.status === "pending") {
    if (now - r.updated_at < RECEIPT_STALE_MS) return { kind: "inflight" };
    settlePendingAsUnknown(receiptKey, now, "stale_pending");
    return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
  }
  if (r.status === "unknown") {
    if (!r.auto_released && now - r.updated_at >= RECEIPT_AUTO_RELEASE_MS) {
      return { kind: "auto_release", attempts: r.attempts };
    }
    return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
  }
  return { kind: "retryable_error", retryable: !!r.retryable, code: r.error_code, autoReleased: !!r.auto_released };
}

export function reserveReceipt(receiptKey, lane, model, { allowRetry = true } = {}) {
  return inTransaction(() => {
    const now = Date.now();
    const r = db.prepare("SELECT * FROM llm_receipts WHERE receipt_key = ?").get(receiptKey);
    if (r) {
      if (r.status === "received") return { kind: "received", content: r.content };
      if (r.status === "pending") {
        if (now - r.updated_at < RECEIPT_STALE_MS) return { kind: "inflight" };
        settlePendingAsUnknown(receiptKey, now, "stale_pending");
        return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
      }
      if (r.status === "unknown") {
        const canAutoRelease = !r.auto_released && now - r.updated_at >= RECEIPT_AUTO_RELEASE_MS;
        if (!canAutoRelease) return { kind: "unknown", code: "RECEIPT_UNKNOWN" };
      } else if (!allowRetry) {
        return { kind: "retryable_error", code: r.error_code || "LLM_ERROR" };
      }
      const nextAttempt = (r.attempts || 0) + 1;
      const autoReleased = r.status === "unknown" ? 1 : (r.auto_released || 0);
      db.prepare(`
        UPDATE llm_receipts SET status = 'pending', error_code = '', retryable = 1, auto_released = ?,
          attempts = ?, updated_at = ? WHERE receipt_key = ?
      `).run(autoReleased, nextAttempt, now, receiptKey);
      db.prepare(`
        INSERT INTO llm_receipt_attempts (receipt_key, attempt, lane, model, status, started_at)
        VALUES (?, ?, ?, ?, 'pending', ?)
      `).run(receiptKey, nextAttempt, lane, model, now);
      return { kind: "send", attempt: nextAttempt, autoReleased };
    }
    db.prepare(`
      INSERT INTO llm_receipts (receipt_key, lane, model, status, attempts, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', 1, ?, ?)
    `).run(receiptKey, lane, model, now, now);
    db.prepare(`
      INSERT INTO llm_receipt_attempts (receipt_key, attempt, lane, model, status, started_at)
      VALUES (?, 1, ?, ?, 'pending', ?)
    `).run(receiptKey, lane, model, now);
    return { kind: "send", attempt: 1, autoReleased: false };
  }, { immediate: true });
}

export function settleReceiptDispatch(receiptKey, attempt, kind, { content = "", code = "", retryable = false } = {}) {
  const now = Date.now();
  inTransaction(() => {
    if (kind === "received") {
      db.prepare(`
        UPDATE llm_receipts SET status = 'received', content = ?, error_code = '', retryable = 1, updated_at = ?
        WHERE receipt_key = ?
      `).run(content, now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'received', finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(now, receiptKey, attempt);
    } else if (kind === "unknown") {
      db.prepare(`
        UPDATE llm_receipts SET status = 'unknown', error_code = ?, retryable = 0, updated_at = ?
        WHERE receipt_key = ?
      `).run(code || "TIMEOUT_UNKNOWN", now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'unknown', error_code = ?, finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(code || "TIMEOUT_UNKNOWN", now, receiptKey, attempt);
    } else {
      db.prepare(`
        UPDATE llm_receipts SET status = 'failed', error_code = ?, retryable = ?, updated_at = ?
        WHERE receipt_key = ?
      `).run(code || "LLM_ERROR", retryable ? 1 : 0, now, receiptKey);
      db.prepare(`
        UPDATE llm_receipt_attempts SET status = 'failed', error_code = ?, finished_at = ?
        WHERE receipt_key = ? AND attempt = ?
      `).run(code || "LLM_ERROR", now, receiptKey, attempt);
    }
    db.prepare("DELETE FROM llm_receipts WHERE updated_at < ?").run(now - RECEIPT_TTL_MS);
  });
}

export function rejectReceiptOutput(receiptKey, code = "UNUSABLE_OUTPUT") {
  const now = Date.now();
  db.prepare(`
    UPDATE llm_receipts SET status = 'failed', error_code = ?, retryable = 1, updated_at = ?
    WHERE receipt_key = ? AND status = 'received'
  `).run(code, now, receiptKey);
  db.prepare(`
    UPDATE llm_receipt_attempts SET status = 'unusable', error_code = ?
    WHERE receipt_key = ? AND status = 'received'
  `).run(code, receiptKey);
}

export function loadSkillIndexCache(epoch, schemaVersion) {
  return db.prepare("SELECT cache_key AS cacheKey, profile FROM skill_index WHERE epoch = ? AND schema_version = ?")
    .all(epoch, schemaVersion)
    .map((r) => ({ cacheKey: r.cacheKey, profile: JSON.parse(r.profile) }));
}

export function saveSkillIndexCache(epoch, schemaVersion, entries) {
  inTransaction(() => {
    db.prepare("DELETE FROM skill_index").run();
    const ins = db.prepare("INSERT INTO skill_index (cache_key, epoch, schema_version, profile, created_at) VALUES (?, ?, ?, ?, ?)");
    const now = Date.now();
    for (const e of entries) ins.run(e.cacheKey, epoch, schemaVersion, JSON.stringify(e.profile), now);
  });
}

export function rowToSkill(row, extra = {}) {
  const rawSummary = String(row.summary || "").trim();
  let summary = rawSummary.length >= 8 && !/^[>|]+$/.test(rawSummary) ? rawSummary : (row.repo_desc || row.name);
  const cjkCount = (summary.match(/[一-龥]/g) || []).length;
  if (cjkCount < 3 && rawSummary.length < 8) {
    const labelMap = { dev: "编程开发", writing: "写作翻译", office: "文档办公", data: "数据处理", design: "设计视觉", media: "音视频与图像", research: "检索研究", automation: "自动化集成", security: "安全与测试", learning: "学习辅助" };
    summary = `${labelMap[row.category] || "通用"}技能包（${row.name}），可在仓库 ${row.repo} 查看完整 SKILL.md 指令与脚本实现。`;
  }
  return {
    id: row.id,
    repo: row.repo,
    path: row.path,
    name: row.name,
    summary,
    category: row.category,
    tags: JSON.parse(row.tags || "[]"),
    needs: JSON.parse(row.needs || "[]"),
    installCmd: row.install_cmd,
    clients: JSON.parse(row.clients || "[]"),
    deps: JSON.parse(row.deps || "[]"),
    security: redactPersonalInfo(row.security || ""),
    runtime: row.runtime,
    stars: row.stars,
    repoDesc: row.repo_desc,
    pushedAt: row.pushed_at,
    discovery: row.discovery,
    updatedAt: row.updated_at,
    availability: row.availability || "active",
    lastVerifiedAt: row.last_verified_at || null,
    capabilities: parseCapabilitiesField(row),
    githubUrl: `https://github.com/${row.repo}${row.path !== "SKILL.md" ? "/tree/HEAD/" + row.path.replace(/\/SKILL\.md$/i, "") : ""}`,
    ...extra,
  };
}

function parseCapabilitiesField(row) {
  if (row.capabilities_json) {
    try { return redactDeep(JSON.parse(row.capabilities_json)); } catch {}
  }
  let deps = [];
  try { deps = JSON.parse(row.deps || "[]"); } catch {}
  return extractCapabilities(row.skill_md || "", deps, row.security || "");
}

export default db;
