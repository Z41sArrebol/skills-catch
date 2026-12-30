import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT } from "./env.mjs";

const dataDir = path.join(ROOT, "data");
fs.mkdirSync(dataDir, { recursive: true });

const db = new DatabaseSync(path.join(dataDir, "skills.db"));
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

CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
  skill_id UNINDEXED, name, summary, category, tags, needs, skill_md, repo
);
`);

try {
  db.exec("ALTER TABLE runs ADD COLUMN pid INTEGER");
} catch {}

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
      db.prepare("UPDATE runs SET status = 'interrupted', finished_at = COALESCE(finished_at, ?) WHERE id = ?")
        .run(new Date().toISOString(), r.id);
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
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO skills (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, skill_md, stars, repo_desc, pushed_at, discovery, duplicate_of, updated_at)
    VALUES (@id, @repo, @path, @name, @summary, @category, @tags, @needs, @install_cmd, @clients, @deps, @security, @runtime, @skill_md, @stars, @repo_desc, @pushed_at, @discovery, @duplicate_of, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      summary = excluded.summary, category = excluded.category, tags = excluded.tags, needs = excluded.needs,
      install_cmd = excluded.install_cmd, clients = excluded.clients, deps = excluded.deps,
      security = excluded.security, runtime = excluded.runtime, skill_md = excluded.skill_md,
      stars = excluded.stars, repo_desc = excluded.repo_desc, pushed_at = excluded.pushed_at,
      duplicate_of = excluded.duplicate_of, updated_at = excluded.updated_at
  `).run({
    ...s,
    tags: JSON.stringify(s.tags || []),
    needs: JSON.stringify(s.needs || []),
    clients: JSON.stringify(s.clients || []),
    deps: JSON.stringify(s.deps || []),
    duplicate_of: s.duplicate_of || null,
    updated_at: now,
  });

  db.prepare("DELETE FROM skills_fts WHERE skill_id = ?").run(s.id);
  db.prepare("INSERT INTO skills_fts (skill_id, name, summary, category, tags, needs, skill_md, repo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(s.id, s.name, s.summary || "", s.category || "", (s.tags || []).join(" "), (s.needs || []).join(" "), (s.skill_md || "").slice(0, 8000), s.repo);
}

export function updateDuplicateOf(id, targetId) {
  db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?").run(targetId, id);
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

export function rowToSkill(row, extra = {}) {
  const rawSummary = String(row.summary || "").trim();
  let summary = rawSummary.length >= 8 && !/^[>|]+$/.test(rawSummary) ? rawSummary : (row.repo_desc || row.name);
  const cjkCount = (summary.match(/[一-龥]/g) || []).length;
  if (cjkCount < 3) {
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
    security: row.security,
    runtime: row.runtime,
    stars: row.stars,
    repoDesc: row.repo_desc,
    pushedAt: row.pushed_at,
    discovery: row.discovery,
    updatedAt: row.updated_at,
    githubUrl: `https://github.com/${row.repo}${row.path !== "SKILL.md" ? "/tree/HEAD/" + row.path.replace(/\/SKILL\.md$/i, "") : ""}`,
    ...extra,
  };
}

export default db;
