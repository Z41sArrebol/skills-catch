import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import db, {
  inTransaction, bumpDataEpoch, bumpIndexEpoch, invalidateSkillCaches,
  getIndexEpoch, getMentionsForSkill,
  refreshSkillVerificationState, recordAdminAudit, getTaskBacklogStats, getOpenReportCountsForSkill,
} from "./db.mjs";
import { STAGING_TABLES } from "./db/staging.mjs";
import { cleanUntrustedText, rateLimit, consumeDailyQuota, isAuthorizedAdmin, hashIpStable, hashIpMonthly, clientIpGroup, verifyEventToken, issueEventToken, resolvePublicOrigin } from "./security.mjs";
import { sanitizeZipPath } from "./zip.mjs";
import { buildZipAsync } from "./zip-async.mjs";
import { config } from "./env.mjs";
import {
  buildClientExportFiles, computeVerificationState, buildFieldEvidence, extractIoExample,
  classifySourceRelations, getClientTarget, sanitizeSkillDirName, getSkillDirName, STALE_DAYS,
} from "./trust-model.mjs";
import { getSkillBundleFiles, verifySkillsOnline, getVerifyRuntimeState, getVerifyRuntimeFull, getVerifyUsageSince } from "./verify.mjs";
import { CATEGORY_MAP } from "./categories.mjs";
import { ROOT } from "./env.mjs";
import { renderVersionedIndexHtml } from "./static-assets.mjs";
import { recordHistoryFeedback } from "./search-history.mjs";
import { getSkillSocialMetrics } from "./db/skills.mjs";

function isSpdxLicense(value) {
  const s = String(value || "").trim();
  return !!s && !/^(?:licence|license|copying)(?:\.(?:md|txt|rst))?$/i.test(s) && !s.startsWith("Other") && /^[A-Za-z0-9.+_-]+$/.test(s);
}

export const TRACKABLE_EVENTS = new Set([
  "search", "search_zero", "result_click", "detail_open", "copy_install",
  "download_skill", "download_bundle", "export_config", "open_github",
  "install_success", "install_fail", "vote_up", "vote_save",
  "report_broken", "report_risk", "report_submit",
]);

const REPORT_KINDS = new Set(["broken", "risk", "correction", "takedown", "claim", "install_ok"]);
export const REPORT_KIND_META = {
  broken: { label: "报告失效", minLen: 0 },
  risk: { label: "报告风险", minLen: 0 },
  correction: { label: "内容纠错", minLen: 4 },
  takedown: { label: "申请下架", minLen: 4 },
  claim: { label: "申请认领", minLen: 4 },
  install_ok: { label: "安装成功反馈", minLen: 0 },
};

export const REPORT_STATUS_META = {
  open: { label: "待处理", tone: "warn" },
  triaged: { label: "核实中", tone: "info" },
  resolved: { label: "已处理", tone: "ok" },
  dismissed: { label: "已驳回", tone: "muted" },
};

import { BUILTIN_SOURCES } from "./source-registry.mjs";

const KNOWN_PLATFORMS = BUILTIN_SOURCES.map((s) => s.key);

export function stripEmoji(str) {
  return String(str || "").replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}]/gu, "");
}

