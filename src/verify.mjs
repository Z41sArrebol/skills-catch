import db, {
  inTransaction, bumpDataEpoch, bumpIndexEpoch, invalidateSkillCaches,
  getOpenReportCountsMap, refreshSkillVerificationState,
} from "./db.mjs";
import { fetchRepoBundleExtended, ghFetch, getGithubUsageStats } from "./github.mjs";
import { httpRequest } from "./env.mjs";
import { summarizeRiskScan, parseThirdPartyAudit, SCANNABLE_TEXT_EXT_RE, BINARY_EXT_RE } from "./risk-scan.mjs";
import { extractCapabilities, extractReferencedAssets } from "./capabilities.mjs";
import { parseFrontmatter } from "./pipeline/analyze.mjs";
import {
  computeVerificationState, buildFieldEvidence, extractIoExample,
  buildCanonicalInstallCmd, checkInstallCommandStatic, extractOriginalInstallCommand,
} from "./trust-model.mjs";
import { runSandboxInstallVerification } from "./install-verify.mjs";

export const VERIFY_VERSION = 2;

const SCRIPT_EXT_RE = /\.(?:py|sh|bash|zsh|ps1|bat|cmd|js|mjs|cjs|ts|rb|pl)$/i;
const CACHEABLE_ASSET_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf)$/i;

function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  return Promise.all(workers).then(() => out);
}

function detectLicenseFromText(text) {
  const t = String(text || "").replace(/\s+/g, " ").slice(0, 6000);
  if (/Apache License[,\s]+Version 2\.0/i.test(t)) return "Apache-2.0";
  if (/MIT License|Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(t)) return "MIT";
  if (/BSD 3-Clause|Redistribution and use in source and binary forms, with or without modification/i.test(t)) {
    return /Neither the name of|3\.\s*Neither/i.test(t) ? "BSD-3-Clause" : "BSD-2-Clause";
  }
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,80}Version 3/i.test(t)) return "GPL-3.0";
  if (/GNU GENERAL PUBLIC LICENSE[\s\S]{0,80}Version 2/i.test(t)) return "GPL-2.0";
  if (/Mozilla Public License, v\. 2\.0/i.test(t)) return "MPL-2.0";
  if (/ISC License|Permission to use, copy, modify, and\/or distribute this software/i.test(t)) return "ISC";
  if (/Creative Commons Attribution 4\.0/i.test(t)) return "CC-BY-4.0";
  return "";
}

