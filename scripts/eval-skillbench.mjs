import fs from "node:fs";
import path from "node:path";
import { SCORING_VERSION, DEFAULT_WEIGHTS } from "../src/scoring.mjs";
import { LOCAL_INDEX_VERSION, buildSkillProfile, LocalHybridIndex, runLocalSearchCore } from "../src/local-search.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore, computeCompositeScore, diversifyByRepo } from "../src/scoring.mjs";
import { extractCapabilities } from "../src/capabilities.mjs";

const useLlm = process.argv.includes("--llm");
const forceSnapshot = process.argv.includes("--snapshot");
const hasLocalDb = fs.existsSync(path.resolve("data/skills.db"));
const useSnapshot = forceSnapshot || !hasLocalDb || (!useLlm && process.env.SKILLBENCH_USE_DB !== "1");

const file = path.resolve(process.env.SKILLBENCH_FILE || "evals/skillbench.jsonl");
const rawCases = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));

const ids = new Set();
for (const [i, c] of rawCases.entries()) {
  if (!c.caseId || !c.query || !Array.isArray(c.relevant) || !c.relevant.length) {
    throw new Error(`line ${i + 1}: invalid case (requires caseId, query, non-empty relevant[])`);
  }
  if (ids.has(c.caseId)) throw new Error(`duplicate caseId: ${c.caseId}`);
  ids.add(c.caseId);
  for (const [a, b] of [["relevant", "acceptable"], ["relevant", "irrelevant"], ["acceptable", "irrelevant"]]) {
    const bset = new Set(c[b] || []);
    const overlap = (c[a] || []).filter((x) => bset.has(x));
    if (overlap.length) throw new Error(`${c.caseId}: labels overlap between ${a} and ${b}: ${overlap.join(", ")}`);
  }
}

const safeParse = (v) => { try { return JSON.parse(v || "[]"); } catch { return []; } };

let rows = [];
const canonicalKeyByAnyKey = new Map();
let indexEpoch = "snapshot";
let searchRunner;
let sharedIndex;

if (useSnapshot) {
  const snapPath = path.resolve(process.env.SKILLBENCH_SNAPSHOT || "evals/skills-snapshot.json");
  const snap = JSON.parse(fs.readFileSync(snapPath, "utf8"));
  rows = snap.skills;
  for (const r of rows) canonicalKeyByAnyKey.set(`${r.repo}#${r.path}`, `${r.repo}#${r.path}`);
  const profiles = rows.map((r) => buildSkillProfile(r));
  sharedIndex = new LocalHybridIndex(profiles);
  const decorate = (row, rel100, reason) => {
    const socialRaw = row.social || {};
    const votesUp = row.votesUp || 0;
    const parts = {
      relevance: rel100,
      trust: computeTrustScore(row.stars, row.path),
      social: computeSocialScore({ ...socialRaw, votesUp }),
      maintain: computeMaintainScore(row.pushed_at),
      quality: computeQualityScore(row),
    };
    return {
      id: row.id, repo: row.repo, path: row.path, name: row.name, summary: row.summary, category: row.category,
      scores: { ...parts, total: computeCompositeScore(parts) },
      capabilities: row.capabilities_json ? JSON.parse(row.capabilities_json) : extractCapabilities(row.skill_md || "", safeParse(row.deps), row.security),
    };
  };
  searchRunner = async (query) => {
    const core = runLocalSearchCore(query, rows, decorate, { index: sharedIndex, diversifyByRepo, candidateLimit: 48 });
    return { items: core.items, recallTopIds: core.recallTopIds, stages: { corpus: rows.length, recalled: core.items.length, reranked: 0 } };
  };
} else {
  const dbMod = await import("../src/db.mjs");
  const { naturalSearch, getSearchIndex } = await import("../src/search.mjs");
  const db = dbMod.default;
  indexEpoch = String(dbMod.getIndexEpoch());
  const allSkills = db.prepare("SELECT id, repo, path, duplicate_of FROM skills").all();
  const byKey = new Map(allSkills.map((s) => [`${s.repo}#${s.path}`, s]));
  const byId = new Map(allSkills.map((s) => [s.id, s]));
  for (const [k, s] of byKey) {
    let cur = s;
    const seen = new Set();
    while (cur.duplicate_of && byId.has(cur.duplicate_of) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.duplicate_of);
    }
    canonicalKeyByAnyKey.set(k, `${cur.repo}#${cur.path}`);
  }
  rows = dbMod.listSkillsForSearch();
  sharedIndex = getSearchIndex(rows);
  searchRunner = (query) => naturalSearch(query, { forceRerank: useLlm, cache: false, skipCache: true, rows, index: sharedIndex });
}

const canonSet = new Set(rows.map((r) => `${r.repo}#${r.path}`));
const resolveKey = (k) => canonicalKeyByAnyKey.get(k) || k;
for (const c of rawCases) {
  for (const k of c.relevant.map(resolveKey)) {
    if (!canonSet.has(k)) throw new Error(`${c.caseId}: gold relevant canonical skill missing: ${k}`);
  }
}

