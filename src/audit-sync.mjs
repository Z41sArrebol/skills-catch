import { httpRequest, sleep } from "./env.mjs";
import db, { inTransaction, bumpDataEpoch, bumpIndexEpoch, invalidateSkillCaches } from "./db.mjs";
import { parseThirdPartyAudit, normalizeStoredRiskScan, resolveRiskLevel, RISK_LEVEL_META } from "./risk-scan.mjs";
import { parseFrontmatter } from "./pipeline/analyze.mjs";

let running = false;
let lastRunAt = 0;
let lastSummary = null;

export function getAuditSyncState() {
  return { running, lastRunAt, lastSummary };
}

function applyAuditToRiskRow(row, tpAudit, nowIso) {
  let prevRisk = null;
  try { prevRisk = JSON.parse(row.risk_json || "null"); } catch {}
  const risk = prevRisk && typeof prevRisk === "object"
    ? normalizeStoredRiskScan(prevRisk)
    : { level: "unaudited", findings: [], counts: { high: 0, medium: 0, total: 0 }, externalLinks: [], externalPackages: [], unauditedScripts: [], unauditedBinaries: [], scriptScan: { repoFilesScanned: 0 } };
  if (tpAudit) risk.thirdPartyAudit = { ...tpAudit };
  else risk.thirdPartyAudit = null;
  risk.thirdPartyCheckedAt = nowIso;
  risk.scriptScan = { ...(risk.scriptScan || {}), thirdPartyAuditAvailable: !!tpAudit };
  const levelInfo = resolveRiskLevel({
    highCount: risk.counts?.high || 0,
    mediumCount: risk.counts?.medium || 0,
    mdChecked: risk.level !== "unaudited" || !!tpAudit || (risk.counts?.total || 0) > 0,
    unauditedCount: (risk.unauditedScripts?.length || 0) + (risk.unauditedBinaries?.length || 0),
    pkgCount: risk.externalPackages?.length || 0,
    thirdPartyAudit: tpAudit,
    suspiciousLinks: (risk.externalLinks || []).filter((l) => l.suspicious).length,
    repoReachable: row.availability !== "repo_missing" && row.availability !== "deleted",
  });
  risk.level = levelInfo.level;
  risk.label = RISK_LEVEL_META[levelInfo.level].label;
  risk.desc = levelInfo.level === "low" && Number(risk.scriptScan?.repoFilesScanned || 0) === 0
    ? "仅扫描了 SKILL.md 正文（未扫描同目录脚本与外部依赖），未命中危险规则"
    : levelInfo.desc;
  return risk;
}

async function defaultFetchAuditBatch(repo, slugs, signal) {
  const u = `https://www.skills.sh/tele/audit?source=${encodeURIComponent(repo)}&skills=${slugs.map((s) => encodeURIComponent(s)).join(",")}`;
  for (const proxy of [false, true]) {
    try {
      const res = await httpRequest(u, { proxy, timeoutMs: 8000, signal, maxBodyBytes: 1_000_000 });
      if (!res.ok) { res.body?.cancel?.(); continue; }
      const data = await res.json();
      if (data && typeof data === "object") return { ok: true, data };
    } catch (e) {
      if (signal?.aborted) throw e;
    }
  }
  return { ok: false, data: null };
}

export async function runAuditSync({ maxRepos = 60, signal = null, fetchBatch = defaultFetchAuditBatch } = {}) {
  if (running) return { skipped: true, reason: "already_running" };
  running = true;
  try {
    const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString();
    const rows = db.prepare(`
      SELECT id, repo, path, name, skill_md, risk_json, availability, third_party_audit
      FROM skills
      WHERE duplicate_of IS NULL AND availability NOT IN ('deleted', 'repo_missing')
      ORDER BY
        CASE WHEN COALESCE(third_party_audit, '') = '' THEN 0 ELSE 1 END ASC,
        stars DESC
    `).all();
    const byRepo = new Map();
    for (const r of rows) {
      if (byRepo.size >= maxRepos && !byRepo.has(String(r.repo).toLowerCase())) break;
      let prevChecked = "";
      try { prevChecked = JSON.parse(r.risk_json || "{}").thirdPartyCheckedAt || ""; } catch {}
      if (prevChecked && prevChecked >= cutoff) continue;
      const key = String(r.repo).toLowerCase();
      if (!byRepo.has(key)) byRepo.set(key, { repo: r.repo, items: [] });
      byRepo.get(key).items.push(r);
    }
    const repoEntries = [...byRepo.values()].slice(0, maxRepos);
    let reposDone = 0;
    let skillsUpdated = 0;
    let matched = 0;
    let riskChanged = false;
    let indexAffected = false;
    let fetchFailedRepos = 0;

    const updStmt = db.prepare(`
      UPDATE skills SET risk_level = ?, risk_json = ?, third_party_audit = ?
      WHERE id = ?
    `);

    for (const group of repoEntries) {
      if (signal?.aborted) break;
      const slugToRows = new Map();
      for (const r of group.items) {
        const fm = parseFrontmatter(r.skill_md || "");
        const slug = String(fm.name || r.name || "").trim();
        if (!slug) continue;
        if (!slugToRows.has(slug)) slugToRows.set(slug, []);
        slugToRows.get(slug).push(r);
      }
      const slugs = [...slugToRows.keys()].slice(0, 150);
      if (!slugs.length) continue;
      const collected = new Map();
      let batchFailed = false;
      for (let i = 0; i < slugs.length; i += 25) {
        if (signal?.aborted) break;
        const batch = slugs.slice(i, i + 25);
        const { ok, data: raw } = await fetchBatch(group.repo, batch, signal);
        if (!ok) { batchFailed = true; break; }
        for (const slug of batch) {
          const parsed = parseThirdPartyAudit(raw?.[slug], group.repo, slug);
          if (parsed) collected.set(slug, parsed);
        }
        if (i + 25 < slugs.length) await sleep(150, signal);
      }
      if (batchFailed) { fetchFailedRepos++; continue; }
      const nowIso = new Date().toISOString();
      inTransaction(() => {
        for (const [slug, rList] of slugToRows) {
          for (const row of rList) {
            const tp = collected.get(slug) || null;
            const risk = applyAuditToRiskRow(row, tp, nowIso);
            if (tp) matched++;
            if ((row.risk_level || "unaudited") !== risk.level) {
              riskChanged = true;
              if ((row.risk_level === "high") !== (risk.level === "high")) indexAffected = true;
            }
            const nextTpJson = tp ? JSON.stringify(tp) : (row.third_party_audit || "");
            updStmt.run(risk.level, JSON.stringify(risk), nextTpJson, row.id);
            skillsUpdated++;
          }
        }
      });
      reposDone++;
    }
    if (riskChanged || skillsUpdated) {
      bumpDataEpoch();
      if (indexAffected) bumpIndexEpoch();
      invalidateSkillCaches();
    }
    lastRunAt = Date.now();
    lastSummary = { reposDone, skillsUpdated, matched, fetchFailedRepos, finishedAt: new Date().toISOString() };
    return lastSummary;
  } finally {
    running = false;
  }
}