function escHtml(s) {
  return stripEmoji(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export function hashQueryText(q) {
  const norm = String(q || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 200);
  return norm ? hashIpStable("query:" + norm).slice(0, 24) : "";
}

const insertEventStmt = db.prepare(`
  INSERT INTO skill_events (event, skill_id, position, page, device, query_hash, created_at, ip_hash, verified)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const insertDedupStmt = db.prepare("INSERT OR IGNORE INTO event_dedup (event_id, created_at) VALUES (?, ?)");

export function recordEvent({ event, skillId = null, position = null, page = "", device = "", query = "", ipHash = "", verified = 0 } = {}) {
  if (!TRACKABLE_EVENTS.has(event)) return false;
  const pos = Number.isInteger(Number(position)) && Number(position) >= 0 && Number(position) <= 1000 ? Number(position) : null;
  const cleanPage = String(page || "").replace(/[^a-z0-9_/-]/gi, "").slice(0, 40);
  const dev = ["mobile", "desktop"].includes(device) ? device : "";
  const qHash = /^[a-f0-9]{24}$/.test(String(query)) ? String(query) : hashQueryText(query);
  insertEventStmt.run(event, skillId ? String(skillId).slice(0, 80) : null, pos, cleanPage, dev, qHash, Date.now(), String(ipHash || "").slice(0, 64), verified ? 1 : 0);
  return true;
}

export function issueEventTokensForSkills(rows, ip) {
  if (!ip) return undefined;
  const out = {};
  for (const r of rows || []) {
    if (r?.id) out[r.id] = {
      detail: issueEventToken(ip, r.id, "detail"),
      click: issueEventToken(ip, r.id, "click"),
      copy: issueEventToken(ip, r.id, "copy"),
    };
  }
  return out;
}

export function resolveCanonicalRow(id) {
  let row = db.prepare("SELECT * FROM skills WHERE id = ? OR (repo = ? AND path = 'SKILL.md') LIMIT 1").get(id, id);
  if (!row) return null;
  const visited = new Set([row.id]);
  while (row.duplicate_of && !visited.has(row.duplicate_of)) {
    visited.add(row.duplicate_of);
    const next = db.prepare("SELECT * FROM skills WHERE id = ?").get(row.duplicate_of);
    if (!next) break;
    row = next;
  }
  return row;
}

export function buildDetailExtras(row, { monthlyIpHash = null, monthlyPrevIpHash = null } = {}) {
  const openCounts = getOpenReportCountsForSkill(row.id);
  const verification = computeVerificationState(row, { openCounts });
  const parseObj = (s, fb) => { try { return JSON.parse(s || "") ?? fb; } catch { return fb; } };
  const risk = parseObj(row.risk_json, null) || { level: row.risk_level || "unaudited", label: "未审计", findings: [], counts: { high: 0, medium: 0, total: 0 }, scopeNote: "尚未运行扫描" };
  if (!risk.thirdPartyAudit && row.third_party_audit) risk.thirdPartyAudit = parseObj(row.third_party_audit, null);
  if (!risk.allowedTools) risk.allowedTools = [];
  const caps = parseObj(row.capabilities_json, {});
  const fieldEvidence = parseObj(row.field_evidence_json, null) || buildFieldEvidence(row);
  const ioExample = parseObj(row.io_example_json, null) || extractIoExample(row, caps);
  const installVerify = parseObj(row.install_verify_json, null);

  const loserRows = db.prepare("SELECT id, repo, path FROM skills WHERE duplicate_of = ? ORDER BY stars DESC LIMIT 12").all(row.id);
  const mentionRows = db.prepare("SELECT p.platform, p.title, p.content, p.url FROM mentions m JOIN posts p ON p.id = m.post_id WHERE m.skill_id = ? ORDER BY p.score DESC LIMIT 20").all(row.id);
  const similarRows = db.prepare("SELECT id, repo, path FROM skills WHERE duplicate_of IS NULL AND LOWER(name) = LOWER(?) AND id != ? LIMIT 6").all(row.name, row.id);
  const relations = classifySourceRelations(row, loserRows, mentionRows, similarRows);
  const bundleRow = db.prepare("SELECT file_count, total_bytes, fetched_at, commit_sha FROM skill_bundles WHERE skill_id = ?").get(row.id);
  const reportHashes = [monthlyIpHash, monthlyPrevIpHash].filter(Boolean);
  const myReports = reportHashes.length
    ? db.prepare("SELECT ticket, kind, status, admin_note, created_at, updated_at FROM skill_reports WHERE skill_id = ? AND ip_hash IN (" + reportHashes.map(() => "?").join(",") + ") ORDER BY id DESC LIMIT 6").all(row.id, ...reportHashes)
    : [];

  const unsuitable = [];
  const lines = String(row.skill_md || "").split(/\r?\n/);
  const limitRe = /(?:do\s+not\s+(?:use|support|handle)|not\s+(?:suitable|designed|intended)\s+for|cannot\s+(?:handle|process|support)|不要用于|不适合|不支持|无法处理|不能处理|仅限)/i;
  for (const l of lines) {
    const t = l.trim().replace(/^[-*]\s*/, "");
    if (t.length >= 12 && t.length <= 180 && limitRe.test(t) && !t.startsWith("```") && !t.includes("http")) {
      unsuitable.push(t.slice(0, 150));
      if (unsuitable.length >= 4) break;
    }
  }

  const clientOptions = [
    { id: "claude-code", label: "Claude Code" },
    { id: "codex", label: "Codex" },
    { id: "cursor", label: "Cursor" },
    { id: "windsurf", label: "Windsurf" },
    { id: "gemini-cli", label: "Gemini CLI" },
    { id: "dify", label: "Dify" },
  ].map((c) => {
    const t = getClientTarget(c.id, getSkillDirName(row));
    const exp = buildClientExportFiles(row, [], c.id);
    return {
      id: c.id, label: c.label, client: t.client,
      projectDir: t.projectDir, globalDir: t.globalDir,
      projectInstallPath: t.projectInstallPath, globalInstallPath: t.globalInstallPath,
      folderName: t.folderName, note: t.note, supportedByCli: t.supportedByCli,
      command: exp.commandForClient, envVars: exp.envVars,
    };
  });

  return {
    verification,
    risk,
    fieldEvidence,
    ioExample,
    installVerify,
    relations,
    unsuitable,
    openCounts,
    myReports: myReports.map((r) => ({ ...r, kindLabel: REPORT_KIND_META[r.kind]?.label || r.kind, statusLabel: REPORT_STATUS_META[r.status]?.label || r.status })),
    bundleInfo: bundleRow
      ? { hasBundle: true, fileCount: bundleRow.file_count, totalBytes: bundleRow.total_bytes, fetchedAt: bundleRow.fetched_at }
      : { hasBundle: false, fileCount: 1, totalBytes: Buffer.byteLength(row.skill_md || ""), fetchedAt: row.last_verified_at || row.updated_at },
    meta: {
      author: row.author_name || String(row.repo || "").split("/")[0],
      maintainer: String(row.repo || "").split("/")[0],
      license: isSpdxLicense(row.license_spdx) ? row.license_spdx : (row.license_url || row.license_spdx ? "见仓库 LICENSE" : "未声明 / 见仓库"),
      licenseUrl: row.license_url || "",
      commitSha: row.commit_sha || "",
      commitShort: row.commit_sha ? row.commit_sha.slice(0, 8) : "",
      repoFork: !!row.repo_fork,
      repoArchived: !!row.repo_archived,
      firstFetchedAt: db.prepare("SELECT MIN(fetched_at) AS f FROM posts p JOIN mentions m ON m.post_id = p.id WHERE m.skill_id = ?").get(row.id)?.f || row.updated_at,
      claimStatus: row.claim_status || "unclaimed",
      takedownStatus: row.takedown_status || "none",
      githubRepoUrl: `https://github.com/${row.repo}`,
      githubFileUrl: `https://github.com/${row.repo}/blob/${row.commit_sha || "HEAD"}/${row.path}`,
      staleDaysThreshold: STALE_DAYS,
    },
    clientOptions,
  };
}

