// Export a public, privacy-safe canonical skill snapshot for offline SkillBench evaluation.
import fs from "node:fs";
import path from "node:path";
import db, { listSkillsForSearch, getSkillSocialMetrics, getVotesMap } from "../src/db.mjs";
import { computeQualityScore } from "../src/scoring.mjs";
import { extractCapabilities, redactDeep, redactPersonalInfo } from "../src/capabilities.mjs";

const social = getSkillSocialMetrics();
const votes = getVotesMap();
const rows = listSkillsForSearch().map((r) => {
  const s = social.map.get(r.id) || {};
  return {
    id: r.id,
    repo: r.repo,
    path: r.path,
    name: r.name,
    summary: r.summary || "",
    category: r.category,
    tags: r.tags || "[]",
    needs: r.needs || "[]",
    deps: r.deps || "[]",
    install_cmd: r.install_cmd || "",
    clients: r.clients || "[]",
    security: redactPersonalInfo(r.security || ""),
    runtime: r.runtime || "",
    stars: r.stars || 0,
    repo_desc: r.repo_desc || "",
    pushed_at: r.pushed_at || "",
    discovery: r.discovery || "",
    updated_at: r.updated_at || "",
    md_quality: r.md_quality ?? computeQualityScore(r),
    availability: r.availability || "active",
    last_verified_at: r.last_verified_at || null,
    capabilities_json: JSON.stringify(redactDeep(r.capabilities_json ? JSON.parse(r.capabilities_json) : extractCapabilities(r.skill_md, JSON.parse(r.deps || "[]"), r.security || ""))),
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

fs.mkdirSync("evals", { recursive: true });
fs.writeFileSync(path.resolve("evals/skills-snapshot.json"), JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), skills: rows }));
db.close();
console.log(`Exported ${rows.length} canonical skills to evals/skills-snapshot.json`);
process.exit(0);