const results = [];
for (const c of rawCases) {
  const out = await searchRunner(c.query);
  const top = (out.items || []).slice(0, 10);
  const recallList = out.recallTopIds || top.map((s) => ({ id: s.id, unmet: s.unmetConstraints || [] }));
  const recallKeys = recallList.slice(0, 20).map((r) => {
    const row = rows.find((x) => x.id === r.id);
    return row ? `${row.repo}#${row.path}` : "";
  });
  const relKeys = new Set(c.relevant.map(resolveKey));
  const accKeys = new Set((c.acceptable || []).map(resolveKey));
  const irrKeys = new Set((c.irrelevant || []).map(resolveKey));

  const recallHitAt20 = recallKeys.some((k) => relKeys.has(k)) ? 1 : 0;
  const rankOfFirstRel = top.findIndex((s) => relKeys.has(`${s.repo}#${s.path}`));
  const rr = rankOfFirstRel === -1 ? 0 : 1 / (rankOfFirstRel + 1);
  const hitAt3 = top.slice(0, 3).some((s) => relKeys.has(`${s.repo}#${s.path}`)) ? 1 : 0;
  const hardNegs = top.filter((s) => irrKeys.has(`${s.repo}#${s.path}`)).map((s) => `${s.name}(${s.scores.total})`);
  const unmetCount = top.filter((s) => (s.unmetConstraints || []).length > 0).length;
  const explainedCount = top.filter((s) => (s.matchedTerms && s.matchedTerms.length > 0) || (s.reason && s.reason.length > 0)).length;

  const dcg = top.slice(0, 5).reduce((sum, s, i) => {
    const k = `${s.repo}#${s.path}`;
    const g = relKeys.has(k) ? 1 : (accKeys.has(k) ? 0.5 : 0);
    return sum + g / Math.log2(i + 2);
  }, 0);
  const idealGains = [...Array(relKeys.size).fill(1), ...Array((c.acceptable || []).length).fill(0.5)].sort((a, b) => b - a).slice(0, 5);
  const idcg = idealGains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0) || 1;

  results.push({
    caseId: c.caseId,
    split: c.split,
    query: c.query,
    recallHitAt20,
    hitAt3,
    rr,
    ndcg: dcg / idcg,
    stages: out.stages,
    falsePosTop10: hardNegs,
    unmetCount,
    returnedCount: top.length,
    explainedCount,
    top3: top.slice(0, 3).map((s) => `${s.name}(${s.scores.total},rel=${s.scores.relevance})`),
  });
}

function summarize(list, label) {
  const n = list.length || 1;
  const sum = (f) => list.reduce((s, r) => s + f(r), 0);
  return {
    label,
    n: list.length,
    recallHitAt20: Number((sum((r) => r.recallHitAt20) / n * 100).toFixed(1)),
    hitAt3: Number((sum((r) => r.hitAt3) / n * 100).toFixed(1)),
    mrr: Number((sum((r) => r.rr) / n).toFixed(3)),
    ndcg5: Number((sum((r) => r.ndcg) / n * 100).toFixed(1)),
    hardNegInTop10Rate: Number((list.filter((r) => r.falsePosTop10.length > 0).length / n * 100).toFixed(1)),
    unmetConstraintRate: Number((sum((r) => r.unmetCount) / Math.max(1, sum((r) => r.returnedCount)) * 100).toFixed(1)),
    explainCoverage: Number((sum((r) => r.explainedCount) / Math.max(1, sum((r) => r.returnedCount)) * 100).toFixed(1)),
  };
}

const dev = results.filter((r) => r.split !== "holdout");
const hold = results.filter((r) => r.split === "holdout");
const summaries = [summarize(results, "all"), summarize(dev, "development"), summarize(hold, "holdout")];
console.log(`mode=${useSnapshot ? "snapshot" : (useLlm ? "llm" : "db-local")} (${summaries[0].n} cases)`);
for (const s of summaries) {
  console.log(`${s.label.padEnd(12)} Hit@3=${s.hitAt3}%  RecallHit@20=${s.recallHitAt20}%  MRR=${s.mrr}  nDCG@5=${s.ndcg5}%  hardNeg=${s.hardNegInTop10Rate}%  unmet=${s.unmetConstraintRate}%  explain=${s.explainCoverage}%`);
}

const failures = results.filter((r) => !r.hitAt3 || r.falsePosTop10.length);
if (failures.length) {
  console.log(`\n--- Imperfect cases (${failures.length}) ---`);
  for (const r of failures) {
    console.log(`${r.caseId} [${r.split}] "${r.query}"  hit3=${r.hitAt3} fp=${r.falsePosTop10.join(",") || "-"}`);
    console.log(`   top3: ${r.top3.join(" | ")}`);
  }
}

fs.mkdirSync("logs", { recursive: true });
fs.writeFileSync("logs/skillbench-last.json", JSON.stringify({
  version: SCORING_VERSION, indexVersion: LOCAL_INDEX_VERSION, weights: DEFAULT_WEIGHTS,
  indexEpoch, mode: useSnapshot ? "snapshot" : (useLlm ? "llm" : "local"),
  at: new Date().toISOString(), summaries, cases: results,
}, null, 2));

if (process.argv.includes("--gate")) {
  const all = summaries[0];
  const holdoutSummary = summaries[2];
  const failuresMsg = [];
  if (all.hitAt3 < 94) failuresMsg.push(`all Hit@3 ${all.hitAt3}% < 94%`);
  if (holdoutSummary.hitAt3 < 91) failuresMsg.push(`holdout Hit@3 ${holdoutSummary.hitAt3}% < 91%`);
  if (all.hardNegInTop10Rate > 5) failuresMsg.push(`all hardNegInTop10Rate ${all.hardNegInTop10Rate}% > 5%`);
  if (all.explainCoverage < 90) failuresMsg.push(`explainCoverage ${all.explainCoverage}% < 90%`);
  if (failuresMsg.length) {
    console.error("\nSkillBench quality gate FAILED:\n  - " + failuresMsg.join("\n  - "));
    process.exit(1);
  }
  console.log("\nSkillBench quality gate PASSED.");
}