export function sendAttachment(res, status, filename, contentType, bodyBuf) {
  const asciiFallback = filename.replace(/[^A-Za-z0-9._-]/g, "_");
  const utf8Name = encodeURIComponent(filename).replace(/'/g, "%27");
  res.writeHead(status, {
    "content-type": contentType,
    "content-disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Name}`,
    "content-length": String(Buffer.byteLength(bodyBuf)),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(bodyBuf);
}

export function getFunnelStats(days = 7) {
  const since = Date.now() - days * 86400_000;
  const cnt = (ev, verifiedOnly = false) => db.prepare(
    "SELECT COUNT(*) AS c FROM skill_events WHERE event = ? AND created_at >= ?" + (verifiedOnly ? " AND verified = 1" : "")
  ).get(ev, since).c;
  const searchCount = cnt("search");
  const zeroSearchCount = cnt("search_zero");
  const resultClickCount = cnt("result_click", true);
  const detailOpenCount = cnt("detail_open", true);
  const copyInstallCount = cnt("copy_install", true);
  const githubJumpCount = cnt("open_github", true);
  const downloadCount = cnt("download_skill", true) + cnt("download_bundle", true) + cnt("export_config", true);
  const installSuccessCount = cnt("install_success");
  const installFailCount = cnt("install_fail");
  const installFeedbackTotal = installSuccessCount + installFailCount;
  const rate = (num, den, minDen = 10) => (den >= minDen ? Math.min(100, Number(((num / den) * 100).toFixed(1))) : null);
  const openReports = db.prepare("SELECT COUNT(*) AS c FROM skill_reports WHERE status IN ('open', 'triaged')").get().c;
  return {
    days,
    sampleReady: searchCount >= 10,
    searchCount, zeroSearchCount, zeroResultRate: rate(zeroSearchCount, searchCount),
    resultClickCount, detailOpenCount, copyInstallCount, githubJumpCount,
    clickThroughRate: rate(Math.min(resultClickCount, searchCount), searchCount),
    installFeedbackTotal,
    downloadCount, installSuccessCount, installFailCount,
    installFailRate: rate(installFailCount, installFeedbackTotal, 5),
    voteUpCount: cnt("vote_up"), voteSaveCount: cnt("vote_save"),
    reportBrokenCount: cnt("report_broken"), reportRiskCount: cnt("report_risk"),
    openReports,
  };
}

let healthCache = { at: 0, value: null };
export function getCachedHealthReport(ttlMs = 5000, { force = false } = {}) {
  if (!force && healthCache.value && Date.now() - healthCache.at < ttlMs) return healthCache.value;
  const value = collectHealthReport();
  healthCache = { at: Date.now(), value };
  return value;
}

export function collectHealthReport() {
  const sourceHealthRows = db.prepare("SELECT COUNT(*) AS c FROM source_health").get().c;
  const shSet = new Set(db.prepare("SELECT source FROM source_health").all().map((r) => r.source));
  const sourcesMissing = KNOWN_PLATFORMS.filter((p) => !shSet.has(p));

  let stagingResidual = 0;
  for (const t of STAGING_TABLES) {
    stagingResidual += db.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE run_id NOT IN (SELECT id FROM runs WHERE status = 'running')`).get().c;
  }

  const tasksPending = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks WHERE status IN ('pending', 'failed')").get().c;
  const tasksParked = db.prepare("SELECT COUNT(*) AS c FROM pipeline_tasks WHERE status = 'parked'").get().c;

  const canonicalActiveCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL AND takedown_status != 'removed'").get().c;
  const searchIndexCount = db.prepare("SELECT COUNT(*) AS c FROM skill_index WHERE epoch = ?").get(getIndexEpoch()).c;
  const indexBuilt = searchIndexCount === canonicalActiveCount || canonicalActiveCount === 0;

  const lastPublished = db.prepare("SELECT id, started_at, finished_at, status FROM runs WHERE status = 'ok' ORDER BY id DESC LIMIT 1").get() || null;
  const latestRun = db.prepare("SELECT id, started_at, finished_at, status FROM runs ORDER BY id DESC LIMIT 1").get() || null;

  const byVerificationState = {};
  for (const r of db.prepare("SELECT verification_state, COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL GROUP BY verification_state").all()) {
    byVerificationState[r.verification_state || "discovered"] = r.c;
  }
  const nonActiveCount = (byVerificationState.stale || 0) + (byVerificationState.needs_review || 0) + (byVerificationState.deleted || 0);
  const lastBodyVerifiedAt = db.prepare("SELECT MAX(last_verified_at) AS m FROM skills WHERE duplicate_of IS NULL AND skill_md != ''").get()?.m || null;
  const lastOnlineVerifiedAt = db.prepare("SELECT MAX(repo_verified_at) AS m FROM skills WHERE duplicate_of IS NULL").get()?.m || null;
  const duplicateCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NOT NULL").get().c;

  const riskDistribution = {};
  for (const r of db.prepare("SELECT risk_level, COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL GROUP BY risk_level").all()) {
    riskDistribution[r.risk_level || "unaudited"] = r.c;
  }
  const licenseIdentifiedCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL AND license_spdx != ''").get().c;
  const noRepoDescCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL AND (repo_desc IS NULL OR repo_desc = '')").get().c;
  const installVerifiedCount = db.prepare("SELECT COUNT(*) AS c FROM skills WHERE duplicate_of IS NULL AND install_verified_at IS NOT NULL AND install_last_status != 'failed'").get().c;
  const funnel = getFunnelStats(7);
  const openReportCount = db.prepare("SELECT COUNT(*) AS c FROM skill_reports WHERE status IN ('open', 'triaged')").get().c;

  const checks = [
    { key: "source_health", label: "内置信源健康记录", ok: sourcesMissing.length === 0, gate: true, value: `${BUILTIN_SOURCES.length - sourcesMissing.length}/${BUILTIN_SOURCES.length} 内置信源`, detail: sourcesMissing.length ? "缺失：" + sourcesMissing.join(", ") : `覆盖全部 ${BUILTIN_SOURCES.length} 个内置信源` },
    { key: "staging", label: "staging 残留", ok: stagingResidual === 0, gate: true, value: String(stagingResidual), detail: "非运行中批次遗留的暂存行（应为 0）" },
    { key: "tasks", label: "任务队列 pending / parked", ok: true, gate: false, value: `${tasksPending} / ${tasksParked}`, detail: "持久化重试或停放任务数，随跑批调度消费" },
    { key: "index", label: "搜索索引 = 正式 Skill 数", ok: indexBuilt && searchIndexCount === canonicalActiveCount, gate: true, value: `${searchIndexCount} / ${canonicalActiveCount}`, detail: indexBuilt ? "索引与当前可见 canonical 数对齐" : "索引尚未建立" },
    { key: "last_run", label: "最近成功发布批次", ok: !!lastPublished, gate: true, value: lastPublished ? `#${lastPublished.id}` : "无", detail: lastPublished ? String(lastPublished.finished_at || lastPublished.started_at || "").slice(5, 16).replace("T", " ") + " 发布" : "尚无已完成批次" },
    { key: "non_active", label: "非 active（待复验/待复核/失效）", ok: true, gate: false, value: String(nonActiveCount), detail: `待复核 ${byVerificationState.needs_review || 0} · 待复验 ${byVerificationState.stale || 0} · 失效 ${byVerificationState.deleted || 0}` },
    { key: "body_verified", label: "最近正文验证时间", ok: !!lastBodyVerifiedAt, gate: true, value: lastBodyVerifiedAt ? lastBodyVerifiedAt.slice(5, 16).replace("T", " ") : "未记录", detail: lastOnlineVerifiedAt ? `最近在线仓库复验：${lastOnlineVerifiedAt.slice(5, 16).replace("T", " ")}` : "正文抓取确认时间" },
    { key: "duplicates", label: "重复记录（已合并）", ok: true, gate: false, value: String(duplicateCount), detail: "重复条目已并入主条目，不在列表重复展示" },
  ];
  return {
    ok: checks.filter((c) => c.gate).every((c) => c.ok),
    checkedAt: new Date().toISOString(),
    sourceHealthRows, sourceHealthExpected: BUILTIN_SOURCES.length, sourcesMissing,
    stagingResidual, tasksPending, tasksParked,
    searchIndexCount, canonicalActiveCount, indexBuilt,
    lastPublishedRun: lastPublished ? { id: lastPublished.id, finishedAt: lastPublished.finished_at, startedAt: lastPublished.started_at } : null,
    latestRun: latestRun ? { id: latestRun.id, status: latestRun.status, startedAt: latestRun.started_at, finishedAt: latestRun.finished_at } : null,
    nonActiveCount, byVerificationState, lastBodyVerifiedAt, lastOnlineVerifiedAt, duplicateCount,
    riskDistribution, licenseIdentifiedCount, noRepoDescCount, installVerifiedCount,
    backlog: getTaskBacklogStats(), funnel, openReportCount, checks,
    verifyRuntime: getVerifyRuntimeState(),
  };
}

function mapReportRow(r) {
  const sk = r.skill_id ? db.prepare("SELECT name, repo, verification_state FROM skills WHERE id = ?").get(r.skill_id) : null;
  return {
    ticket: r.ticket, skillId: r.skill_id, skillName: sk?.name || r.skill_id, repo: sk?.repo || "",
    verificationState: sk?.verification_state || "",
    kind: r.kind, kindLabel: REPORT_KIND_META[r.kind]?.label || r.kind,
    detail: r.detail, status: r.status, statusLabel: REPORT_STATUS_META[r.status]?.label || r.status,
    adminNote: r.admin_note, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

// Client-reported events are untrusted by default. Only events backed by a
// server-issued short-lived token bound to (IP group, skillId, scope) AND within
// a per-IP/skill/event daily cap are stored with verified=1. install_success,
// install_fail and report_submit from the client stay verified=0 (stats only).
const CLIENT_EVENT_TOKEN_SCOPES = {
  result_click: "click",
  copy_install: "copy",
  detail_open: "detail",
  open_github: "click",
  download_skill: "detail",
  download_bundle: "detail",
  export_config: "detail",
};
const VERIFIED_PER_SKILL_DAILY_CAP = 4;

export function handleClientEventsPayload(body, { ip, monthlyIpHash, monthlyPrevIpHash = "", actorId = "" }) {
  const list = Array.isArray(body.events) ? body.events.slice(0, 30) : (body.event ? [body] : []);
  let accepted = 0;
  let rankable = 0;
  const todayStart = new Date().setUTCHours(0, 0, 0, 0);
  inTransaction(() => {
    for (const ev of list) {
      if (!ev || !TRACKABLE_EVENTS.has(String(ev.event || ""))) continue;
      const event = String(ev.event);
      const skillId = ev.skillId ? String(ev.skillId).slice(0, 80) : null;
      if (skillId && !db.prepare("SELECT 1 AS x FROM skills WHERE id = ?").get(skillId)) continue;
      if (["search", "search_zero"].includes(event)) continue; // recorded server-side on real search execution
      const eventId = String(ev.eventId || "").slice(0, 64);
      if (eventId) {
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(eventId)) continue;
        const dedup = insertDedupStmt.run(eventId, Date.now());
        if (!dedup.changes) continue; // duplicate eventId ignored
      }
      let verified = 0;
      const tokenScope = CLIENT_EVENT_TOKEN_SCOPES[event];
      if (skillId && tokenScope && eventId) {
        if (verifyEventToken(ev.eventToken, ip, skillId, tokenScope)) {
          const used = db.prepare(
            "SELECT COUNT(*) AS c FROM skill_events WHERE skill_id = ? AND event = ? AND ip_hash IN (?, ?) AND verified = 1 AND created_at >= ?"
          ).get(skillId, event, monthlyIpHash, monthlyPrevIpHash || monthlyIpHash, todayStart).c;
          if (used < VERIFIED_PER_SKILL_DAILY_CAP) verified = 1;
        }
      }
      if (recordEvent({
        event, skillId,
        position: ev.position, page: ev.page, device: ev.device,
        query: ev.query ? String(ev.query).slice(0, 200) : "",
        ipHash: monthlyIpHash, verified,
      })) {
        accepted++;
        if (verified && (event === "result_click" || event === "copy_install")) rankable++;
        if (verified && skillId && ev.query && ["result_click", "copy_install", "detail_open"].includes(event)) {
          try {
            recordHistoryFeedback(String(ev.query).slice(0, 200), skillId, event, {
              ipHash: monthlyIpHash,
              prevIpHash: monthlyPrevIpHash || monthlyIpHash,
              actorId: actorId || hashIpStable(clientIpGroup(ip)),
            });
          } catch {}
        }
      }
    }
  });
  return { accepted, rankable };
}

function reportHashSet(cur, prev) {
  return [cur, prev].filter(Boolean);
}

export async function handleTrustApi(req, res, url, ctx, { sendJson, readBody }) {
  const p = url.pathname;
  const { ip, requestId } = ctx;
  const monthlyIpHash = ctx.monthlyIpHash || hashIpMonthly(ip);
  const monthlyPrevIpHash = ctx.monthlyPrevIpHash || monthlyIpHash;

  if (req.method === "POST" && p === "/api/events") {
    const rl = rateLimit(ip, "events", { capacity: 30, refillPerSec: 0.5 });
    if (!rl.ok) { sendJson(res, 429, { error: "事件上报过于频繁" }, { "retry-after": String(rl.retryAfter) }); return true; }
    const body = await readBody(req, 16384);
    const out = handleClientEventsPayload(body, { ip, monthlyIpHash, monthlyPrevIpHash: ctx.monthlyPrevIpHash || "" });
    sendJson(res, 200, { ok: true, accepted: out.accepted });
    return true;
  }

  if (req.method === "POST" && p === "/api/reports") {
    const rl = rateLimit(ip, "reports", { capacity: 5, refillPerSec: 0.03 });
    if (!rl.ok) { sendJson(res, 429, { error: `提交过于频繁，请约 ${rl.retryAfter} 秒后重试` }, { "retry-after": String(rl.retryAfter) }); return true; }
    const reportIpHash = monthlyIpHash;
    if (!consumeDailyQuota("report", reportIpHash, 12)) {
      sendJson(res, 429, { error: "今日反馈提交次数已达上限" });
      return true;
    }
    const body = await readBody(req, 8192);
    const kind = String(body.kind || "");
    if (!REPORT_KINDS.has(kind)) { sendJson(res, 400, { error: "不支持的反馈类型" }); return true; }
    const skillId = String(body.skillId || body.id || "");
    const row = resolveCanonicalRow(skillId);
    if (!row) { sendJson(res, 404, { error: "Skill 不存在" }); return true; }
    const detail = cleanUntrustedText(body.detail || "", 500);
    const isInstallOk = kind === "install_ok";
    if (!isInstallOk && detail.length < REPORT_KIND_META[kind].minLen) {
      sendJson(res, 400, { error: `请补充至少 ${REPORT_KIND_META[kind].minLen} 个字的具体说明，方便核实处理` });
      return true;
    }
    const duplicateOpen = db.prepare(`
      SELECT ticket FROM skill_reports
      WHERE skill_id = ? AND kind = ? AND ip_hash IN (?, ?) AND status IN ('open', 'triaged') AND created_at > ?
      ORDER BY id DESC LIMIT 1
    `).get(row.id, kind, reportIpHash, monthlyPrevIpHash || reportIpHash, new Date(Date.now() - 3600_000).toISOString());
    if (duplicateOpen) {
      sendJson(res, 200, { ok: true, ticket: duplicateOpen.ticket, status: isInstallOk ? "resolved" : "open", statusLabel: isInstallOk ? "已记录" : REPORT_STATUS_META.open.label, duplicate: true });
      return true;
    }
    if (isInstallOk) {
      const recentOk = db.prepare(`
        SELECT ticket FROM skill_reports
        WHERE skill_id = ? AND kind = 'install_ok' AND ip_hash IN (?, ?) AND created_at > ?
        ORDER BY id DESC LIMIT 1
      `).get(row.id, reportIpHash, monthlyPrevIpHash || reportIpHash, new Date(Date.now() - 24 * 3600_000).toISOString());
      if (recentOk) {
        sendJson(res, 200, { ok: true, ticket: recentOk.ticket, status: "resolved", statusLabel: "已记录", duplicate: true });
        return true;
      }
    }
    const ticket = "SC-" + crypto.randomBytes(4).toString("hex").toUpperCase();
    const now = new Date().toISOString();
    inTransaction(() => {
      db.prepare(`
        INSERT INTO skill_reports (ticket, skill_id, kind, detail, status, admin_note, ip_hash, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)
      `).run(ticket, row.id, kind, isInstallOk ? "用户主动确认安装成功" : detail, isInstallOk ? "resolved" : "open", reportIpHash, now, now);
      if (kind === "claim") db.prepare("UPDATE skills SET claim_status = 'requested' WHERE id = ?").run(row.id);
      if (kind === "takedown") db.prepare("UPDATE skills SET takedown_status = 'requested' WHERE id = ?").run(row.id);
      bumpDataEpoch();
      if (!isInstallOk) bumpIndexEpoch();
    });
    if (isInstallOk) {
      recordEvent({ event: "install_success", skillId: row.id, page: "detail", ipHash: reportIpHash, verified: 0 });
      sendJson(res, 200, { ok: true, ticket, status: "resolved", statusLabel: "已记录", verificationState: row.verification_state });
      return true;
    }
    // Ticket events count toward funnel stats (verified=0) but never directly
    // adjust behavior-based ranking; ranking penalties use multi-source /
    // triage-driven verification states instead.
    if (kind === "broken" || kind === "risk") {
      recordEvent({ event: kind === "broken" ? "report_broken" : "report_risk", skillId: row.id, page: "detail", ipHash: reportIpHash, verified: 0 });
      if (kind === "broken" && body.installFail === true) {
        recordEvent({ event: "install_fail", skillId: row.id, page: "detail", ipHash: reportIpHash, verified: 0 });
      }
    } else {
      recordEvent({ event: "report_submit", skillId: row.id, page: kind, ipHash: reportIpHash, verified: 0 });
    }
    const latestV = refreshSkillVerificationState(row.id);
    sendJson(res, 200, { ok: true, ticket, status: "open", statusLabel: REPORT_STATUS_META.open.label, verificationState: latestV?.state });
    return true;
  }

  if (req.method === "GET" && p === "/api/reports/status") {
    const ticket = String(url.searchParams.get("ticket") || "").trim().toUpperCase();
    if (!/^SC-[A-F0-9]{8}$/.test(ticket)) { sendJson(res, 400, { error: "工单号格式不正确" }); return true; }
    const r = db.prepare("SELECT * FROM skill_reports WHERE ticket = ?").get(ticket);
    if (!r || (r.ip_hash && r.ip_hash !== reportHashSet(monthlyIpHash, monthlyPrevIpHash).find((h) => h === r.ip_hash) && !isAuthorizedAdmin(req, ip))) {
      sendJson(res, 404, { error: "未找到该工单（仅提交人可凭工单号查询）" });
      return true;
    }
    sendJson(res, 200, { ok: true, report: mapReportRow(r) });
    return true;
  }

  if (req.method === "GET" && p === "/api/health") {
    // Liveness probe is cheap, pure in-memory + one trivial read, and cached for 5s.
    if (url.searchParams.get("full") !== "1" || !isAuthorizedAdmin(req, ip)) {
      let dbOk = true;
      try { db.prepare("SELECT 1 AS x FROM skills LIMIT 1").get(); } catch { dbOk = false; }
      return sendJson(res, dbOk ? 200 : 503, { ok: dbOk, status: dbOk ? "live" : "degraded" });
    }
    return sendJson(res, 200, { ...getCachedHealthReport({ force: true }), adminAudit: adminAuditDigest(), verifyDaily: getVerifyUsageSince(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z"), verifyRuntimeFull: getVerifyRuntimeFull(), alerts: ctx.getOpsAlerts ? ctx.getOpsAlerts() : [] });
  }

  if (p === "/api/admin/reports" || p === "/api/admin/verify" || p === "/api/admin/audit") {
    const adminOk = isAuthorizedAdmin(req, ip);
    if (!adminOk) {
      recordAdminAudit({ requestId, actor: "anon", action: "admin_denied", target: p, detail: { method: req.method }, ipHash: monthlyIpHash, result: "denied" });
      return sendJson(res, 403, { error: "无权限访问管理队列（需要管理口令或本机访问）" });
    }
    if (req.method === "GET" && p === "/api/admin/audit") {
      const rows = db.prepare("SELECT id, request_id, actor, action, target, detail_json, ip_hash, result, created_at FROM admin_audit ORDER BY id DESC LIMIT 80").all();
      return sendJson(res, 200, { ok: true, items: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail_json || "{}") })) });
    }
    if (req.method === "GET" && p === "/api/admin/reports") {
      const status = String(url.searchParams.get("status") || "");
      const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
      const rows = status && REPORT_STATUS_META[status]
        ? db.prepare("SELECT * FROM skill_reports WHERE status = ? AND kind != 'install_ok' ORDER BY id DESC LIMIT ?").all(status, limit)
        : db.prepare("SELECT * FROM skill_reports WHERE kind != 'install_ok' ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'triaged' THEN 1 ELSE 2 END, id DESC LIMIT ?").all(limit);
      const counts = {};
      for (const r of db.prepare("SELECT status, COUNT(*) AS c FROM skill_reports WHERE kind != 'install_ok' GROUP BY status").all()) counts[r.status] = r.c;
      sendJson(res, 200, { items: rows.map(mapReportRow), counts });
      return true;
    }
    if (req.method === "POST" && p === "/api/admin/reports") {
      const body = await readBody(req, 8192);
      const ticket = String(body.ticket || "").trim().toUpperCase();
      const r = db.prepare("SELECT * FROM skill_reports WHERE ticket = ?").get(ticket);
      if (!r) { sendJson(res, 404, { error: "工单不存在" }); return true; }
      const nextStatus = body.status && REPORT_STATUS_META[body.status] ? String(body.status) : r.status;
      const note = cleanUntrustedText(body.adminNote ?? r.admin_note ?? "", 300);
      const now = new Date().toISOString();
      const action = String(body.action || "");
      let prevState = null;
      inTransaction(() => {
        prevState = r.skill_id ? db.prepare("SELECT takedown_status, claim_status, availability FROM skills WHERE id = ?").get(r.skill_id) : null;
        db.prepare("UPDATE skill_reports SET status = ?, admin_note = ?, updated_at = ? WHERE ticket = ?").run(nextStatus, note, now, ticket);
        if (action === "mark_removed") {
          db.prepare("UPDATE skills SET takedown_status = 'removed', availability = 'deleted' WHERE id = ?").run(r.skill_id);
        } else if (action === "dismiss_takedown") {
          db.prepare("UPDATE skills SET takedown_status = 'none' WHERE id = ?").run(r.skill_id);
        } else if (action === "approve_claim") {
          db.prepare("UPDATE skills SET claim_status = 'claimed' WHERE id = ?").run(r.skill_id);
        } else if (action === "reject_claim") {
          db.prepare("UPDATE skills SET claim_status = 'unclaimed' WHERE id = ?").run(r.skill_id);
        }
        const afterSk = r.skill_id ? db.prepare("SELECT takedown_status, claim_status, availability FROM skills WHERE id = ?").get(r.skill_id) : null;
        recordAdminAudit({
          requestId, actor: config.adminToken ? "token-admin" : "local-admin",
          action: action || "report_status_update",
          target: r.ticket,
          detail: {
            skillId: r.skill_id, prevStatus: r.status, nextStatus, action,
            prevClaim: prevState?.claim_status, nextClaim: afterSk?.claim_status,
            prevTakedown: prevState?.takedown_status, nextTakedown: afterSk?.takedown_status,
            prevAvailability: prevState?.availability, nextAvailability: afterSk?.availability,
          },
          ipHash: monthlyIpHash, result: "ok",
        });
        bumpDataEpoch();
        bumpIndexEpoch();
      });
      if (r.skill_id) refreshSkillVerificationState(r.skill_id);
      invalidateSkillCaches();
      const updated = db.prepare("SELECT * FROM skill_reports WHERE ticket = ?").get(ticket);
      sendJson(res, 200, { ok: true, report: mapReportRow(updated) });
      return true;
    }
    if (req.method === "GET" && p === "/api/admin/verify") {
      return sendJson(res, 200, {
        ok: true, runtime: getVerifyRuntimeFull(),
        quota: checkAdminVerifyQuota({ limit: 1, sandbox: 0 }),
        usage: getVerifyUsageSince(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z"),
      });
    }
    if (req.method === "POST" && p === "/api/admin/verify") {
      const rl = rateLimit(ip, "admin_verify", { capacity: 3, refillPerSec: 0.01 });
      if (!rl.ok) return sendJson(res, 429, { error: "核验触发过于频繁" }, { "retry-after": String(rl.retryAfter) }), true;
      if (getVerifyRuntimeState().running) return sendJson(res, 409, { error: "核验任务正在运行中" }), true;
      const body = await readBody(req, 8192).catch(() => ({}));
      const limit = Math.min(1500, Math.max(1, Number(body.limit) || 120));
      const sandbox = Math.min(60, Math.max(0, Number(body.sandbox ?? 8) || 0));
      const gate = checkAdminVerifyQuota({ limit, sandbox });
      if (!gate.ok) {
        recordAdminAudit({ requestId, actor: "admin", action: "verify_start", target: "online", detail: { limit, sandbox, reason: gate.error }, ipHash: monthlyIpHash, result: "blocked" });
        sendJson(res, gate.status || 429, { error: gate.error, retryAfter: gate.retryAfter });
        return true;
      }
      recordAdminAudit({ requestId, actor: config.adminToken ? "token-admin" : "local-admin", action: "verify_start", target: "online", detail: { limit, sandbox }, ipHash: monthlyIpHash, result: "started" });
      verifySkillsOnline({ limit, sandboxLimit: sandbox, triggerKind: "admin", actorHash: monthlyIpHash || "" })
        .then((summary) => {
          recordAdminAudit({
            requestId, actor: "admin", action: "verify_finish", target: String(summary?.startedAt || ""),
            detail: { selected: summary?.selected, reposChecked: summary?.reposChecked, sandboxAttempted: summary?.sandboxAttempted, sandboxPassed: summary?.sandboxPassed, metrics: summary?.metrics },
            ipHash: monthlyIpHash || "", result: "ok",
          });
        })
        .catch((e) => {
          recordAdminAudit({ requestId, actor: "admin", action: "verify_error", target: "online", detail: { message: e.message }, ipHash: monthlyIpHash || "", result: "error" });
          console.error("Admin verify failed:", e.message);
        });
      sendJson(res, 202, { ok: true, started: true, runtime: getVerifyRuntimeState() });
      return true;
    }
  }

  const subMatch = p.match(/^\/api\/skills\/([^/]+)\/(download\/skill-md|download\/bundle|export)$/);
  if (subMatch && req.method === "GET") {
    const id = decodeURIComponent(subMatch[1]);
    const action = subMatch[2];
    const row = resolveCanonicalRow(id);
    if (!row || row.takedown_status === "removed") {
      sendJson(res, 404, { error: "Skill 不存在或已下架" });
      return true;
    }
    const safeBase = sanitizeSkillDirName(getSkillDirName(row));
    if (action === "download/skill-md") {
      recordEvent({ event: "download_skill", skillId: row.id, page: "detail", ipHash: monthlyIpHash || "", verified: 1 });
      sendAttachment(res, 200, `${safeBase}-SKILL.md`, "text/markdown; charset=utf-8", Buffer.from(row.skill_md || "", "utf8"));
      return true;
    }
    if (action === "download/bundle") {
      const rl = rateLimit(ip, "download", { capacity: 12, refillPerSec: 0.15 });
      if (!rl.ok) { sendJson(res, 429, { error: "下载请求过于频繁，请稍后再试" }); return true; }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 45000);
      res.on("close", () => { if (!res.writableEnded) ac.abort(); });
      try {
        recordEvent({ event: "download_bundle", skillId: row.id, page: "detail", ipHash: monthlyIpHash || "", verified: 1 });
        const b = await getSkillBundleFiles(row, { signal: ac.signal });
        const folder = safeBase;
        const zipFiles = [];
        for (const f of b.files) {
          const rel = sanitizeZipPath(f.path);
          if (!rel) continue;
          zipFiles.push({ path: `${folder}/${rel}`, content: f.base64 ? Buffer.from(f.content, "base64") : f.content });
        }
        const zipBuf = await buildZipAsync(zipFiles);
        sendAttachment(res, 200, `${safeBase}-bundle.zip`, "application/zip", zipBuf);
        return true;
      } catch (e) {
        if (e?.code === "ABORTED" || res.writableEnded || res.destroyed) return true;
        try {
          const zipFiles = [
            { path: `${safeBase}/SKILL.md`, content: row.skill_md || "" },
            { path: `${safeBase}/README-说明.txt`, content: `完整目录在线拉取未完成（${String(e.message || e).slice(0, 160)}）。此包仅包含已缓存的 SKILL.md 正文，请前往 https://github.com/${row.repo} 手动获取脚本与资源文件。` },
          ];
          const fallbackZip = await buildZipAsync(zipFiles);
          if (!res.writableEnded && !res.destroyed) sendAttachment(res, 200, `${safeBase}-skill-md-fallback.zip`, "application/zip", fallbackZip);
        } catch {}
        return true;
      } finally {
        clearTimeout(timer);
      }
    }
    if (action === "export") {
      const client = String(url.searchParams.get("client") || "claude-code").slice(0, 40);
      const rl = rateLimit(ip, "download", { capacity: 12, refillPerSec: 0.15 });
      if (!rl.ok) { sendJson(res, 429, { error: "导出请求过于频繁，请稍后再试" }, { "retry-after": String(rl.retryAfter) }); return true; }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 45000);
      res.on("close", () => { if (!res.writableEnded) ac.abort(); });
      try {
        let bundleFiles = [];
        try {
          const b = await getSkillBundleFiles(row, { signal: ac.signal });
          bundleFiles = b.files.filter((f) => !f.base64).map((f) => ({ path: f.path, content: f.content }));
        } catch {}
        const exp = buildClientExportFiles({ ...row, skill_md: row.skill_md }, bundleFiles, client);
        recordEvent({ event: "export_config", skillId: row.id, page: "detail", ipHash: monthlyIpHash || "", verified: 1 });
        if (url.searchParams.get("download") === "1") {
          const zipFiles = exp.files
            .map((f) => ({ path: sanitizeZipPath(f.path), content: f.content }))
            .filter((f) => f.path);
          const expZip = await buildZipAsync(zipFiles);
          if (!res.writableEnded) sendAttachment(res, 200, `${safeBase}-${exp.target.agentId}-config.zip`, "application/zip", expZip);
          return true;
        }
        if (!res.writableEnded) sendJson(res, 200, { target: exp.target, commandForClient: exp.commandForClient, envVars: exp.envVars, files: exp.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) })) });
        return true;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return false;
}

export function buildFullSkillDetailPayload(row, { monthlyIpHash, monthlyPrevIpHash, ip, decorateSkills }) {
  const [decorated] = decorateSkills([row]);
  try {
    const cachedFb = getSkillSocialMetrics().map.get(row.id)?.feedback;
    if (cachedFb) decorated.feedback = cachedFb;
  } catch {}
  const mentions = getMentionsForSkill(row.id).map((m) => ({ ...m, snippet: (m.content || "").slice(0, 700) }));
  const relatedRows = db.prepare("SELECT * FROM skills WHERE category = ? AND id != ? AND duplicate_of IS NULL AND takedown_status != 'removed' ORDER BY stars DESC LIMIT 6").all(row.category, row.id);
  const extras = buildDetailExtras(row, { monthlyIpHash, monthlyPrevIpHash });
  const voteHashes = reportHashSet(monthlyIpHash, monthlyPrevIpHash);
  return {
    eventTokens: ip ? issueEventTokensForSkills([row], ip)?.[row.id] : undefined,
    skill: {
      ...decorated, skillMd: row.skill_md, capabilities: decorated.capabilities,
      myVotes: voteHashes.length
        ? db.prepare("SELECT kind FROM vote_records WHERE ip_hash IN (" + voteHashes.map(() => "?").join(",") + ") AND skill_id = ?").all(...voteHashes, row.id).reduce((acc, r) => ({ ...acc, [r.kind]: 1 }), { up: 0, save: 0 })
        : { up: 0, save: 0 },
    },
    ...extras,
    mentions,
    related: decorateSkills(relatedRows),
  };
}

function requestOrigin(req) {
  return resolvePublicOrigin(req);
}

export function renderSkillPageHtml(req, id) {
  const row = /^[A-Za-z0-9_-]{1,80}$/.test(id) ? resolveCanonicalRow(id) : null;
  const origin = requestOrigin(req);
  const rawIndex = renderVersionedIndexHtml(origin);
  const indexHtml = rawIndex
    .replace(/\s*<link rel="canonical" id="canonicalLink"[^>]*>/, "")
    .replace(/\s*<meta[^>]*data-base-seo="1"[^>]*>/g, "");
  if (!row || row.takedown_status === "removed" || row.availability === "deleted") {
    const html = indexHtml
      .replace(/<title>[^<]*<\/title>/, "<title>未找到 Skill · skills.catch</title>")
      .replace(/\s*<script[^>]*data-base-seo="1"[^>]*>[\s\S]*?<\/script>/g, "")
      .replace("</head>", `<meta name="robots" content="noindex"><link rel="canonical" id="canonicalLink" href="${escHtml(origin)}/"></head>`)
      .replace("<body>", `<body><div id="ssrDetail" data-ssr-missing="1" style="max-width:760px;margin:36px auto;padding:20px;border:1px solid #e3ddd2;background:#fffdf9;border-radius:8px;font-family:serif"><h1 style="font-size:20px;margin:0 0 10px">未找到该 Skill 或已下架</h1><p style="color:#6f6a61;font-size:14px">请返回技能库浏览其他已收录的 Skill。</p><a href="/">返回技能库</a></div>`);
    return { status: 404, html, cspHash: "" };
  }
  const canonicalUrl = `${origin}/skill/${encodeURIComponent(row.id)}`;
  const title = stripEmoji(row.name);
  const desc = stripEmoji(String(row.summary || row.repo_desc || row.name).replace(/\s+/g, " ")).slice(0, 155);
  const catLabel = CATEGORY_MAP[row.category]?.label || row.category;
  const v = computeVerificationState(row);
  const rLabel = { low: "低风险", caution: "需要注意", high: "高风险", unaudited: "未审计" }[row.risk_level] || "未审计";
  const ld = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareSourceCode",
    name: title,
    description: desc,
    codeRepository: `https://github.com/${row.repo}`,
    url: canonicalUrl,
    programmingLanguage: "Markdown",
    license: isSpdxLicense(row.license_spdx) ? `https://spdx.org/licenses/${encodeURIComponent(row.license_spdx)}` : (row.license_url || undefined),
    dateModified: row.updated_at,
  }).replace(/</g, "\\u003c");
  const cspHash = crypto.createHash("sha256").update(ld).digest("base64");
  const ssrHtml = `<div id="ssrDetail" class="ssr-detail">
    <div style="max-width:1180px;margin:0 auto;padding:14px 20px;font-size:13px">
      <div style="color:#6f6a61;font-size:12px;margin-bottom:8px">skills.catch / ${escHtml(catLabel)} / 独立详情</div>
      <h1 style="font-size:22px;margin:0 0 8px">${escHtml(title)}</h1>
      <div style="color:#4f4a43;line-height:1.6;margin-bottom:10px">${escHtml(desc)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;font-size:12px;color:#176b75">
        <span>仓库：${escHtml(row.repo)}</span><span>验证：${escHtml(v.label)}</span><span>风险：${rLabel}</span><span>许可证：${escHtml(isSpdxLicense(row.license_spdx) ? row.license_spdx : (row.license_spdx || row.license_url ? "见仓库 LICENSE" : "未声明"))}</span>
      </div>
      <div style="background:#f2efe7;padding:10px 12px;font-family:monospace;font-size:12px;border:1px solid #e3ddd2">${escHtml(row.install_cmd || "")}</div>
      <div style="margin-top:10px"><a href="https://github.com/${escHtml(row.repo)}" rel="noopener">原始 GitHub 仓库</a> · <a href="/">返回技能库</a></div>
    </div>
  </div>`;
  const headExtra = [
    `<meta name="description" content="${escHtml(desc)}" />`,
    `<link rel="canonical" id="canonicalLink" href="${escHtml(canonicalUrl)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:title" content="${escHtml(title)} · skills.catch" />`,
    `<meta property="og:description" content="${escHtml(desc)}" />`,
    `<meta property="og:url" content="${escHtml(canonicalUrl)}" />`,
    `<meta name="twitter:card" content="summary" />`,
    `<meta name="twitter:title" content="${escHtml(title)} · skills.catch" />`,
    `<meta name="twitter:description" content="${escHtml(desc)}" />`,
    `<script type="application/ld+json">${ld}</script>`,
  ].join("\n  ");
  const html = indexHtml
    .replace(/<title>[^<]*<\/title>/, `<title>${escHtml(title)} · skills.catch</title>`)
    .replace(/\s*<script[^>]*data-base-seo="1"[^>]*>[\s\S]*?<\/script>/g, "")
    .replace("</head>", `  ${headExtra}\n</head>`)
    .replace("<body>", `<body>${ssrHtml}`);
  return { status: 200, html, cspHash: `'sha256-${cspHash}'`, skillId: row.id };
}

