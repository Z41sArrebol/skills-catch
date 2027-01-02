import crypto from "node:crypto";
import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore } from "../scoring.mjs";
import { extractCapabilities, extractReferencedAssets, redactPersonalInfo, redactDeep, CAPABILITIES_VERSION } from "../capabilities.mjs";
import {
  computeVerificationState, buildFieldEvidence, extractIoExample,
  buildCanonicalInstallCmd, extractOriginalInstallCommand, VERIFICATION_STATES, STALE_DAYS,
  checkInstallCommandStatic,
} from "../trust-model.mjs";
import { summarizeRiskScan, normalizeStoredRiskScan, resolveRiskLevel, extractAllowedTools, scanTextFiles, RISK_LEVEL_META, RISK_SCAN_VERSION } from "../risk-scan.mjs";
import { getSkillFeedbackMap, upsertPostReplies, hashPostText } from "./feedback.mjs";
import { tweetCreatedAt } from "../crawlers/common.mjs";
import { sharedClusterKeyForPost } from "../post-cluster.mjs";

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

export function getVoteEpoch() {
  return Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'vote_epoch'").get()?.value || 0);
}

function bumpVoteEpoch() {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('vote_epoch', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)
  `).run();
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
  return hashPostText(p.title, String(p.content || ""));
}

export function upsertPost(p) {
  const createdAt = p.platform === "x" ? tweetCreatedAt(p.id, p.created_at) : (p.created_at || null);
  const contentHash = postContentHash(p);
  const clusterKey = sharedClusterKeyForPost(p);
  db.prepare(`
    INSERT INTO posts (id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, processed, source_key, content_hash, cluster_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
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
      cluster_key = CASE WHEN excluded.cluster_key != '' THEN excluded.cluster_key ELSE posts.cluster_key END,
      processed = CASE WHEN posts.processed = 0 OR excluded.content_hash != COALESCE(posts.processed_hash, '') THEN 0 ELSE 1 END
  `).run(
    p.id, p.platform, String(p.title || "").slice(0, 300), p.url, String(p.author || "").slice(0, 64),
    String(p.content || "").slice(0, 14000), p.score || 0,
    p.stars ?? null, p.likes ?? null, p.comments ?? null,
    createdAt, new Date().toISOString(), String(p.sourceKey || p.source_key || ""), String(contentHash),
    clusterKey,
  );
  if (Array.isArray(p.replies) && p.replies.length) upsertPostReplies(p.id, p.replies, { replace: false });
}

export function upsertPostToTable(table, runId, p) {
  const now = new Date().toISOString();
  const createdAt = p.platform === "x" ? tweetCreatedAt(p.id, p.created_at) : (p.created_at || null);
  const contentHash = postContentHash(p);
  const clusterKey = sharedClusterKeyForPost(p);
  db.prepare(`
    INSERT INTO ${table} (run_id, id, platform, title, url, author, content, score, stars, likes, comments, created_at, fetched_at, source_key, content_hash, cluster_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      content_hash = excluded.content_hash,
      cluster_key = CASE WHEN excluded.cluster_key != '' THEN excluded.cluster_key ELSE ${table}.cluster_key END
  `).run(
    runId, p.id, p.platform, String(p.title || "").slice(0, 300), p.url, String(p.author || "").slice(0, 64),
    String(p.content || "").slice(0, 14000), p.score || 0,
    p.stars ?? null, p.likes ?? null, p.comments ?? null,
    createdAt, now, String(p.sourceKey || p.source_key || ""), String(contentHash),
    clusterKey,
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
  const rawParsed = s.risk_json ? safeJson(s.risk_json, null) : null;
  let thirdPartyAudit = s.thirdPartyAudit || rawParsed?.thirdPartyAudit || null;
  if (!thirdPartyAudit && s.id) {
    try {
      const rawTp = db.prepare("SELECT third_party_audit FROM skills WHERE id = ?").get(s.id)?.third_party_audit;
      if (rawTp) thirdPartyAudit = safeJson(rawTp, null);
    } catch {}
  }
  let risk;
  if (rawParsed?.v === RISK_SCAN_VERSION) {
    risk = normalizeStoredRiskScan(rawParsed);
  } else if (rawParsed && typeof rawParsed === "object" && Array.isArray(rawParsed.findings)) {
    const mdFindings = scanTextFiles([], { skillMd, skillPath: s.path || "SKILL.md" });
    const repoFindings = (rawParsed.findings || []).filter((f) => f.source === "repo_file");
    const sorted = [...mdFindings, ...repoFindings].sort((a, b) => (a.severity === "high" ? 0 : 1) - (b.severity === "high" ? 0 : 1)).slice(0, 80);
    const levelInfo = resolveRiskLevel({
      highCount: sorted.filter((f) => f.severity === "high").length,
      mediumCount: sorted.filter((f) => f.severity === "medium").length,
      mdChecked: true,
      unauditedCount: (rawParsed.unauditedScripts?.length || 0) + (rawParsed.unauditedBinaries?.length || 0),
      pkgCount: rawParsed.externalPackages?.length || 0,
      thirdPartyAudit,
      suspiciousLinks: (rawParsed.externalLinks || []).filter((l) => l.suspicious).length,
      repoReachable: rawParsed.repoReachable !== false,
    });
    const lowBodyOnly = levelInfo.level === "low" && Number(rawParsed.scriptScan?.repoFilesScanned || 0) === 0;
    risk = {
      ...rawParsed,
      v: RISK_SCAN_VERSION,
      level: levelInfo.level,
      label: RISK_LEVEL_META[levelInfo.level].label,
      desc: lowBodyOnly ? "仅扫描了 SKILL.md 正文（未扫描同目录脚本与外部依赖），未命中危险规则" : levelInfo.desc,
      findings: sorted,
      counts: { high: sorted.filter((f) => f.severity === "high").length, medium: sorted.filter((f) => f.severity === "medium").length, total: sorted.length },
      thirdPartyAudit: thirdPartyAudit || null,
    };
  } else {
    risk = summarizeRiskScan({
      skillMd,
      skillPath: s.path || "SKILL.md",
      externalPackages: caps?.externalPackages || extractReferencedAssets(skillMd).externalPackages,
      repoReachable: s.availability !== "repo_missing" && s.availability !== "deleted",
      thirdPartyAudit,
    });
  }
  risk.allowedTools = extractAllowedTools(skillMd);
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
    risk,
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
      risk_level = @risk_level, risk_json = @risk_json, third_party_audit = @third_party_audit,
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
      const trust = computeInitialTrustFields({ ...row, risk_json: needsRisk ? (forceRisk ? "" : row.risk_json) : row.risk_json, verification_state: "" }, caps || {});
      const tpAuditJson = row.third_party_audit || (trust.risk?.thirdPartyAudit ? JSON.stringify(trust.risk.thirdPartyAudit) : "");
      upd.run({
        id: row.id,
        risk_level: trust.risk_level,
        risk_json: trust.risk_json,
        third_party_audit: tpAuditJson,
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
    INSERT INTO ${targetTable} (id, repo, path, name, summary, category, tags, needs, install_cmd, clients, deps, security, runtime, skill_md, stars, repo_desc, pushed_at, discovery, duplicate_of, updated_at, capabilities_json, md_quality, availability, last_verified_at, verification_state, repo_verified_at, install_verified_at, install_last_status, install_last_message, install_verify_json, install_origin, risk_level, risk_json, third_party_audit, field_evidence_json, io_example_json, author_name, license_spdx, license_url, commit_sha, repo_fork, repo_archived, claim_status, takedown_status${table === "skills_stage" ? ", run_id" : ""})
    VALUES (@id, @repo, @path, @name, @summary, @category, @tags, @needs, @install_cmd, @clients, @deps, @security, @runtime, @skill_md, @stars, @repo_desc, @pushed_at, @discovery, @duplicate_of, @updated_at, @capabilities_json, @md_quality, @availability, @last_verified_at, @verification_state, @repo_verified_at, @install_verified_at, @install_last_status, @install_last_message, @install_verify_json, @install_origin, @risk_level, @risk_json, @third_party_audit, @field_evidence_json, @io_example_json, @author_name, @license_spdx, @license_url, @commit_sha, @repo_fork, @repo_archived, @claim_status, @takedown_status${table === "skills_stage" ? ", @run_id" : ""})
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
      third_party_audit = CASE WHEN excluded.third_party_audit != '' THEN excluded.third_party_audit ELSE ${targetTable}.third_party_audit END,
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
    third_party_audit: s.third_party_audit || (trust.risk.thirdPartyAudit ? JSON.stringify(trust.risk.thirdPartyAudit) : ""),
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
  votesMapCache = { at: 0, map: null };
  bumpDataEpoch();
  bumpVoteEpoch();
  return db.prepare("SELECT count FROM votes WHERE skill_id = ? AND kind = ?").get(skillId, kind)?.count || 0;
}

let votesMapCache = { at: 0, map: null };
export function getVotesMap() {
  if (votesMapCache.map && Date.now() - votesMapCache.at < 2000) return votesMapCache.map;
  const map = {};
  for (const r of db.prepare("SELECT skill_id, kind, count FROM votes").all()) {
    map[r.skill_id] = map[r.skill_id] || { up: 0, save: 0 };
    map[r.skill_id][r.kind] = r.count;
  }
  votesMapCache = { at: Date.now(), map };
  return map;
}

export function toggleVote(skillId, kind, ipHash) {
  return inTransaction(() => {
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
    // Votes only affect list/search scoring, never skill_index profiles or semantic vectors.
    const count = addVote(skillId, kind, delta);
    return { active: !exists, count };
  });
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
  const skillCount = db.prepare(`SELECT COUNT(*) AS c FROM skills s WHERE ${PUBLIC_SKILL_WHERE}`).get().c;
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

const PUBLIC_SKILL_WHERE = "s.duplicate_of IS NULL AND s.availability NOT IN ('deleted', 'repo_missing') AND COALESCE(s.takedown_status, 'none') != 'removed'";
const SKILL_LIST_COLUMNS = "s.id, s.repo, s.path, s.name, s.summary, s.category, s.tags, s.needs, s.install_cmd, s.clients, s.deps, s.security, s.runtime, s.stars, s.repo_desc, s.pushed_at, s.discovery, s.updated_at, s.capabilities_json, s.md_quality, s.availability, s.last_verified_at, s.verification_state, s.repo_verified_at, s.install_verified_at, s.install_last_status, s.install_origin, s.risk_level, s.license_spdx, s.repo_archived, s.takedown_status, COALESCE(LENGTH(s.skill_md), 0) AS skill_md_len, CASE WHEN json_valid(s.risk_json) THEN COALESCE(json_extract(s.risk_json, '$.scriptScan.repoFilesScanned'), 0) ELSE 0 END AS risk_files_scanned, CASE WHEN s.third_party_audit != '' OR (json_valid(s.risk_json) AND s.risk_json LIKE '%\"thirdPartyAudit\":{%') THEN 1 ELSE 0 END AS has_tp_audit";

function listTrustFields(r, openCounts) {
  const stateRow = { ...r, skill_md: (r.skill_md_len || 0) >= 120 ? "x".repeat(120) : "" };
  const base = lightTrustFields(stateRow, openCounts);
  base.installOrigin = r.install_origin || base.installOrigin;
  base.installOriginLabel = { original: "原文提取", generated: "规则模板生成", none: "未提供" }[base.installOrigin] || base.installOriginLabel;
  base.installChecked = checkInstallCommandStatic(r.install_cmd || "", r.repo, r.path, "").ok;
  return base;
}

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
  const hasTpAudit = row.has_tp_audit !== undefined
    ? !!row.has_tp_audit
    : (() => {
        try {
          if (row.third_party_audit) return true;
          const rj = JSON.parse(row.risk_json || "{}");
          return !!rj.thirdPartyAudit;
        } catch { return false; }
      })();
  const repoScanned = row.risk_files_scanned !== undefined
    ? Number(row.risk_files_scanned) > 0
    : (() => {
        try {
          const rj = JSON.parse(row.risk_json || "{}");
          return Number(rj?.scriptScan?.repoFilesScanned || 0) > 0 || (rj?.findings || []).some((f) => f.source === "repo_file");
        } catch { return false; }
      })();
  return {
    verification: { state: v.state, label: v.label, short: v.short, tone: v.tone, desc: v.desc },
    installVerified: v.state === "install_verified",
    installChecked: v.installChecked?.ok || false,
    installOrigin: v.installOrigin,
    installOriginLabel: v.installOriginLabel,
    riskLevel: row.risk_level || "unaudited",
    riskLabel: rMeta.label,
    riskTone: rMeta.tone,
    riskScopeLabel: (row.risk_level || "unaudited") === "low" && !repoScanned ? "仅正文初筛" : (row.risk_level ? rMeta.label : ""),
    thirdPartyAuditChecked: hasTpAudit,
    license: /^(?:licence|license|copying)(?:\.(?:md|txt|rst))?$/i.test(row.license_spdx || "") ? "" : (row.license_spdx || ""),
  };
}

const listScoringCtx = { social: new Map(), votes: {}, openCounts: null, version: 0 };
db.function("sc_list_base", (id, stars, path, pushedAt, quality) => {
  const m = listScoringCtx.social.get(id) || {};
  const vUp = listScoringCtx.votes[id]?.up || 0;
  const trust = computeTrustScore(stars, path || "");
  const social = computeSocialScore({ ...m, votesUp: vUp });
  const maintain = computeMaintainScore(pushedAt || "");
  const q = quality || 0;
  return Math.round(trust * 0.25 + social * 0.35 + maintain * 0.2 + q * 0.2);
});
db.function("sc_list_mentions", (id) => listScoringCtx.social.get(id)?.mentionsCount || 0);
db.function("sc_list_votes", (id) => listScoringCtx.votes[id]?.up || 0);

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
  const openCountsMap = getOpenReportCountsMap();
  listScoringCtx.social = social.map;
  listScoringCtx.votes = votes;

  const sqlConds = [PUBLIC_SKILL_WHERE];
  const sqlArgs = [];
  const staleCutoff = new Date(Date.now() - STALE_DAYS * 86400000).toISOString();
  if (category) { sqlConds.push("s.category = ?"); sqlArgs.push(category); }
  if (repo) { sqlConds.push("LOWER(s.repo) = ?"); sqlArgs.push(repo); }
  if (runtime) { sqlConds.push("s.runtime = ?"); sqlArgs.push(runtime); }
  if (discovery) { sqlConds.push("s.discovery = ?"); sqlArgs.push(discovery); }
  if (risk && RISK_LEVEL_META[risk]) { sqlConds.push("s.risk_level = ?"); sqlArgs.push(risk); }
  if (verification === "install_verified") {
    sqlConds.push("s.install_verified_at IS NOT NULL AND s.install_last_status != 'failed' AND COALESCE(s.last_verified_at, '') >= ?");
    sqlArgs.push(staleCutoff);
  }
  else if (verification === "install_checked") sqlConds.push("s.verification_state = 'install_checked'");
  else if (verification === "verified_only") sqlConds.push("s.verification_state NOT IN ('needs_review', 'stale', 'deleted', 'discovered') AND NOT (COALESCE(s.last_verified_at, '') < ? AND (LENGTH(s.skill_md) >= 120 OR s.repo_verified_at IS NOT NULL))")
  else if (verification === "needs_review") { sqlConds.push("(s.verification_state IN ('needs_review', 'stale') OR (COALESCE(s.last_verified_at, '') < ? AND (LENGTH(s.skill_md) >= 120 OR s.repo_verified_at IS NOT NULL)))"); }
  if (verification === "verified_only" || verification === "needs_review") sqlArgs.push(staleCutoff);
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

  // Sort the full matching pool inside SQLite (never truncate to top-N by stars first),
  // then fetch display columns only for the requested page.
  const riskTierSql = "CASE WHEN s.risk_level = 'high' OR COALESCE(s.verification_state, '') IN ('needs_review', 'deleted') THEN 1 ELSE 0 END";
  const baseScoreSql = "sc_list_base(s.id, s.stars, s.path, s.pushed_at, COALESCE(s.md_quality, 0))";
  const mentionsSql = "sc_list_mentions(s.id)";
  const votesSql = "sc_list_votes(s.id)";
  let primaryKey = `s.stars DESC, ${mentionsSql} DESC`;
  if (sort === "recent") primaryKey = "COALESCE(s.pushed_at, '') DESC";
  else if (sort === "mentions") primaryKey = `${mentionsSql} DESC, ${votesSql} DESC, s.stars DESC`;
  else if (sort === "top") primaryKey = `${votesSql} DESC, s.stars DESC`;
  else if (sort === "verified") primaryKey = `CASE WHEN s.verification_state = 'install_verified' AND s.install_verified_at IS NOT NULL AND s.install_last_status != 'failed' AND COALESCE(s.last_verified_at, '') >= ? THEN 1 ELSE 0 END DESC, ${baseScoreSql} DESC, s.stars DESC`;
  else if (sort === "hot") primaryKey = `${baseScoreSql} DESC, ${mentionsSql} DESC, s.stars DESC`;

  const orderFull = `${riskTierSql} ASC, ${primaryKey}, s.id ASC`;
  const outerOrder = sort === "hot"
    ? "CASE WHEN ranked.repo_rn <= 4 THEN 0 ELSE 1 END ASC, ranked.ord_pos ASC"
    : "ranked.ord_pos ASC";

  const rows = db.prepare(`
    WITH ranked AS (
      SELECT s.id AS rid,
        ROW_NUMBER() OVER (ORDER BY ${orderFull}) AS ord_pos,
        ROW_NUMBER() OVER (PARTITION BY s.repo ORDER BY ${orderFull}) AS repo_rn
      FROM skills s
      WHERE ${whereSql}
    )
    SELECT ${SKILL_LIST_COLUMNS} FROM skills s JOIN ranked ON ranked.rid = s.id
    ORDER BY ${outerOrder}
    LIMIT ? OFFSET ?
  `).all(...(sort === "verified" ? [staleCutoff, staleCutoff] : []), ...sqlArgs, limit, offset);

  const items = rows.map((r) => {
    const s = social.map.get(r.id) || { mentionsCount: 0, platformCount: 0, authorCount: 0, engagement: 0 };
    const platforms = social.platforms.get(r.id) || [];
    const v = votes[r.id] || { up: 0, save: 0 };
    const qualityScores = {
      trust: computeTrustScore(r.stars, r.path),
      social: computeSocialScore({ ...s, votesUp: v.up }),
      maintain: computeMaintainScore(r.pushed_at),
      quality: r.md_quality || computeQualityScore({ ...r, skill_md: (r.skill_md_len || 0) >= 120 ? "x".repeat(120) : "" }),
    };
    const baseScore = Math.round(qualityScores.trust * 0.25 + qualityScores.social * 0.35 + qualityScores.maintain * 0.2 + qualityScores.quality * 0.2);
    const { skill_md_len, ...cleanRow } = r;
    return rowToSkill(cleanRow, {
      trustOverride: listTrustFields(r, openCountsMap.get(r.id)),
      mentionsCount: s.mentionsCount || 0,
      platforms,
      votes: v,
      qualityScores,
      baseScore,
    });
  });

  const tagRows = db.prepare(`SELECT s.tags FROM skills s WHERE ${whereSql} ORDER BY ${orderFull} LIMIT 120`).all(...sqlArgs, ...(sort === "verified" ? [staleCutoff] : []));
  const tagCounts = new Map();
  for (const r of tagRows) for (const t of safeParseArr(r.tags)) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  const tags = [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 28).map(([t, c]) => ({ tag: t, count: c }));

  const payload = { items, total, tags, limit, offset };
  listCache = { key: cacheKey, at: Date.now(), payload };
  return payload;
}

export function listSkillsForSearch() {
  return db.prepare(`SELECT * FROM skills s WHERE ${PUBLIC_SKILL_WHERE}`).all();
}

function rebuildSkillSocialMetrics() {
  const map = new Map();
  let feedbackBySkill = new Map();
  try { feedbackBySkill = getSkillFeedbackMap(); } catch {}
  const skillsByRepo = new Map();
  for (const sk of db.prepare("SELECT id, LOWER(repo) AS repoLow FROM skills WHERE duplicate_of IS NULL").all()) {
    if (!skillsByRepo.has(sk.repoLow)) skillsByRepo.set(sk.repoLow, []);
    skillsByRepo.get(sk.repoLow).push(sk.id);
  }

  const acc = new Map();
  const getAcc = (skillId) => {
    let a = acc.get(skillId);
    if (!a) {
      a = {
        mentionsCount: 0, platformCount: 0, authorCount: 0, engagement: 0,
        specificPostIds: new Set(), platformsSet: new Set(), authorsSet: new Set(),
        groups: new Map(), clusterPosts: new Map(), repoPostIds: new Set(),
      };
      acc.set(skillId, a);
    }
    return a;
  };
  const groupOf = (r) => (r.clusterKey ? `c:${r.clusterKey}` : `a:${String(r.author || r.postId).toLowerCase()}`);
  const noteClusterPost = (a, r) => {
    if (!r.clusterKey) return;
    a.clusterPosts.set(r.clusterKey, (a.clusterPosts.get(r.clusterKey) || 0) + 1);
  };

  const specificRows = db.prepare(`
    SELECT m.skill_id AS skillId, m.post_id AS postId, p.platform, p.author, p.score, p.likes, p.created_at, p.fetched_at,
      p.cluster_key AS clusterKey, COALESCE(sh.participation, 'editorial') AS participation,
      sq.cnt AS linkedSkillCount,
      EXP(-(julianday('now') - julianday(COALESCE(p.created_at, p.fetched_at))) / 90.0) AS recency
    FROM mentions m JOIN posts p ON p.id = m.post_id
    LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
    JOIN (SELECT post_id, COUNT(DISTINCT skill_id) AS cnt FROM mentions GROUP BY post_id) sq ON sq.post_id = m.post_id
  `).all();
  const platforms = new Map();
  for (const r of specificRows) {
    const a = getAcc(r.skillId);
    a.specificPostIds.add(r.postId);
    a.platformsSet.add(r.platform);
    a.authorsSet.add(r.author);
    a.engagement += Number(r.score || 0);
    if (r.postId && !r.postId.startsWith("ghrepo:")) {
      if (!platforms.has(r.skillId)) platforms.set(r.skillId, []);
      const arr = platforms.get(r.skillId);
      if (!arr.includes(r.platform)) arr.push(r.platform);
    }
    noteClusterPost(a, r);
    const gk = groupOf(r);
    let g = a.groups.get(gk);
    if (!g) a.groups.set(gk, (g = { specificEditorial: false, platform: r.platform, eng: 0, spec: 0, rec: 0, repoOnly: false, repoRec: 0, repoLikes: 0 }));
    const isBot = String(r.author || "").includes("[bot]");
    const isEditorial = r.participation === "editorial" && !String(r.postId).startsWith("ghrepo:");
    if (isEditorial && !isBot) g.specificEditorial = true;
    if (isEditorial && !isBot && r.linkedSkillCount <= 10) {
      const likes = Number(r.likes ?? r.score ?? 0) || 0;
      g.eng = Math.max(g.eng, likes * 1.0 / Math.max(1, r.linkedSkillCount * 0.5));
      g.spec = Math.max(g.spec, 1 / r.linkedSkillCount);
    }
    if (!isBot && r.linkedSkillCount <= 10) {
      g.rec = Math.max(g.rec, (Number(r.recency) || 0) * (isEditorial ? 1 : 0.25));
    }
  }

  const repoRows = db.prepare(`
    SELECT LOWER(rm.repo) AS repoLow, rm.post_id AS postId, p.platform, p.author, p.likes, p.score,
      p.cluster_key AS clusterKey, COALESCE(sh.participation, 'editorial') AS participation,
      EXP(-(julianday('now') - julianday(COALESCE(p.created_at, p.fetched_at))) / 90.0) AS recency
    FROM repo_mentions rm JOIN posts p ON p.id = rm.post_id
    LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
  `).all();
  for (const r of repoRows) {
    const skillIds = skillsByRepo.get(r.repoLow) || [];
    const isBot = String(r.author || "").includes("[bot]");
    const isEditorial = r.participation === "editorial" && !String(r.postId).startsWith("ghrepo:");
    const gk = groupOf(r);
    for (const skillId of skillIds) {
      const a = getAcc(skillId);
      a.repoPostIds.add(r.postId);
      if (!a.specificPostIds.has(r.postId)) noteClusterPost(a, r);
      let g = a.groups.get(gk);
      if (!g) a.groups.set(gk, (g = { specificEditorial: false, platform: r.platform, eng: 0, spec: 0, rec: 0, repoOnly: false, repoRec: 0, repoLikes: 0 }));
      if (!a.specificPostIds.has(r.postId)) g.repoOnly = true;
      if (isEditorial && !isBot) {
        g.repoRec = Math.max(g.repoRec, Number(r.recency) || 0);
        g.repoLikes = Math.max(g.repoLikes, Number(r.likes ?? r.score ?? 0) || 0);
      }
    }
  }

  for (const [skillId, a] of acc) {
    let specificAuthors = 0;
    let repoOnlyAuthors = 0;
    const socialPlatforms = new Set();
    let weightedEngagement = 0;
    let specificMentions = 0;
    let recencyWeight = 0;
    let repoOnlyRecency = 0;
    let repoOnlyLikes = 0;
    let dupCount = 0;
    for (const c of a.clusterPosts.values()) if (c > 1) dupCount += c - 1;
    for (const g of a.groups.values()) {
      if (g.specificEditorial) {
        specificAuthors++;
        socialPlatforms.add(g.platform);
        weightedEngagement += g.eng;
        specificMentions += g.spec;
        recencyWeight += g.rec;
      } else if (g.repoOnly) {
        repoOnlyAuthors++;
        repoOnlyRecency += g.repoRec;
        repoOnlyLikes += g.repoLikes;
      }
    }
    map.set(skillId, {
      mentionsCount: a.specificPostIds.size,
      platformCount: a.platformsSet.size,
      authorCount: a.authorsSet.size,
      socialAuthors: specificAuthors + Math.min(repoOnlyAuthors, 8) * 0.35,
      socialPlatforms: socialPlatforms.size,
      engagement: a.engagement,
      weightedEngagement: weightedEngagement + Math.min(repoOnlyLikes, 5000) * 0.03,
      specificMentions,
      recencyWeight: recencyWeight + Math.min(repoOnlyRecency, 12) * 0.18,
      spreadBonus: Math.min(5, Math.log2(1 + dupCount) * 2),
      repoMentionsCount: a.repoPostIds.size,
      feedback: feedbackBySkill.get(skillId) || { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, items: [] },
    });
  }
  for (const [skillId, fb] of feedbackBySkill) {
    if (!map.has(skillId)) {
      map.set(skillId, {
        mentionsCount: 0, platformCount: 0, authorCount: 0, socialAuthors: 0, socialPlatforms: 0,
        engagement: 0, weightedEngagement: 0, specificMentions: 0, recencyWeight: 0, spreadBonus: 0,
        repoMentionsCount: 0, feedback: fb,
      });
    }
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

let lastSearchCacheSweep = 0;
export function setCachedSearch(cacheKey, payload, ttlMs = 30 * 60 * 1000) {
  const now = Date.now();
  db.prepare(`
    INSERT INTO search_cache (cache_key, result, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET result = excluded.result, expires_at = excluded.expires_at
  `).run(cacheKey, JSON.stringify(payload), now + ttlMs);
  if (now - lastSearchCacheSweep > 10 * 60_000) {
    lastSearchCacheSweep = now;
    db.prepare("DELETE FROM search_cache WHERE expires_at < ?").run(now);
  }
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
  const { trustOverride, ...restExtra } = extra;
  const socialRaw = restExtra.feedback !== undefined ? null : safeFeedbackForRow(row.id);
  const feedback = restExtra.feedback !== undefined ? restExtra.feedback : socialRaw;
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
    ...(trustOverride || (row.skill_md || row.verification_state ? lightTrustFields(row) : {})),
    ...(feedback !== undefined ? { feedback: compactFeedback(feedback) } : {}),
    capabilities: parseCapabilitiesField(row),
    githubUrl: `https://github.com/${row.repo}${row.path !== "SKILL.md" ? "/tree/HEAD/" + row.path.replace(/\/SKILL\.md$/i, "") : ""}`,
    ...restExtra,
  };
}

function safeFeedbackForRow(skillId) {
  try {
    return getSkillSocialMetrics().map.get(skillId)?.feedback || { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, items: [] };
  } catch {
    return { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, items: [] };
  }
}

export function compactFeedback(fb) {
  if (!fb) return { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, items: [] };
  return {
    thirdPartyRecommend: fb.thirdPartyRecommend || 0,
    thirdPartyCaveat: fb.thirdPartyCaveat || 0,
    selfPromo: fb.selfPromo ? 1 : 0,
    items: (fb.items || []).slice(0, 2).map((i) => ({
      stance: i.stance, relation: i.relation, platform: i.platform,
      author: i.author, likes: i.likes, quote: String(i.quote || "").slice(0, 140),
      caveat: i.caveat || "", scenario: i.scenario || "",
    })),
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
