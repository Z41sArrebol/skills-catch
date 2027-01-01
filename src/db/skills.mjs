import crypto from "node:crypto";
import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore } from "../scoring.mjs";
import { extractCapabilities, extractReferencedAssets, redactPersonalInfo, redactDeep, CAPABILITIES_VERSION } from "../capabilities.mjs";
import {
  computeVerificationState, buildFieldEvidence, extractIoExample,
  buildCanonicalInstallCmd, extractOriginalInstallCommand, VERIFICATION_STATES,
} from "../trust-model.mjs";
import { summarizeRiskScan, normalizeStoredRiskScan, RISK_LEVEL_META, RISK_SCAN_VERSION } from "../risk-scan.mjs";
import { tweetCreatedAt } from "../crawlers/common.mjs";

function safeJson(str, fallback) {
  try { return JSON.parse(str || "") ?? fallback; } catch { return fallback; }
}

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

export function bumpHistoryEpoch() {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('history_epoch', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
  `).run();
}

function postContentHash(p) {
  return crypto.createHash("sha1").update(String(p.title || "") + "\n" + String(p.content || "")).digest("hex").slice(0, 16);
}

export function upsertPost(p) {
  const createdAt = p.platform === "x" ? tweetCreatedAt(p.id, p.created_at) : (p.created_at || null);
  const contentHash = postContentHash(p);
  db.prepare(`
    INSERT INTO posts (id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, processed, source_key, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      content = excluded.content,
      score = excluded.score,
      stars = COALESCE(excluded.stars, posts.stars),
      likes = COALESCE(excluded.likes, posts.likes),
      comments = COALESCE(excluded.comments, posts.comments),
      created_at = COALESCE(excluded.created_at, posts.created_at),
      fetched_at = excluded.fetched_at,
      source_key = COALESCE(NULLIF(excluded.source_key, ''), posts.source_key),
      content_hash = excluded.content_hash,
      processed = CASE WHEN posts.processed = 0 OR excluded.content_hash != COALESCE(posts.processed_hash, '') THEN 0 ELSE 1 END
  `).run(
    p.id, p.platform, String(p.title || "").slice(0, 300), p.url, String(p.author || "").slice(0, 64),
    String(p.content || "").slice(0, 14000), p.score || 0,
    p.stars ?? null, p.likes ?? null, p.comments ?? null,
    createdAt, new Date().toISOString(), String(p.sourceKey || p.source_key || ""), String(contentHash),
  );
}

export function upsertPostToTable(table, runId, p) {
  const now = new Date().toISOString();
  const createdAt = p.platform === "x" ? tweetCreatedAt(p.id, p.created_at) : (p.created_at || null);
  const contentHash = postContentHash(p);
  db.prepare(`
    INSERT INTO ${table} (run_id, id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, source_key, content_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, id) DO UPDATE SET
      title = excluded.title,
      author = excluded.author,
      content = excluded.content,
      score = excluded.score,
      stars = COALESCE(excluded.stars, ${table}.stars),
      likes = COALESCE(excluded.likes, ${table}.likes),
      comments = COALESCE(excluded.comments, ${table}.comments),
      created_at = COALESCE(excluded.created_at, ${table}.created_at),
      fetched_at = excluded.fetched_at,
      source_key = COALESCE(NULLIF(excluded.source_key, ''), ${table}.source_key),
      content_hash = excluded.content_hash
  `).run(
    runId, p.id, p.platform, String(p.title || "").slice(0, 300), p.url, String(p.author || "").slice(0, 64),
    String(p.content || "").slice(0, 14000), p.score || 0,
    p.stars ?? null, p.likes ?? null, p.comments ?? null,
    createdAt, now, String(p.sourceKey || p.source_key || ""), String(contentHash),
  );
}

export function getUnprocessedPosts(limit = 500) {
  return db.prepare("SELECT * FROM posts WHERE processed = 0 ORDER BY fetched_at DESC LIMIT ?").all(limit);
}

export function getAllPosts(limit = 1000) {
  return db.prepare("SELECT * FROM posts ORDER BY created_at DESC LIMIT ?").all(limit);
}

export function markPostsProcessed(ids) {
  const stmt = db.prepare("UPDATE posts SET processed = 1, processed_hash = COALESCE(NULLIF(content_hash, ''), processed_hash) WHERE id = ?");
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

export function computeInitialTrustFields(s, caps) {
  const skillMd = s.skill_md || "";
  const repo = String(s.repo || "").toLowerCase();
  const installCmd = s.install_cmd || extractOriginalInstallCommand(skillMd, repo)?.cmd || buildCanonicalInstallCmd(repo, s.path, skillMd);
  const riskObj = normalizeStoredRiskScan(s.risk_json ? safeJson(s.risk_json, null) : null);
  const risk = riskObj?.v === RISK_SCAN_VERSION
    ? riskObj
    : summarizeRiskScan({
        skillMd,
        skillPath: s.path || "SKILL.md",
        externalPackages: caps?.externalPackages || extractReferencedAssets(skillMd).externalPackages,
        repoReachable: s.availability !== "repo_missing" && s.availability !== "deleted",
      });
  const rowForState = {
    ...s, repo, install_cmd: installCmd,
    deps: Array.isArray(s.deps) ? JSON.stringify(s.deps) : (s.deps || "[]"),
    tags: Array.isArray(s.tags) ? JSON.stringify(s.tags) : (s.tags || "[]"),
    clients: Array.isArray(s.clients) ? JSON.stringify(s.clients) : (s.clients || "[]"),
  };
  const stateInfo = computeVerificationState(rowForState, { openCounts: s.open_counts || { invalid: 0, risk: 0 } });
  return {
    install_cmd: installCmd,
    install_origin: s.install_origin || stateInfo.installOrigin,
    verification_state: s.verification_state && s.verification_state !== "discovered" ? s.verification_state : stateInfo.state,
    risk_level: risk.level,
    risk_json: JSON.stringify(risk),
    field_evidence_json: s.field_evidence_json || JSON.stringify(buildFieldEvidence({ ...s, skill_md: skillMd })),
    io_example_json: s.io_example_json || JSON.stringify(extractIoExample({ ...s, skill_md: skillMd, name: s.name || "" }, caps)),
  };
}

export function backfillInitialTrustFields({ forceRisk = false } = {}) {
  const rows = forceRisk
    ? db.prepare("SELECT * FROM skills").all()
    : db.prepare("SELECT * FROM skills WHERE risk_json = '' OR CAST(COALESCE(json_extract(risk_json, '$.v'), 0) AS INTEGER) != ? OR io_example_json = '' OR field_evidence_json = '' OR verification_state = '' OR verification_state = 'discovered' OR install_origin = ''").all(RISK_SCAN_VERSION);
  const upd = db.prepare(`
    UPDATE skills SET
      risk_level = @risk_level, risk_json = @risk_json,
      verification_state = @verification_state, install_origin = @install_origin,
      field_evidence_json = @field_evidence_json, io_example_json = @io_example_json
    WHERE id = @id
  `);
  let updated = 0;
  inTransaction(() => {
    for (const row of rows) {
      let caps = null;
      try { caps = row.capabilities_json ? JSON.parse(row.capabilities_json) : null; } catch {}
      const rawRisk = safeJson(row.risk_json, null);
      const needsRisk = forceRisk || !rawRisk || rawRisk.v !== RISK_SCAN_VERSION || row.risk_level === "unaudited";
      const needsOther = !row.verification_state || row.verification_state === "discovered" || !row.risk_json || !row.io_example_json;
      if (!needsRisk && !needsOther) continue;
      const trust = computeInitialTrustFields({ ...row, risk_json: needsRisk ? "" : row.risk_json, verification_state: "" }, caps || {});
      upd.run({
        id: row.id,
        risk_level: trust.risk_level,
        risk_json: trust.risk_json,
        verification_state: trust.verification_state,
        install_origin: trust.install_origin,
        field_evidence_json: row.field_evidence_json || trust.field_evidence_json,
        io_example_json: row.io_example_json || trust.io_example_json,
      });
      updated++;
    }
  });
  if (updated) {
    bumpDataEpoch();
    invalidateSkillCaches();
  }
  return { updated };
}

export function upsertSkillRow(table, s) {
  const now = new Date().toISOString();
  const toArr = (v) => Array.isArray(v) ? v : safeParseArr(v);
  const caps = s.capabilities_json || JSON.stringify(extractCapabilities(s.skill_md, toArr(s.deps), s.security));
  const parsedCaps = safeJson(caps, {});
  const mdQuality = s.md_quality || computeQualityScore({ ...s, tags: JSON.stringify(toArr(s.tags)), needs: JSON.stringify(toArr(s.needs)), deps: JSON.stringify(toArr(s.deps)), skill_md: s.skill_md || "" });
  const availability = s.availability || "active";
  const lastVerifiedAt = s.last_verified_at || now;
  const targetTable = table === "skills_stage" ? "skills_stage" : "skills";
  const trust = computeInitialTrustFields(s, parsedCaps);
  db.prepare(`
    INSERT INTO ${targetTable} (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, skill_md, stars, repo_desc, pushed_at, discovery, duplicate_of, updated_at, capabilities_json, md_quality, availability, last_verified_at, verification_state, repo_verified_at, install_verified_at, install_last_status, install_last_message, install_verify_json, install_origin, risk_level, risk_json, field_evidence_json, io_example_json, author_name, license_spdx, license_url, commit_sha, repo_fork, repo_archived, claim_status, takedown_status${table === "skills_stage" ? ", run_id" : ""})
    VALUES (@id, @repo, @path, @name, @summary, @category, @tags, @needs, @install_cmd, @clients, @deps, @security, @runtime, @skill_md, @stars, @repo_desc, @pushed_at, @discovery, @duplicate_of, @updated_at, @capabilities_json, @md_quality, @availability, @last_verified_at, @verification_state, @repo_verified_at, @install_verified_at, @install_last_status, @install_last_message, @install_verify_json, @install_origin, @risk_level, @risk_json, @field_evidence_json, @io_example_json, @author_name, @license_spdx, @license_url, @commit_sha, @repo_fork, @repo_archived, @claim_status, @takedown_status${table === "skills_stage" ? ", @run_id" : ""})
    ON CONFLICT(${table === "skills_stage" ? "run_id, id" : "id"}) DO UPDATE SET
      summary = excluded.summary, category = excluded.category, tags = excluded.tags, needs = excluded.needs,
      install_cmd = excluded.install_cmd, clients = excluded.clients, deps = excluded.deps,
      security = excluded.security, runtime = excluded.runtime, skill_md = excluded.skill_md,
      stars = excluded.stars, repo_desc = excluded.repo_desc, pushed_at = excluded.pushed_at,
      duplicate_of = excluded.duplicate_of, updated_at = excluded.updated_at,
      capabilities_json = excluded.capabilities_json, md_quality = excluded.md_quality,
      availability = excluded.availability, last_verified_at = excluded.last_verified_at,
      verification_state = excluded.verification_state,
      install_origin = excluded.install_origin,
      risk_level = CASE WHEN COALESCE(json_extract(${targetTable}.risk_json, '$.scriptScan.repoFilesScanned'), 0) > 0 AND COALESCE(json_extract(excluded.risk_json, '$.scriptScan.repoFilesScanned'), 0) = 0 THEN ${targetTable}.risk_level ELSE excluded.risk_level END,
      risk_json = CASE WHEN COALESCE(json_extract(${targetTable}.risk_json, '$.scriptScan.repoFilesScanned'), 0) > 0 AND COALESCE(json_extract(excluded.risk_json, '$.scriptScan.repoFilesScanned'), 0) = 0 THEN ${targetTable}.risk_json WHEN excluded.risk_json != '' THEN excluded.risk_json ELSE ${targetTable}.risk_json END,
      field_evidence_json = CASE WHEN excluded.field_evidence_json != '' THEN excluded.field_evidence_json ELSE ${targetTable}.field_evidence_json END,
      io_example_json = CASE WHEN excluded.io_example_json != '' THEN excluded.io_example_json ELSE ${targetTable}.io_example_json END,
      author_name = CASE WHEN excluded.author_name != '' THEN excluded.author_name ELSE ${targetTable}.author_name END,
      license_spdx = CASE WHEN excluded.license_spdx != '' THEN excluded.license_spdx ELSE ${targetTable}.license_spdx END,
      license_url = CASE WHEN excluded.license_url != '' THEN excluded.license_url ELSE ${targetTable}.license_url END,
      commit_sha = CASE WHEN excluded.commit_sha != '' THEN excluded.commit_sha ELSE ${targetTable}.commit_sha END,
      repo_verified_at = COALESCE(${targetTable}.repo_verified_at, excluded.repo_verified_at),
      install_verified_at = COALESCE(${targetTable}.install_verified_at, excluded.install_verified_at),
      install_verify_json = CASE WHEN ${targetTable}.install_verify_json != '' THEN ${targetTable}.install_verify_json ELSE excluded.install_verify_json END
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
    verification_state: trust.verification_state,
    repo_verified_at: s.repo_verified_at || null,
    install_verified_at: s.install_verified_at || null,
    install_last_status: s.install_last_status || "",
    install_last_message: s.install_last_message || "",
    install_verify_json: s.install_verify_json || "",
    install_origin: trust.install_origin || "",
    risk_level: trust.risk_level,
    risk_json: trust.risk_json,
    field_evidence_json: trust.field_evidence_json,
    io_example_json: trust.io_example_json,
    author_name: s.author_name || "",
    license_spdx: s.license_spdx || "",
    license_url: s.license_url || "",
    commit_sha: s.commit_sha || "",
    repo_fork: s.repo_fork ? 1 : 0,
    repo_archived: s.repo_archived ? 1 : 0,
    claim_status: s.claim_status || "unclaimed",
    takedown_status: s.takedown_status || "none",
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
    SELECT m.note, p.id AS post_id, p.platform, p.title, p.url, p.author, p.score, p.likes, p.comments, p.created_at, p.content, 'specific' AS scope
    FROM mentions m JOIN posts p ON p.id = m.post_id
    WHERE m.skill_id = ?
    UNION
    SELECT rm.note, p.id AS post_id, p.platform, p.title, p.url, p.author, p.score, p.likes, p.comments, p.created_at, p.content, 'repo' AS scope
    FROM repo_mentions rm
    JOIN skills s ON LOWER(s.repo) = LOWER(rm.repo) AND s.id = ?
    JOIN posts p ON p.id = rm.post_id
    WHERE NOT EXISTS (SELECT 1 FROM mentions m2 WHERE m2.skill_id = ? AND m2.post_id = p.id)
    ORDER BY score DESC, created_at DESC
    LIMIT 30
  `).all(skillId, skillId, skillId);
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
  const hashes = (Array.isArray(ipHash) ? ipHash : [ipHash]).filter(Boolean);
  const placeholders = hashes.map(() => "?").join(",");
  const exists = hashes.length
    ? db.prepare("SELECT 1 AS x FROM vote_records WHERE ip_hash IN (" + placeholders + ") AND skill_id = ? AND kind = ? LIMIT 1").get(...hashes, skillId, kind)
    : null;
  const delta = exists ? -1 : 1;
  const now = new Date().toISOString();
  if (exists) {
    db.prepare("DELETE FROM vote_records WHERE ip_hash IN (" + placeholders + ") AND skill_id = ? AND kind = ?").run(...hashes, skillId, kind);
  } else if (hashes.length) {
    db.prepare("INSERT OR IGNORE INTO vote_records (ip_hash, skill_id, kind, created_at) VALUES (?, ?, ?, ?)").run(hashes[0], skillId, kind, now);
  }
  const count = addVote(skillId, kind, delta);
  bumpIndexEpoch();
  return { active: !exists, count };
}

export function getUserVotes(ipHash) {
  const map = {};
  const hashes = (Array.isArray(ipHash) ? ipHash : [ipHash]).filter(Boolean);
  if (!hashes.length) return map;
  const rows = db.prepare("SELECT skill_id, kind FROM vote_records WHERE ip_hash IN (" + hashes.map(() => "?").join(",") + ")").all(...hashes);
  for (const r of rows) {
    map[r.skill_id] = map[r.skill_id] || { up: 0, save: 0 };
    map[r.skill_id][r.kind] = 1;
  }
  return map;
}

export function getStats() {
  const skillCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL").get().c;
  const postCount = db.prepare("SELECT COUNT(*) AS c FROM posts").get().c;
  const mentionCount = db.prepare("SELECT COUNT(*) AS c FROM mentions").get().c
    + db.prepare("SELECT COUNT(*) AS c FROM repo_mentions").get().c;
  const byPlatform = {};
  for (const r of db.prepare(`
    SELECT platform, COUNT(DISTINCT skillId) AS skills, COUNT(DISTINCT postId) AS posts
    FROM (
      SELECT p.platform AS platform, m.skill_id AS skillId, p.id AS postId
      FROM mentions m JOIN posts p ON p.id = m.post_id
      WHERE p.id NOT LIKE 'ghrepo:%'
    )
    GROUP BY platform
  `).all()) {
    byPlatform[r.platform] = { skills: r.skills, posts: r.posts };
  }
  const repoByPlatform = {};
  for (const r of db.prepare(`
    SELECT p.platform AS platform, COUNT(DISTINCT LOWER(rm.repo)) AS repos
    FROM repo_mentions rm JOIN posts p ON p.id = rm.post_id
    WHERE p.id NOT LIKE 'ghrepo:%'
    GROUP BY p.platform
  `).all()) {
    repoByPlatform[r.platform] = Number(r.repos || 0);
  }
  for (const [plat, repos] of Object.entries(repoByPlatform)) {
    if (!byPlatform[plat]) byPlatform[plat] = { skills: 0, posts: 0 };
    byPlatform[plat].repoMentions = repos;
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

const SKILL_LIST_COLUMNS = "id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, skill_md, stars, repo_desc, pushed_at, discovery, updated_at, capabilities_json, md_quality, availability, last_verified_at, verification_state, repo_verified_at, install_verified_at, install_last_status, install_last_message, install_origin, risk_level, risk_json, license_spdx, repo_archived, takedown_status, claim_status";

export function getOpenReportCountsMap() {
  const map = new Map();
  for (const r of db.prepare("SELECT skill_id, kind, COUNT(*) + 2 * SUM(CASE WHEN status = 'triaged' THEN 1 ELSE 0 END) AS c FROM skill_reports WHERE status IN ('open', 'triaged') GROUP BY skill_id, kind").all()) {
    if (!map.has(r.skill_id)) map.set(r.skill_id, { invalid: 0, risk: 0 });
    const entry = map.get(r.skill_id);
    if (r.kind === "broken") entry.invalid += r.c;
    if (r.kind === "risk") entry.risk += r.c;
  }
  return map;
}

export function getOpenReportCountsForSkill(skillId) {
  const out = { invalid: 0, risk: 0 };
  for (const r of db.prepare("SELECT kind, COUNT(*) + 2 * SUM(CASE WHEN status = 'triaged' THEN 1 ELSE 0 END) AS c FROM skill_reports WHERE skill_id = ? AND status IN ('open', 'triaged') GROUP BY kind").all(skillId)) {
    if (r.kind === "broken") out.invalid = r.c;
    if (r.kind === "risk") out.risk = r.c;
  }
  return out;
}

export function refreshSkillVerificationState(id, { persist = true } = {}) {
  const row = db.prepare("SELECT * FROM skills WHERE id = ?").get(id);
  if (!row) return null;
  const openCounts = persist ? getOpenReportCountsForSkill(id) : (getOpenReportCountsMap().get(id) || { invalid: 0, risk: 0 });
  const info = computeVerificationState(row, { openCounts });
  if (persist && (row.verification_state !== info.state || row.install_origin !== info.installOrigin)) {
    db.prepare("UPDATE skills SET verification_state = ?, install_origin = ? WHERE id = ?").run(info.state, info.installOrigin, id);
    // Only bump the search index epoch when search-visible trust flags change.
    const affectsSearch = row.verification_state !== info.state;
    bumpDataEpoch();
    if (affectsSearch) bumpIndexEpoch();
    invalidateSkillCaches();
  }
  return info;
}

export function refreshAllVerificationStates() {
  const openMap = getOpenReportCountsMap();
  const rows = db.prepare("SELECT * FROM skills").all();
  const upd = db.prepare("UPDATE skills SET verification_state = ?, install_origin = ? WHERE id = ?");
  let changed = 0;
  inTransaction(() => {
    for (const r of rows) {
      const info = computeVerificationState(r, { openCounts: openMap.get(r.id) || { invalid: 0, risk: 0 } });
      if (info.state !== r.verification_state || info.installOrigin !== r.install_origin) {
        upd.run(info.state, info.installOrigin, r.id);
        changed++;
      }
    }
  });
  if (changed) {
    bumpDataEpoch();
    bumpIndexEpoch();
    invalidateSkillCaches();
  }
  return { checked: rows.length, changed };
}

export function recordAdminAudit({ requestId = "", actor = "", action = "", target = "", detail = {}, ipHash = "", result = "ok" }) {
  const safeDetail = JSON.parse(JSON.stringify(detail || {}, (k, v) => {
    if (/key|token|secret|authorization|password/i.test(k)) return "[redacted]";
    return typeof v === "string" ? v.slice(0, 500) : v;
  }));
  const info = db.prepare(`
    INSERT INTO admin_audit (request_id, actor, action, target, detail_json, ip_hash, result, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(requestId).slice(0, 64), String(actor).slice(0, 32), String(action).slice(0, 64),
    String(target).slice(0, 120), JSON.stringify(safeDetail).slice(0, 2000),
    String(ipHash).slice(0, 64), String(result).slice(0, 32), new Date().toISOString(),
  );
  return Number(info.lastInsertRowid);
}

export function lightTrustFields(row, openCounts) {
  const v = computeVerificationState(row, openCounts ? { openCounts } : {});
  const rMeta = RISK_LEVEL_META[row.risk_level] || RISK_LEVEL_META.unaudited;
  return {
    verification: { state: v.state, label: v.label, short: v.short, tone: v.tone, desc: v.desc },
    installVerified: v.state === "install_verified",
    installChecked: v.installChecked?.ok || false,
    installOrigin: v.installOrigin,
    installOriginLabel: v.installOriginLabel,
    riskLevel: row.risk_level || "unaudited",
    riskLabel: rMeta.label,
    riskTone: rMeta.tone,
    license: row.license_spdx || "",
  };
}

export function querySkillList(params = {}) {
  const category = String(params.category || "");
  const platform = String(params.platform || "");
  const runtime = String(params.runtime || "");
  const discovery = String(params.discovery || "");
  const verification = String(params.verification || "");
  const risk = String(params.risk || "");
  const repo = String(params.repo || "").trim().slice(0, 100).toLowerCase();
  const sort = String(params.sort || "hot");
  const q = String(params.q || "").trim().toLowerCase().slice(0, 80);
  const minStars = Math.max(0, parseInt(params.minStars || "0", 10) || 0);
  const maxOffset = Math.max(500, Number(process.env.SEARCH_MAX_OFFSET || 5000));
  const offset = Math.min(maxOffset, Math.max(0, parseInt(params.offset || "0", 10) || 0));
  const limit = Math.min(60, Math.max(1, parseInt(params.limit || "30", 10) || 30));

  const cacheKey = JSON.stringify({ category, platform, runtime, discovery, verification, risk, repo, sort, q, minStars, offset, limit, epoch: getDataEpoch() });
  if (listCache.key === cacheKey && Date.now() - listCache.at < 15_000) {
    return { ...listCache.payload, fromCache: true };
  }

  const social = getSkillSocialMetrics();
  const votes = getVotesMap();
  const sqlConds = ["s.duplicate_of IS NULL", "s.availability NOT IN ('deleted', 'repo_missing')", "s.takedown_status != 'removed'"];
  const sqlArgs = [];
  if (category) { sqlConds.push("s.category = ?"); sqlArgs.push(category); }
  if (repo) { sqlConds.push("LOWER(s.repo) = ?"); sqlArgs.push(repo); }
  if (runtime) { sqlConds.push("s.runtime = ?"); sqlArgs.push(runtime); }
  if (discovery) { sqlConds.push("s.discovery = ?"); sqlArgs.push(discovery); }
  if (risk && RISK_LEVEL_META[risk]) { sqlConds.push("s.risk_level = ?"); sqlArgs.push(risk); }
  if (verification === "install_verified") sqlConds.push("s.install_verified_at IS NOT NULL AND s.install_last_status != 'failed'");
  else if (verification === "install_checked") sqlConds.push("s.verification_state = 'install_checked'");
  else if (verification === "verified_only") sqlConds.push("s.verification_state NOT IN ('needs_review', 'stale', 'deleted', 'discovered')");
  else if (verification === "needs_review") sqlConds.push("s.verification_state IN ('needs_review', 'stale')");
  if (minStars) { sqlConds.push("s.stars >= ?"); sqlArgs.push(minStars); }
  if (platform) {
    sqlConds.push(`(
      EXISTS (SELECT 1 FROM mentions m JOIN posts p ON p.id = m.post_id WHERE m.skill_id = s.id AND p.platform = ? AND p.id NOT LIKE 'ghrepo:%')
    )`);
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

  const needsComputedSort = sort === "hot" || sort === "mentions" || sort === "top" || sort === "verified";
  const riskTierSql = "CASE WHEN s.risk_level = 'high' OR s.verification_state IN ('needs_review', 'deleted') THEN 1 ELSE 0 END";
  const sqlOrder = `${riskTierSql} ASC, ` + (sort === "stars"
    ? "s.stars DESC, s.id"
    : (sort === "recent" ? "COALESCE(s.pushed_at, '') DESC, s.id" : "s.stars DESC, s.id"));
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
  if (sort === "verified") items.sort((a, b) => (b.installVerified ? 1 : 0) - (a.installVerified ? 1 : 0) || b.baseScore - a.baseScore || b.stars - a.stars);
  else if (sort === "stars") items.sort((a, b) => b.stars - a.stars || b.mentionsCount - a.mentionsCount);
  else if (sort === "mentions") items.sort((a, b) => b.mentionsCount - a.mentionsCount || voteUp(b) - voteUp(a) || b.stars - a.stars);
  else if (sort === "recent") items.sort((a, b) => String(b.pushedAt || "").localeCompare(String(a.pushedAt || "")));
  else if (sort === "top") items.sort((a, b) => voteUp(b) - voteUp(a) || b.stars - a.stars);
  else items.sort((a, b) => b.baseScore - a.baseScore || b.mentionsCount - a.mentionsCount || b.stars - a.stars);
  const trustTierOf = (s) => (s.riskLevel === "high" || ["needs_review", "deleted"].includes(s.verification?.state) ? 1 : 0);
  items.sort((a, b) => trustTierOf(a) - trustTierOf(b));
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
  return db.prepare("SELECT * FROM skills WHERE duplicate_of IS NULL AND availability NOT IN ('deleted', 'repo_missing') AND (takedown_status IS NULL OR takedown_status != 'removed')").all();
}

function rebuildSkillSocialMetrics() {
  const map = new Map();
  for (const r of db.prepare(`
    SELECT m.skill_id AS skillId,
      COUNT(DISTINCT m.post_id) AS mentionsCount,
      COUNT(DISTINCT p.platform) AS platformCount,
      COUNT(DISTINCT p.author) AS authorCount,
      COUNT(DISTINCT CASE WHEN p.id NOT LIKE 'ghrepo:%' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN p.author END) AS socialAuthors,
      COUNT(DISTINCT CASE WHEN p.id NOT LIKE 'ghrepo:%' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN p.platform END) AS socialPlatforms,
      COALESCE(SUM(p.score), 0) AS engagement,
      COALESCE(SUM(CASE WHEN p.id NOT LIKE 'ghrepo:%' AND sq.cnt <= 10 AND p.author NOT LIKE '%[bot]' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN COALESCE(p.likes, p.score, 0) * 1.0 / MAX(1.0, sq.cnt * 0.5) ELSE 0 END), 0) AS weightedEngagement,
      COALESCE(SUM(CASE WHEN sq.cnt <= 10 AND p.author NOT LIKE '%[bot]' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN 1.0 / sq.cnt ELSE 0 END), 0) AS specificMentions,
      COALESCE(SUM(CASE WHEN sq.cnt <= 10 AND p.author NOT LIKE '%[bot]' THEN EXP(-(julianday('now') - julianday(COALESCE(p.created_at, p.fetched_at))) / 90.0) * CASE WHEN COALESCE(sh.participation, 'editorial') = 'editorial' THEN 1.0 ELSE 0.25 END ELSE 0 END), 0) AS recencyWeight
    FROM mentions m JOIN posts p ON p.id = m.post_id
    LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
    JOIN (SELECT post_id, COUNT(DISTINCT skill_id) AS cnt FROM mentions GROUP BY post_id) sq ON sq.post_id = m.post_id
    GROUP BY m.skill_id
  `).all()) {
    map.set(r.skillId, r);
  }
  const platforms = new Map();
  for (const r of db.prepare("SELECT DISTINCT m.skill_id AS skillId, p.platform FROM mentions m JOIN posts p ON p.id = m.post_id WHERE p.id NOT LIKE 'ghrepo:%'").all()) {
    if (!platforms.has(r.skillId)) platforms.set(r.skillId, []);
    platforms.get(r.skillId).push(r.platform);
  }

  const repoAgg = new Map();
  for (const r of db.prepare(`
    SELECT LOWER(rm.repo) AS repoLow,
      COUNT(DISTINCT rm.post_id) AS repoPosts,
      COUNT(DISTINCT CASE WHEN p.id NOT LIKE 'ghrepo:%' AND p.author NOT LIKE '%[bot]' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN p.author END) AS repoAuthors,
      COALESCE(SUM(CASE WHEN p.id NOT LIKE 'ghrepo:%' AND p.author NOT LIKE '%[bot]' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN EXP(-(julianday('now') - julianday(COALESCE(p.created_at, p.fetched_at))) / 90.0) ELSE 0 END), 0) AS repoRecency,
      COALESCE(SUM(CASE WHEN p.id NOT LIKE 'ghrepo:%' AND p.author NOT LIKE '%[bot]' AND COALESCE(sh.participation, 'editorial') = 'editorial' THEN COALESCE(p.likes, p.score, 0) ELSE 0 END), 0) AS repoLikes
    FROM repo_mentions rm
    JOIN posts p ON p.id = rm.post_id
    LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
    GROUP BY LOWER(rm.repo)
  `).all()) {
    repoAgg.set(r.repoLow, { ...r, platforms: [], socialPlatforms: new Set() });
  }
  for (const r of db.prepare("SELECT DISTINCT LOWER(rm.repo) AS repoLow, p.platform FROM repo_mentions rm JOIN posts p ON p.id = rm.post_id").all()) {
    const agg = repoAgg.get(r.repoLow);
    if (!agg) continue;
    if (!agg.platforms.includes(r.platform)) agg.platforms.push(r.platform);
  }
  for (const sk of db.prepare("SELECT id, LOWER(repo) AS repoLow FROM skills WHERE duplicate_of IS NULL").all()) {
    const agg = repoAgg.get(sk.repoLow);
    const cur = map.get(sk.id);
    if (!agg) {
      if (cur) cur.repoMentionsCount = 0;
      continue;
    }
    const base = cur || { mentionsCount: 0, platformCount: 0, authorCount: 0, socialAuthors: 0, socialPlatforms: 0, engagement: 0, weightedEngagement: 0, specificMentions: 0, recencyWeight: 0 };
    map.set(sk.id, {
      ...base,
      socialAuthors: Number(base.socialAuthors || 0) + Math.min(agg.repoAuthors, 8) * 0.35,
      socialPlatforms: Number(base.socialPlatforms || 0),
      recencyWeight: Number(base.recencyWeight || 0) + Math.min(agg.repoRecency, 12) * 0.18,
      weightedEngagement: Number(base.weightedEngagement || 0) + Math.min(agg.repoLikes, 5000) * 0.03,
      repoMentionsCount: agg.repoPosts,
    });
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
    ...(row.skill_md || row.verification_state ? lightTrustFields(row) : {}),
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
