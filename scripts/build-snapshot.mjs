// Export a public, privacy-safe canonical skill snapshot for offline SkillBench evaluation.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { computeQualityScore } from "../src/scoring.mjs";
import { extractCapabilities, redactDeep, redactPersonalInfo } from "../src/capabilities.mjs";
import { compactBodySections } from "../src/skill-sections.mjs";
import { LOCAL_INDEX_VERSION } from "../src/local-search.mjs";
import { parseFrontmatter } from "../src/pipeline/analyze.mjs";

const outPath = path.resolve("evals/skills-snapshot.json");
const dbFile = path.resolve(process.env.SKILLS_CATCH_DB_PATH || "data/skills.db");
const hasLocalDb = fs.existsSync(dbFile) && !process.env.SKILLS_CATCH_DATA_DIR;

function digestOfRows(rows) {
  const h = crypto.createHash("sha256");
  for (const r of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
    h.update(`${r.id}:${r.updated_at || ""}:${r.summary || ""}:${String(r.skill_md || "").length}\n`);
  }
  return h.digest("hex").slice(0, 32);
}

async function loadDbRows() {
  const { listSkillsForSearch, getSkillSocialMetrics, getVotesMap, default: db } = await import("../src/db.mjs");
  const social = getSkillSocialMetrics();
  const votes = getVotesMap();
  const rawRows = listSkillsForSearch();
  const digest = digestOfRows(rawRows);
  const rows = rawRows.map((r) => {
    const s = social.map.get(r.id) || {};
    let capsObj = null;
    try { capsObj = r.capabilities_json ? JSON.parse(r.capabilities_json) : null; } catch {}
    return {
      id: r.id,
      repo: r.repo,
      path: r.path,
      name: r.name,
      summary: r.summary || "",
      frontmatter_desc: redactPersonalInfo(parseFrontmatter(r.skill_md || "").description || "").slice(0, 300),
      category: r.category,
      tags: r.tags || "[]",
      needs: r.needs || "[]",
      deps: r.deps || "[]",
      install_cmd: r.install_cmd || "",
      clients: r.clients || "[]",
      security: redactPersonalInfo(r.security || ""),
      runtime: r.runtime || "",
      stars: r.stars || 0,
      repo_desc: redactPersonalInfo(r.repo_desc || ""),
      pushed_at: r.pushed_at || "",
      discovery: r.discovery || "",
      updated_at: r.updated_at || "",
      md_quality: r.md_quality ?? computeQualityScore(r),
      availability: r.availability || "active",
      last_verified_at: r.last_verified_at || null,
      verification_state: r.verification_state || "discovered",
      risk_level: r.risk_level || "unaudited",
      install_verified_at: r.install_verified_at || null,
      install_last_status: r.install_last_status || "",
      has_io_example: !!r.io_example_json,
      repo_archived: r.repo_archived || 0,
      body_sections: Object.fromEntries(Object.entries(compactBodySections(r.skill_md || "", 14000)).map(([k, v]) => [k, redactPersonalInfo(v)])),
      capabilities_json: JSON.stringify(redactDeep(capsObj || extractCapabilities(r.skill_md, JSON.parse(r.deps || "[]"), r.security || ""))),
      skill_md: redactPersonalInfo(String(r.skill_md || "").slice(0, 240)),
      social: {
        mentionsCount: s.mentionsCount || 0,
        platformCount: s.platformCount || 0,
        authorCount: s.authorCount || 0,
        socialAuthors: s.socialAuthors || 0,
        socialPlatforms: s.socialPlatforms || 0,
        engagement: s.engagement || 0,
        weightedEngagement: s.weightedEngagement || 0,
        specificMentions: s.specificMentions || 0,
        recencyWeight: s.recencyWeight || 0,
      },
      platforms: social.platforms.get(r.id) || [],
      votesUp: votes[r.id]?.up || 0,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
  db.close();
  return { rows, digest };
}

if (process.argv.includes("--check")) {
  const errors = [];
  if (!fs.existsSync(outPath)) errors.push("evals/skills-snapshot.json missing (run npm run snapshot)");
  else {
    const snap = JSON.parse(fs.readFileSync(outPath, "utf8"));
    if (!Array.isArray(snap.skills) || !snap.skills.length) errors.push("snapshot skills is empty");
    if (!snap.sourceDigest) errors.push("snapshot missing sourceDigest");
    if (snap.indexVersion !== LOCAL_INDEX_VERSION) errors.push(`snapshot indexVersion ${snap.indexVersion} != ${LOCAL_INDEX_VERSION}`);
    if (Array.isArray(snap.skills) && !snap.skills.every((s) => s.body_sections && typeof s.body_sections === "object")) {
      errors.push("snapshot rows missing body_sections (run npm run snapshot)");
    }
    if (hasLocalDb && snap.skills?.length) {
      const { digest } = await loadDbRows();
      if (digest !== snap.sourceDigest) errors.push("snapshot is stale relative to local data/skills.db (run npm run snapshot)");
    }
  }
  if (errors.length) {
    console.error("Snapshot check FAILED:\n  - " + errors.join("\n  - "));
    process.exit(1);
  }
  console.log(`Snapshot check OK (${LOCAL_INDEX_VERSION})`);
  process.exit(0);
}

const { rows, digest } = await loadDbRows();
fs.mkdirSync("evals", { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({
  version: 2,
  indexVersion: LOCAL_INDEX_VERSION,
  sourceDigest: digest,
  generatedAt: new Date().toISOString(),
  skills: rows,
}));
console.log(`Exported ${rows.length} canonical skills (digest ${digest}) to evals/skills-snapshot.json`);
process.exit(0);