let sitemapCache = { key: "", xml: "" };
export function renderSitemapXml(req) {
  const origin = requestOrigin(req);
  const epoch = db.prepare("SELECT value FROM meta_kv WHERE key = 'data_epoch'").get()?.value || "0";
  const key = `${origin}:${epoch}`;
  if (sitemapCache.key === key && sitemapCache.xml) return sitemapCache.xml;
  const rows = db.prepare("SELECT id, updated_at FROM skills WHERE duplicate_of IS NULL AND takedown_status != 'removed' AND availability NOT IN ('deleted', 'repo_missing') ORDER BY stars DESC").all();
  const urls = [
    `  <url><loc>${escHtml(origin)}/</loc></url>`,
    ...rows.map((r) => `  <url><loc>${escHtml(origin)}/skill/${escHtml(encodeURIComponent(r.id))}</loc><lastmod>${escHtml(String(r.updated_at || "").slice(0, 10))}</lastmod></url>`),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
  sitemapCache = { key, xml };
  return xml;
}

export function adminAuditDigest() {
  const today = new Date().toISOString().slice(0, 10);
  const recent = db.prepare("SELECT action, result, COUNT(*) AS c FROM admin_audit WHERE created_at >= ? GROUP BY action, result ORDER BY c DESC LIMIT 8").all(today + "T00:00:00.000Z");
  const lastVerify = db.prepare("SELECT status, started_at, finished_at, repos_checked, sandbox_attempted, summary_json, error FROM verify_runs ORDER BY id DESC LIMIT 5").all()
    .map((r) => ({ status: r.status, startedAt: r.started_at, finishedAt: r.finished_at, reposChecked: r.repos_checked, sandboxAttempted: r.sandbox_attempted, error: r.error ? r.error.slice(0, 120) : "", metrics: JSON.parse(r.summary_json || "{}").metrics || null }));
  return { todayActions: recent, recentVerifyRuns: lastVerify };
}

export function checkAdminVerifyQuota({ limit = 120, sandbox = 8 }) {
  const cooldownMs = Number(config.adminVerifyCooldownMs || 10 * 60_000);
  const dailyMax = Number(config.adminVerifyDailyMax || 6);
  const dailySandboxMax = Number(config.adminVerifyDailySandboxMax || 180);
  const dayStart = new Date().toISOString().slice(0, 10) + "T00:00:00.000Z";
  const todayRuns = db.prepare("SELECT COUNT(*) AS c FROM verify_runs WHERE started_at >= ? AND status != 'skipped' AND trigger_kind = 'admin'").get(dayStart).c;
  if (todayRuns >= dailyMax) {
    return { ok: false, status: 429, error: `今日管理员在线核验次数已达上限（${dailyMax} 次）` };
  }
  const last = db.prepare("SELECT started_at FROM verify_runs WHERE trigger_kind = 'admin' ORDER BY id DESC LIMIT 1").get();
  if (last?.started_at) {
    const elapsed = Date.now() - Date.parse(last.started_at);
    if (elapsed >= 0 && elapsed < cooldownMs) {
      const retryAfter = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      return { ok: false, status: 429, error: `核验冷却中，请 ${Math.ceil(retryAfter / 60)} 分钟后再试`, retryAfter };
    }
  }
  const usedSandbox = db.prepare("SELECT COALESCE(SUM(sandbox_limit), 0) AS s FROM verify_runs WHERE started_at >= ? AND status != 'skipped'").get(dayStart)?.s || 0;
  if (usedSandbox + sandbox > dailySandboxMax) {
    return { ok: false, status: 429, error: `今日沙箱核验额度已达上限（${usedSandbox}/${dailySandboxMax}）` };
  }
  return { ok: true, remainingToday: Math.max(0, dailyMax - todayRuns - 1), cooldownSeconds: Math.round(cooldownMs / 1000), limit, sandbox };
}