function skillRelativeFiles(row, bundle) {
  const dirPrefix = row.path === "SKILL.md" ? "" : row.path.slice(0, -"SKILL.md".length);
  const otherSkillDirs = bundle.skillPaths
    .filter((p) => p !== row.path)
    .map((p) => (p === "SKILL.md" ? "" : p.slice(0, -"SKILL.md".length)))
    .filter((d) => d.startsWith(dirPrefix) && d.length > dirPrefix.length);
  const inOwnTree = (fullPath) => {
    if (!fullPath.startsWith(dirPrefix)) return false;
    if (dirPrefix === "") {
      const rel = fullPath;
      const depth = rel.split("/").length;
      if (depth > 2 && !/^(scripts|references|assets|templates|examples)\//i.test(rel)) return false;
    }
    return !otherSkillDirs.some((od) => fullPath.startsWith(od));
  };
  return bundle.treePaths.filter((t) => inOwnTree(t.path) && !/(^|\/)(node_modules|\.git)\//.test(t.path)).slice(0, 120);
}

function toRelInSkill(fullPath, rowPath) {
  if (rowPath === "SKILL.md") return fullPath;
  const prefix = rowPath.slice(0, -"SKILL.md".length);
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
}

async function fetchThirdPartyAudits(repo, slugs, { signal, skipSlugSet = new Set() } = {}) {
  const result = new Map();
  const targets = [...new Set(slugs.map((s) => String(s || "").trim()).filter((s) => s && !skipSlugSet.has(s)))].slice(0, 120);
  for (let i = 0; i < targets.length; i += 25) {
    if (signal?.aborted) break;
    const batch = targets.slice(i, i + 25);
    const u = `https://www.skills.sh/tele/audit?source=${encodeURIComponent(repo)}&skills=${batch.map(encodeURIComponent).join(",")}`;
    let raw = null;
    for (const proxy of [true, false]) {
      try {
        const res = await httpRequest(u, { proxy, timeoutMs: 6500, signal });
        if (res.ok) { raw = await res.json(); break; }
      } catch {}
    }
    for (const slug of batch) {
      result.set(slug, parseThirdPartyAudit(raw?.[slug], repo, slug));
    }
  }
  return result;
}

async function fetchRepoBinaryFile(repo, ref, fullPath, signal) {
  const enc = fullPath.split("/").map(encodeURIComponent).join("/");
  const r = await ghFetch(`/repos/${repo}/contents/${enc}?ref=${encodeURIComponent(ref)}`, false, signal);
  if (r.status !== 200) return null;
  const j = JSON.parse(r.text);
  if (!j.content) return null;
  return String(j.content).replace(/\s+/g, "");
}

const PERMANENT_INSTALL_FAIL_CODES = new Set([
  "SKILL_SELECTOR_NOT_FOUND", "SKILL_SELECTOR_AMBIGUOUS", "MISSING_INSTALLED_MD",
  "EMPTY_INSTALLED_MD", "NO_INSTALL_DIR", "PATH_ESCAPE_BLOCKED",
]);

const verifyRuntime = {
  running: false, startedAt: null, finishedAt: null,
  total: 0, processed: 0, sandboxTotal: 0, sandboxDone: 0,
  summary: null, error: null, runId: null,
};

export function getVerifyRuntimeState() {
  // Keep full summary on server/admin views, minimal state safe for public views.
  return {
    running: verifyRuntime.running, startedAt: verifyRuntime.startedAt,
    processed: verifyRuntime.processed, total: verifyRuntime.total,
    sandboxTotal: verifyRuntime.sandboxTotal, sandboxDone: verifyRuntime.sandboxDone,
    runId: verifyRuntime.runId, error: verifyRuntime.error,
  };
}

export function getVerifyRuntimeFull() {
  return { ...verifyRuntime };
}

export function getVerifyUsageSince(isoStart) {
  const rows = db.prepare(`
    SELECT status, limit_n, sandbox_limit, repos_checked, sandbox_attempted, sandbox_passed, summary_json
    FROM verify_runs WHERE started_at >= ? AND status != 'skipped'
  `).all(isoStart);
  const day = isoStart.slice(0, 10);
  const laneUsed = db.prepare("SELECT COALESCE(calls, 0) AS c FROM llm_usage WHERE day = ?").get(`${day}:verify`)
    || db.prepare("SELECT COALESCE(calls, 0) AS c FROM llm_usage WHERE day = ?").get(`${day}:crawl`);
  return {
    runs: rows.length,
    reposChecked: rows.reduce((s, r) => s + (r.repos_checked || 0), 0),
    sandboxAttempted: rows.reduce((s, r) => s + (r.sandbox_attempted || 0), 0),
    sandboxPassed: rows.reduce((s, r) => s + (r.sandbox_passed || 0), 0),
    llmCallsToday: laneUsed?.c || 0,
  };
}

function isTransientInstallError(res) {
  if (PERMANENT_INSTALL_FAIL_CODES.has(res.code)) return false;
  return /HTTP 40[13]|rate limit|ECONN|ETIMEDOUT|ENOTFOUND|fetch failed|timeout|timed out|aborted|429|502|503|504/i.test(String(res.error || ""));
}

export async function verifySkillsOnline({
  limit = 200, sandboxLimit = 15, concurrency = 5, skillIds = null, signal, onProgress,
  triggerKind = "cli", actorHash = "",
} = {}) {
  if (verifyRuntime.running) return { skipped: true, reason: "already_running", runtime: getVerifyRuntimeState() };
  const ghBefore = getGithubUsageStats();
  const llmBefore = db.prepare("SELECT COALESCE(SUM(calls), 0) AS c FROM llm_usage WHERE day = ?").get(new Date().toISOString().slice(0, 10)).c;
  const runId = Number(db.prepare(`
    INSERT INTO verify_runs (trigger_kind, actor_hash, status, limit_n, sandbox_limit, started_at)
    VALUES (?, ?, 'running', ?, ?, ?)
  `).run(String(triggerKind).slice(0, 16), String(actorHash).slice(0, 64), limit, sandboxLimit, new Date().toISOString()).lastInsertRowid);
  verifyRuntime.running = true;
  verifyRuntime.runId = runId;
  verifyRuntime.startedAt = new Date().toISOString();
  verifyRuntime.finishedAt = null;
  verifyRuntime.processed = 0;
  verifyRuntime.sandboxTotal = 0;
  verifyRuntime.sandboxDone = 0;
  verifyRuntime.error = null;

  const summary = {
    verifyVersion: VERIFY_VERSION, startedAt: verifyRuntime.startedAt,
    selected: 0, reposChecked: 0, reposUnreachable: 0, reposSkippedError: 0,
    skillMdConfirmed: 0, missingPath: 0, licenseIdentified: 0, repoDescFilled: 0,
    scriptsScannedTotal: 0, riskLevels: { low: 0, caution: 0, high: 0, unaudited: 0 },
    thirdPartyMatched: 0, sandboxAttempted: 0, sandboxPassed: 0,
    sandboxFailedPermanent: 0, sandboxTransientErrors: 0,
  };

  try {
    const rows = skillIds?.length
      ? skillIds.map((id) => db.prepare("SELECT * FROM skills WHERE id = ? AND duplicate_of IS NULL").get(id)).filter(Boolean)
      : db.prepare(`
          SELECT * FROM skills
          WHERE duplicate_of IS NULL AND takedown_status != 'removed'
          ORDER BY CASE WHEN repo_verified_at IS NULL OR license_spdx = '' THEN 0 ELSE 1 END,
            COALESCE(last_verified_at, '') ASC, stars DESC
          LIMIT ?
        `).all(Math.min(5000, Math.max(1, limit)));

    summary.selected = rows.length;
    verifyRuntime.total = rows.length;
    const openCountsMap = getOpenReportCountsMap();
    const bundlesToCache = new Map();
    const updates = [];
    const sandboxCandidates = [];

    const byRepo = new Map();
    for (const r of rows) {
      if (!byRepo.has(r.repo)) byRepo.set(r.repo, []);
      byRepo.get(r.repo).push(r);
    }
    const repoEntries = [...byRepo.entries()];

    await mapLimit(repoEntries, concurrency, async ([repo, groupRows]) => {
      if (signal?.aborted) return;
      let bundle;
      try {
        bundle = await fetchRepoBundleExtended(repo, { signal });
      } catch (e) {
        summary.reposSkippedError++;
        verifyRuntime.processed += groupRows.length;
        onProgress?.({ phase: "repo_error", repo, processed: verifyRuntime.processed, total: rows.length, message: e.message });
        return;
      }
      summary.reposChecked++;
      if (!bundle.reachable) {
        if (bundle.status === 404) {
          summary.reposUnreachable++;
          for (const row of groupRows) {
            updates.push({ kind: "repo_missing", id: row.id, nowIso: new Date().toISOString() });
          }
        } else {
          summary.reposSkippedError++;
        }
        verifyRuntime.processed += groupRows.length;
        onProgress?.({ phase: "repo", repo, status: bundle.status, processed: verifyRuntime.processed, total: rows.length });
        return;
      }

      let licenseSpdx = bundle.meta.licenseSpdx || "";
      let licenseUrl = bundle.meta.licenseUrl || (licenseSpdx ? `https://github.com/${repo}/blob/${bundle.meta.defaultBranch}/${bundle.meta.licensePath || "LICENSE"}` : "");
      if (!licenseSpdx && bundle.meta.licensePath) {
        const lText = await bundle.fetchFileText(bundle.meta.licensePath);
        licenseSpdx = detectLicenseFromText(lText);
      }

      const slugs = groupRows.map((r) => parseFrontmatter(r.skill_md || "").name || r.name).filter(Boolean);
      const skipSet = new Set();
      for (const r of groupRows) {
        try {
          const prevRisk = JSON.parse(r.risk_json || "{}");
          const slug = parseFrontmatter(r.skill_md || "").name || r.name;
          if (!prevRisk.thirdPartyAudit && prevRisk.thirdPartyCheckedAt && Date.now() - Date.parse(prevRisk.thirdPartyCheckedAt) < 7 * 86400_000) {
            skipSet.add(slug);
          }
        } catch {}
      }
      const tpMap = await fetchThirdPartyAudits(repo, slugs, { signal, skipSlugSet: skipSet });

      const textFetchCache = new Map();
      const fetchTextCached = async (p) => {
        if (!textFetchCache.has(p)) textFetchCache.set(p, await bundle.fetchFileText(p));
        return textFetchCache.get(p);
      };
      const skillLicenseCache = new Map();
      const resolveRowLicense = async (row) => {
        const dir = row.path === "SKILL.md" ? "" : row.path.slice(0, -"SKILL.md".length);
        const cand = bundle.treePaths.find((t) => {
          if (!t.path.startsWith(dir)) return false;
          const rel = dir ? t.path.slice(dir.length) : t.path;
          return !rel.includes("/") && /^(?:LICENSE|LICENCE|COPYING)(?:\.(?:md|txt|rst))?$/i.test(rel);
        });
        if (cand) {
          const key = cand.path;
          if (!skillLicenseCache.has(key)) {
            const text = await fetchTextCached(key);
            skillLicenseCache.set(key, { spdx: detectLicenseFromText(text), url: `https://github.com/${repo}/blob/${bundle.meta.defaultBranch}/${key}` });
          }
          const lic = skillLicenseCache.get(key);
          if (lic.spdx) return lic;
        }
        return { spdx: licenseSpdx, url: licenseUrl };
      };

      for (const row of groupRows) {
        if (signal?.aborted) break;
        const now = new Date().toISOString();
        const hasPath = bundle.skillPaths.includes(row.path);
        if (hasPath) summary.skillMdConfirmed++;
        else summary.missingPath++;

        let freshSkillMd = row.skill_md || "";
        if (hasPath) {
          const fetchedMd = await fetchTextCached(row.path);
          if (fetchedMd && fetchedMd.trim().length >= 40) freshSkillMd = fetchedMd;
        }
        const fm = parseFrontmatter(freshSkillMd);
        const assets = extractReferencedAssets(freshSkillMd);
        const depsArr = (() => { try { return JSON.parse(row.deps || "[]"); } catch { return []; } })();
        const caps = extractCapabilities(freshSkillMd, depsArr, row.security || "");

        const ownFiles = hasPath ? skillRelativeFiles(row, bundle) : [];
        const textCandidates = ownFiles.filter((t) => t.path !== row.path && SCANNABLE_TEXT_EXT_RE.test(t.path) && t.size <= 100_000).slice(0, 14);
        const repoFiles = [];
        let totalBytes = 0;
        for (const t of textCandidates) {
          if (totalBytes > 600_000) break;
          const content = await fetchTextCached(t.path);
          if (!content) continue;
          repoFiles.push({ path: toRelInSkill(t.path, row.path), fullPath: t.path, content });
          totalBytes += content.length;
        }
        const fetchedPaths = new Set(textCandidates.map((t) => t.path));
        const extraUnauditedScripts = ownFiles
          .filter((t) => t.path !== row.path && SCRIPT_EXT_RE.test(t.path) && !fetchedPaths.has(t.path))
          .map((t) => t.path);
        const extraUnauditedBinaries = ownFiles
          .filter((t) => BINARY_EXT_RE.test(t.path))
          .map((t) => t.path);

        const baseSlug = fm.name || row.name;
        const thirdPartyAudit = tpMap.get(baseSlug) || null;
        if (thirdPartyAudit) summary.thirdPartyMatched++;
        const rowLicense = await resolveRowLicense(row);
        const risk = summarizeRiskScan({
          skillMd: freshSkillMd,
          skillPath: row.path,
          files: repoFiles.map((f) => ({ path: f.path, content: f.content })),
          extraUnauditedScripts,
          extraUnauditedBinaries,
          externalPackages: assets.externalPackages,
          thirdPartyAudit,
          repoReachable: true,
          archived: bundle.meta.archived,
        });
        risk.thirdPartyCheckedAt = now;

        summary.riskLevels[risk.level] = (summary.riskLevels[risk.level] || 0) + 1;
        summary.scriptsScannedTotal += repoFiles.length;
        if (rowLicense.spdx) summary.licenseIdentified++;

        if (hasPath) {
          const cleanFiles = [{ path: "SKILL.md", content: freshSkillMd }];
          for (const f of repoFiles) cleanFiles.push({ path: f.path, content: f.content });
          const assetFiles = ownFiles.filter((t) => CACHEABLE_ASSET_RE.test(t.path) && t.size > 0 && t.size <= 400_000).slice(0, 8);
          let binBudget = 1_500_000;
          for (const af of assetFiles) {
            if (binBudget <= 0 || signal?.aborted) break;
            try {
              const b64 = await fetchRepoBinaryFile(repo, bundle.meta.commitSha || bundle.meta.defaultBranch, af.path, signal);
              if (!b64) continue;
              const byteLen = Buffer.byteLength(b64, "base64");
              if (byteLen > 0 && byteLen <= binBudget) {
                cleanFiles.push({ path: toRelInSkill(af.path, row.path), content: b64, base64: true });
                binBudget -= byteLen;
              }
            } catch {}
          }
          const seenRel = new Set();
          const dedupFiles = cleanFiles.filter((f) => {
            if (!f.path || seenRel.has(f.path)) return false;
            seenRel.add(f.path);
            return true;
          });
          bundlesToCache.set(row.id, { repo, commitSha: bundle.meta.commitSha || "", files: dedupFiles, fetchedAt: now });
        }

        const canonicalInstall = hasPath
          ? (extractOriginalInstallCommand(freshSkillMd, repo)?.cmd || buildCanonicalInstallCmd(repo, row.path, freshSkillMd, bundle.meta.defaultBranch))
          : row.install_cmd;
        const currentCheck = checkInstallCommandStatic(row.install_cmd, repo, row.path, freshSkillMd);
        const currentTargetsSubdir = row.path === "SKILL.md" || /--skill\b|\s-s\b/.test(row.install_cmd || "") || /\/tree\/[^\s]+\/[^\s]+/.test(row.install_cmd || "");
        const nextInstallCmd = (currentCheck.ok && currentTargetsSubdir) ? row.install_cmd : canonicalInstall;

        const stateRow = {
          ...row, skill_md: freshSkillMd, install_cmd: nextInstallCmd, availability: hasPath ? "active" : "missing_path",
          last_verified_at: now, repo_verified_at: now,
        };
        const vState = computeVerificationState(stateRow, { openCounts: openCountsMap.get(row.id) || { invalid: 0, risk: 0 } });
        const repoDesc = row.repo_desc || bundle.meta.description || "";
        if (!row.repo_desc && repoDesc) summary.repoDescFilled++;

        updates.push({
          kind: "ok", id: row.id, nowIso: now,
          availability: hasPath ? "active" : "missing_path",
          skillMd: hasPath ? freshSkillMd : row.skill_md,
          installCmd: nextInstallCmd,
          repoVerifiedAt: now,
          licenseSpdx: rowLicense.spdx || "", licenseUrl: rowLicense.url || "",
          commitSha: bundle.meta.commitSha || "",
          repoFork: bundle.meta.fork ? 1 : 0,
          repoArchived: bundle.meta.archived ? 1 : 0,
          authorName: String(fm.author || bundle.meta.owner || "").slice(0, 80),
          stars: bundle.meta.stars,
          repoDesc,
          pushedAt: bundle.meta.pushedAt || row.pushed_at,
          riskLevel: risk.level,
          riskJson: JSON.stringify(risk),
          fieldEvidenceJson: JSON.stringify(buildFieldEvidence({ ...stateRow, license_spdx: licenseSpdx })),
          ioExampleJson: row.io_example_json || JSON.stringify(extractIoExample({ ...stateRow, name: row.name }, caps)),
          verificationState: vState.state,
          installOrigin: vState.installOrigin,
        });

        if (hasPath) {
          sandboxCandidates.push({
            row: { ...stateRow, id: row.id, name: row.name, commit_sha: bundle.meta.commitSha || "" },
            priority: (row.install_verified_at ? 0 : 20) + (vState.installChecked.ok ? 10 : 0) + Math.min(8, Math.log10((row.stars || 1) + 1) * 2),
          });
        }
      }
      verifyRuntime.processed += groupRows.length;
      onProgress?.({ phase: "repo", repo, processed: verifyRuntime.processed, total: rows.length });
    });

    inTransaction(() => {
      const updMissing = db.prepare("UPDATE skills SET availability = 'repo_missing', last_verified_at = ? WHERE id = ?");
      const updOk = db.prepare(`
        UPDATE skills SET
          availability = @availability, skill_md = @skillMd, install_cmd = @installCmd,
          last_verified_at = @nowIso, repo_verified_at = @repoVerifiedAt,
          license_spdx = CASE WHEN @licenseSpdx != '' THEN @licenseSpdx ELSE license_spdx END,
          license_url = CASE WHEN @licenseUrl != '' THEN @licenseUrl ELSE license_url END,
          commit_sha = CASE WHEN @commitSha != '' THEN @commitSha ELSE commit_sha END,
          repo_fork = @repoFork, repo_archived = @repoArchived,
          author_name = CASE WHEN @authorName != '' THEN @authorName ELSE author_name END,
          stars = @stars, repo_desc = @repoDesc, pushed_at = COALESCE(@pushedAt, pushed_at),
          risk_level = @riskLevel, risk_json = @riskJson,
          field_evidence_json = @fieldEvidenceJson, io_example_json = @ioExampleJson,
          verification_state = @verificationState, install_origin = @installOrigin
        WHERE id = @id
      `);
      const updBundle = db.prepare(`
        INSERT INTO skill_bundles (skill_id, repo, commit_sha, files_json, file_count, total_bytes, complete, fetched_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(skill_id) DO UPDATE SET repo = excluded.repo, commit_sha = excluded.commit_sha,
          files_json = excluded.files_json, file_count = excluded.file_count, total_bytes = excluded.total_bytes,
          complete = 1, fetched_at = excluded.fetched_at
      `);
      for (const u of updates) {
        if (u.kind === "repo_missing") updMissing.run(u.nowIso, u.id);
        else {
          const { kind, ...params } = u;
          updOk.run(params);
        }
      }
      for (const [skillId, b] of bundlesToCache) {
        const totalBytes = b.files.reduce((s, f) => s + (f.base64 ? Math.floor(f.content.length * 0.75) : Buffer.byteLength(f.content)), 0);
        updBundle.run(skillId, b.repo, b.commitSha, JSON.stringify(b.files), b.files.length, totalBytes, b.fetchedAt);
      }
    });

    for (const u of updates) {
      if (u.kind === "repo_missing") refreshSkillVerificationState(u.id);
    }

    const sandboxQueue = sandboxCandidates.sort((a, b) => b.priority - a.priority).slice(0, Math.max(0, sandboxLimit));
    verifyRuntime.sandboxTotal = sandboxQueue.length;
    await mapLimit(sandboxQueue, 2, async ({ row }) => {
      if (signal?.aborted) return;
      summary.sandboxAttempted++;
      const res = await runSandboxInstallVerification(row, { client: "universal", timeoutMs: 90000 });
      if (res.ok) {
        summary.sandboxPassed++;
        const fixedCmd = buildCanonicalInstallCmd(row.repo, row.path, row.skill_md, row.default_branch || "main");
        db.prepare(`
          UPDATE skills SET install_verified_at = ?, install_last_status = 'passed', install_last_message = '', install_verify_json = ?, install_cmd = ? WHERE id = ?
        `).run(res.verifiedAt, JSON.stringify({ ...res, executedCliCommand: res.installCmdEquivalent }), fixedCmd, row.id);
      } else if (!isTransientInstallError(res)) {
        summary.sandboxFailedPermanent++;
        db.prepare(`
          UPDATE skills SET install_verified_at = NULL, install_last_status = 'failed', install_last_message = ?, install_verify_json = ? WHERE id = ?
        `).run(String(res.error || res.code).slice(0, 300), JSON.stringify(res), row.id);
      } else {
        summary.sandboxTransientErrors++;
        db.prepare("UPDATE skills SET install_verify_json = ?, install_last_message = ? WHERE id = ?")
          .run(JSON.stringify(res), `上次实测未完成（${String(res.error || res.code).slice(0, 120)}）`, row.id);
      }
      refreshSkillVerificationState(row.id);
      verifyRuntime.sandboxDone++;
      onProgress?.({ phase: "sandbox", skillId: row.id, name: row.name, ok: res.ok, code: res.code, done: verifyRuntime.sandboxDone, total: sandboxQueue.length });
    });

    inTransaction(() => {
      const openMap = getOpenReportCountsMap();
      const sel = db.prepare("SELECT * FROM skills WHERE id = ?");
      const upd = db.prepare("UPDATE skills SET verification_state = ? WHERE id = ?");
      for (const u of updates) {
        if (u.kind !== "ok") continue;
        const r = sel.get(u.id);
        if (!r) continue;
        upd.run(computeVerificationState(r, { openCounts: openMap.get(u.id) || { invalid: 0, risk: 0 } }).state, u.id);
      }
    });

    bumpDataEpoch();
    bumpIndexEpoch();
    invalidateSkillCaches();
    summary.finishedAt = new Date().toISOString();
    const ghAfter = getGithubUsageStats();
    const llmAfter = db.prepare("SELECT COALESCE(SUM(calls), 0) AS c FROM llm_usage WHERE day = ?").get(new Date().toISOString().slice(0, 10)).c;
    summary.metrics = {
      durationMs: Date.parse(summary.finishedAt) - Date.parse(summary.startedAt),
      githubApiRequests: ghAfter.apiCalls - ghBefore.apiCalls,
      githubRateLimited: ghAfter.rateLimited - ghBefore.rateLimited,
      llmHttpAttempts: llmAfter - llmBefore,
    };
    verifyRuntime.summary = summary;
    verifyRuntime.finishedAt = summary.finishedAt;
    db.prepare(`
      UPDATE verify_runs SET status = ?, summary_json = ?, repos_checked = ?, sandbox_attempted = ?, sandbox_passed = ?, finished_at = ? WHERE id = ?
    `).run("ok", JSON.stringify(summary), summary.reposChecked, summary.sandboxAttempted, summary.sandboxPassed, summary.finishedAt, runId);
    return summary;
  } catch (e) {
    verifyRuntime.error = e.message;
    db.prepare("UPDATE verify_runs SET status = 'error', error = ?, finished_at = ? WHERE id = ?")
      .run(String(e.message || e).slice(0, 300), new Date().toISOString(), runId);
    throw e;
  } finally {
    verifyRuntime.running = false;
    verifyRuntime.finishedAt = new Date().toISOString();
  }
}

const bundleInflight = new Map();
let bundleActive = 0;
const bundleQueue = [];

function acquireBundleSlot(signal) {
  if (bundleActive < 2) {
    bundleActive++;
    return Promise.resolve(() => { bundleActive = Math.max(0, bundleActive - 1); drainBundleQueue(); });
  }
  if (bundleQueue.length >= 6) {
    return Promise.reject(Object.assign(new Error("Bundle 下载繁忙，请稍后重试"), { status: 503, code: "BUNDLE_BUSY" }));
  }
  return new Promise((resolve, reject) => {
    const item = { grant: null, onAbort: null };
    item.grant = () => {
      if (signal) signal.removeEventListener("abort", item.onAbort);
      bundleActive++;
      resolve(() => { bundleActive = Math.max(0, bundleActive - 1); drainBundleQueue(); });
    };
    item.onAbort = () => {
      const idx = bundleQueue.indexOf(item);
      if (idx !== -1) bundleQueue.splice(idx, 1);
      reject(Object.assign(new Error("已取消"), { code: "ABORTED", status: 499 }));
    };
    if (signal) signal.addEventListener("abort", item.onAbort, { once: true });
    bundleQueue.push(item);
  });
}

function drainBundleQueue() {
  while (bundleActive < 2 && bundleQueue.length) {
    bundleQueue.shift().grant();
  }
}

export async function getSkillBundleFiles(row, { signal } = {}) {
  const cached = db.prepare("SELECT * FROM skill_bundles WHERE skill_id = ?").get(row.id);
  if (cached) {
    try {
      const files = JSON.parse(cached.files_json || "[]");
      if (files.length) return { files, cached: true, fetchedAt: cached.fetched_at, commitSha: cached.commit_sha, fileCount: cached.file_count };
    } catch {}
  }
  if (signal?.aborted) throw Object.assign(new Error("已取消"), { code: "ABORTED", status: 499 });
  if (bundleInflight.has(row.id)) return bundleInflight.get(row.id);
  // Shared build uses its own timeout-bounded controller, not a single request's
  // signal: one client disconnecting must not abort other users awaiting the same build.
  const buildAbort = new AbortController();
  const timer = setTimeout(() => buildAbort.abort(), 55_000);
  timer.unref?.();
  const p = buildSkillBundleOnline(row, buildAbort.signal)
    .finally(() => { clearTimeout(timer); bundleInflight.delete(row.id); });
  bundleInflight.set(row.id, p);
  return p;
}

async function buildSkillBundleOnline(row, signal) {
  const release = await acquireBundleSlot(signal);
  try {
    return await buildSkillBundleFilesUncapped(row, signal);
  } finally {
    release();
  }
}

async function buildSkillBundleFilesUncapped(row, signal) {
  const bundle = await fetchRepoBundleExtended(row.repo, { signal });
  if (!bundle.reachable) throw new Error("仓库当前不可访问，仅可下载 SKILL.md");
  const maxBundleBytes = Number(process.env.MAX_BUNDLE_BYTES || 3_000_000);
  const ownFiles = skillRelativeFiles(row, bundle)
    .filter((t) => t.size <= 120_000 && (SCANNABLE_TEXT_EXT_RE.test(t.path) || CACHEABLE_ASSET_RE.test(t.path)))
    .sort((a, b) => a.size - b.size)
    .slice(0, 24);
  const outFiles = [];
  let total = 0;
  const ref = bundle.meta.commitSha || bundle.meta.defaultBranch;
  for (const t of ownFiles) {
    if (signal?.aborted) throw Object.assign(new Error("已取消"), { code: "ABORTED" });
    if (total > maxBundleBytes) break;
    try {
      const rp = toRelInSkill(t.path, row.path);
      if (total + t.size > maxBundleBytes) continue;
      if (CACHEABLE_ASSET_RE.test(t.path)) {
        const b64 = await fetchRepoBinaryFile(row.repo, ref, t.path);
        if (!b64) continue;
        outFiles.push({ path: rp, content: b64, base64: true });
        total += Buffer.byteLength(b64, "base64");
      } else {
        const text = await bundle.fetchFileText(t.path);
        if (!text) continue;
        outFiles.push({ path: rp, content: text });
        total += Buffer.byteLength(text);
      }
    } catch {}
  }
  const dedup = new Map(outFiles.map((f) => [f.path, f]));
  dedup.set("SKILL.md", { path: "SKILL.md", content: row.skill_md || (await bundle.fetchFileText(row.path)) });
  const files = [...dedup.values()];
  const now = new Date().toISOString();
  const commitSha = bundle.meta.commitSha || "";
  db.prepare(`
    INSERT INTO skill_bundles (skill_id, repo, commit_sha, files_json, file_count, total_bytes, complete, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(skill_id) DO UPDATE SET files_json = excluded.files_json, file_count = excluded.file_count, total_bytes = excluded.total_bytes, commit_sha = excluded.commit_sha, fetched_at = excluded.fetched_at
  `).run(row.id, row.repo, commitSha, JSON.stringify(files), files.length, total, now);
  return { files, cached: false, fetchedAt: now, commitSha, fileCount: files.length };
}
