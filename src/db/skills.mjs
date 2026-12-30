import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore } from "../scoring.mjs";
import { extractCapabilities, redactPersonalInfo, redactDeep, CAPABILITIES_VERSION } from "../capabilities.mjs";

export function safeParseArr(v) {
  if (Array.isArray(v)) return v;
  try { const x = JSON.parse(v || "[]"); return Array.isArray(x) ? x : []; } catch { return []; }
}

export function bumpDataEpoch() {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('list_epoch', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
  `).run();
}

export function getDataEpoch() {
  return Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'list_epoch'").get()?.value || 0);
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

export function upsertPostToTable(table, runId, p) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO ${table} (run_id, id, platform, title, url, author, content, score, created_at, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, id) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      content = excluded.content,
      score = excluded.score,
      fetched_at = excluded.fetched_at
  `).run(runId, p.id, p.platform, p.title || "", p.url, p.author || "", (p.content || "").slice(0, 30000), p.score || 0, p.created_at || null, now);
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
  upsertSkillRow("skills", s);
}

export function upsertSkillRow(table, s) {
  const now = new Date().toISOString();
  const toArr = (v) => Array.isArray(v) ? v : safeParseArr(v);
  const caps = s.capabilities_json || JSON.stringify(extractCapabilities(s.skill_md, toArr(s.deps), s.security));
  const mdQuality = s.md_quality || computeQualityScore({ ...s, tags: JSON.stringify(toArr(s.tags)), needs: JSON.stringify(toArr(s.needs)), deps: JSON.stringify(toArr(s.deps)), skill_md: s.skill_md || "" });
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
    tags: JSON.stringify(toArr(s.tags)),
    needs: JSON.stringify(toArr(s.needs)),
    clients: JSON.stringify(toArr(s.clients)),
    deps: JSON.stringify(toArr(s.deps)),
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

export function updateDuplicateOf(id, targetId) {
  db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?").run(targetId, id);
  bumpIndexEpoch();
  bumpDataEpoch();
}

export function linkMention(skillId, postId, note = "") {
  db.prepare(`
    INSERT INTO mentions (skill_id, post_id, note) VALUES (?, ?, ?)
    ON CONFLICT(skill_id, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE mentions.note END
  `).run(skillId, postId, String(note || "").slice(0, 500));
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
let listCache = { key: "", at: 0, payload: null };

export function getSkillSocialMetrics() {
  if (metricsCache.map && Date.now() - metricsCache.at < 30_000) return metricsCache;
  return rebuildSkillSocialMetrics();
}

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
      sqlConds.push("(LOWER(s.name) LIKE ? OR LOWER(s.summary) LIKE ? OR LOWER(s.repo) LIKE ? OR LOWER(s.tags) LIKE ? OR LOWER(s.skill_md) LIKE ?)");
      const like = `%${tok}%`;
      for (let i = 0; i < 5; i++) sqlArgs.push(like);
    }
  }
  const whereSql = sqlConds.join(" AND ");
  const total = db.prepare(`SELECT COUNT(*) AS c FROM skills s WHERE ${whereSql}`).get(...sqlArgs).c;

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
    try {
      const parsed = JSON.parse(row.capabilities_json);
      if (parsed?.v === CAPABILITIES_VERSION) return redactDeep(parsed);
    } catch {}
  }
  let deps = [];
  try { deps = JSON.parse(row.deps || "[]"); } catch {}
  return extractCapabilities(row.skill_md || "", deps, row.security || "");
}
