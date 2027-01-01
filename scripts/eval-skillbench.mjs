import fs from "node:fs";
import path from "node:path";
import { SCORING_VERSION, DEFAULT_WEIGHTS, computeColdStartAdjustment } from "../src/scoring.mjs";
import { LOCAL_INDEX_VERSION, buildSkillProfile, LocalHybridIndex, runLocalSearchCore } from "../src/local-search.mjs";
import { computeQualityScore, computeTrustScore, computeSocialScore, computeMaintainScore, computeCompositeScore, diversifyByRepo } from "../src/scoring.mjs";
import { extractCapabilities } from "../src/capabilities.mjs";

const useLlm = process.argv.includes("--llm");
const bodyOnlyOnly = process.argv.includes("--body-only");
const forceSnapshot = process.argv.includes("--snapshot");
const hasLocalDb = fs.existsSync(path.resolve("data/skills.db"));
const useSnapshot = forceSnapshot || !hasLocalDb || (!useLlm && process.env.SKILLBENCH_USE_DB !== "1");

const file = path.resolve(process.env.SKILLBENCH_FILE || "evals/skillbench.jsonl");
const rawCases = fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const includeExtra = process.argv.includes("--extra");
const onlyExtra = process.argv.includes("--extra-only");
const extraFile = path.resolve(process.env.SKILLBENCH_EXTRA_FILE || "evals/skillbench-extra.jsonl");
const allRawCases = includeExtra || onlyExtra
  ? (onlyExtra ? [] : rawCases).concat(fs.existsSync(extraFile) ? fs.readFileSync(extraFile, "utf8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)) : [])
  : rawCases;
const suiteFilter = process.env.SKILLBENCH_SUITE || "";
const activeCases = suiteFilter ? allRawCases.filter((c) => (c.suite || "core") === suiteFilter) : allRawCases;

const ids = new Set();
for (const [i, c] of activeCases.entries()) {
  if (!c.caseId || !c.query || !Array.isArray(c.relevant) || (!c.relevant.length && c.expectEmpty !== true)) {
    throw new Error(`line ${i + 1}: invalid case (requires caseId, query, relevant[] unless expectEmpty)`);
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
const rowKey = (r) => `${r.repo}#${r.path}`;

function makeBodyOnlyRows(allRows) {
  return allRows.map((r) => {
    let sections = {};
    try { sections = typeof r.body_sections === "string" ? JSON.parse(r.body_sections) : (r.body_sections || {}); } catch {}
    if (!sections.overview && r.skill_md) sections = { ...sections, overview: r.skill_md };
    return {
      ...r,
      summary: "",
      repo_desc: "",
      tags: "[]",
      needs: "[]",
      body_sections: sections,
    };
  });
}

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
      scores: { ...parts, coldAdjust: computeColdStartAdjustment(row), total: computeCompositeScore(parts) + computeColdStartAdjustment(row) },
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

const bodyRows = makeBodyOnlyRows(rows);
const bodyRowById = new Map(bodyRows.map((r) => [r.id, r]));
const bodyIndex = new LocalHybridIndex(bodyRows.map((r) => buildSkillProfile(r)));
const bodySearchRunner = async (query) => {
  const decorate = (row, rel100) => {
    const parts = {
      relevance: rel100,
      trust: computeTrustScore(row.stars, row.path),
      social: computeSocialScore({ ...(row.social || {}), votesUp: row.votesUp || 0 }),
      maintain: computeMaintainScore(row.pushed_at),
      quality: computeQualityScore(row),
    };
    return {
      id: row.id, repo: row.repo, path: row.path, name: row.name, summary: "", category: row.category,
      scores: { ...parts, coldAdjust: computeColdStartAdjustment(row), total: computeCompositeScore(parts) + computeColdStartAdjustment(row) },
    };
  };
  const core = runLocalSearchCore(query, bodyRows, decorate, { index: bodyIndex, diversifyByRepo, candidateLimit: 48 });
  return { items: core.items, recallTopIds: core.recallTopIds, stages: { corpus: bodyRows.length, recalled: core.items.length, reranked: 0 } };
};

const canonSet = new Set(rows.map((r) => `${r.repo}#${r.path}`));
const resolveKey = (k) => canonicalKeyByAnyKey.get(k) || k;
for (const c of activeCases) {
  for (const k of (c.relevant || []).map(resolveKey)) {
    if (!canonSet.has(k)) throw new Error(`${c.caseId}: gold relevant canonical skill missing: ${k}`);
  }
  for (const k of [...(c.acceptable || []), ...(c.irrelevant || [])].map(resolveKey)) {
    if (!canonSet.has(k)) throw new Error(`${c.caseId}: label canonical skill missing: ${k}`);
  }
}

const results = [];
for (const c of activeCases) {
  const relKeys = new Set((c.relevant || []).map(resolveKey));
  const accKeys = new Set((c.acceptable || []).map(resolveKey));
  const irrKeys = new Set((c.irrelevant || []).map(resolveKey));
  const expectEmpty = c.expectEmpty === true;

  const evalOne = (out, rowLookup, skipExplanations = false) => {
    const top = (out.items || []).slice(0, 10);
    if (expectEmpty) {
      const unwanted = irrKeys.size ? top.filter((s) => irrKeys.has(rowKey(s))) : top;
      return {
        recallHitAt20: unwanted.length === 0 ? 1 : 0,
        hitAt3: unwanted.length === 0 ? 1 : 0,
        hitAt10: unwanted.length === 0 ? 1 : 0,
        rr: unwanted.length === 0 ? 1 : 0, ndcg: unwanted.length === 0 ? 1 : 0,
        falsePosTop10: unwanted.map((s) => `${s.name}(${s.scores.total})`),
        unmetCount: 0, returnedCount: top.length,
        explainedCount: top.length,
        top3: top.slice(0, 3).map((s) => `${s.name}(${s.scores.total},rel=${s.scores.relevance})`),
      };
    }
    const recallList = out.recallTopIds || top.map((s) => ({ id: s.id }));
    const recallKeys = recallList.slice(0, 20).map((r) => {
      const row = rowLookup(r.id);
      return row ? rowKey(row) : "";
    });
    const recallHitAt20 = recallKeys.some((k) => relKeys.has(k)) ? 1 : 0;
    const rankOfFirstRel = top.findIndex((s) => relKeys.has(rowKey(s)));
    const rr = rankOfFirstRel === -1 ? 0 : 1 / (rankOfFirstRel + 1);
    const hitAt3 = top.slice(0, 3).some((s) => relKeys.has(rowKey(s))) ? 1 : 0;
    const hitAt10 = top.some((s) => relKeys.has(rowKey(s))) ? 1 : 0;
    const hardNegs = top.filter((s) => irrKeys.has(rowKey(s))).map((s) => `${s.name}(${s.scores.total})`);
    const unmetCount = top.filter((s) => (s.unmetConstraints || []).length > 0).length;
    const explainedCount = top.filter((s) => (s.matchedTerms && s.matchedTerms.length > 0) || (s.reason && s.reason.length > 0)).length;
    const dcg = top.slice(0, 5).reduce((sum, s, i) => {
      const k = rowKey(s);
      const g = relKeys.has(k) ? 1 : (accKeys.has(k) ? 0.5 : 0);
      return sum + g / Math.log2(i + 2);
    }, 0);
    const idealGains = [...Array(relKeys.size).fill(1), ...Array((c.acceptable || []).length).fill(0.5)].sort((a, b) => b - a).slice(0, 5);
    const idcg = idealGains.reduce((sum, g, i) => sum + g / Math.log2(i + 2), 0) || 1;
    return {
      recallHitAt20, hitAt3, hitAt10, rr, ndcg: dcg / idcg,
      falsePosTop10: hardNegs, unmetCount, returnedCount: top.length,
      explainedCount: skipExplanations ? top.length : explainedCount,
      top3: top.slice(0, 3).map((s) => `${s.name}(${s.scores.total},rel=${s.scores.relevance})`),
    };
  };

  if (!bodyOnlyOnly && !c.bodyOnly) {
    const out = await searchRunner(c.query);
    results.push({ caseId: c.caseId, split: c.split || "dev", suite: c.suite || "core", expectEmpty, query: c.query, bodyOnly: false, stages: out.stages, ...evalOne(out, (id) => rows.find((x) => x.id === id)) });
  }
  if (c.bodyOnly && !onlyExtra && !c.suite) {
    const out = await bodySearchRunner(c.query);
    results.push({ caseId: c.caseId + ":body", baseCaseId: c.caseId, split: c.split, query: c.query, bodyOnly: true, stages: out.stages, ...evalOne(out, (id) => bodyRowById.get(id), true) });
  }
}

function summarize(list, label) {
  const n = list.length || 1;
  const sum = (f) => list.reduce((s, r) => s + f(r), 0);
  return {
    label,
    n: list.length,
    recallHitAt20: Number((sum((r) => r.recallHitAt20) / n * 100).toFixed(1)),
    hitAt3: Number((sum((r) => r.hitAt3) / n * 100).toFixed(1)),
    hitAt10: Number((sum((r) => r.hitAt10 || 0) / n * 100).toFixed(1)),
    mrr: Number((sum((r) => r.rr) / n).toFixed(3)),
    ndcg5: Number((sum((r) => r.ndcg) / n * 100).toFixed(1)),
    hardNegInTop10Rate: Number((list.filter((r) => r.falsePosTop10.length > 0).length / n * 100).toFixed(1)),
    unmetConstraintRate: Number((sum((r) => r.unmetCount) / Math.max(1, sum((r) => r.returnedCount)) * 100).toFixed(1)),
    explainCoverage: Number((sum((r) => r.explainedCount) / Math.max(1, sum((r) => r.returnedCount)) * 100).toFixed(1)),
  };
}

const primary = results.filter((r) => !r.bodyOnly && (r.suite || "core") === "core");
const bodyResults = results.filter((r) => r.bodyOnly);
const dev = primary.filter((r) => r.split !== "holdout");
const hold = primary.filter((r) => r.split === "holdout");
const summaries = bodyOnlyOnly
  ? [
      summarize(bodyResults, "body-only-all"),
      ...(bodyResults.some((r) => r.split !== "holdout") ? [summarize(bodyResults.filter((r) => r.split !== "holdout"), "body-only-dev")] : []),
      ...(bodyResults.some((r) => r.split === "holdout") ? [summarize(bodyResults.filter((r) => r.split === "holdout"), "body-only-holdout")] : []),
    ]
  : [summarize(primary, "all"), summarize(dev, "development"), summarize(hold, "holdout"), ...(bodyResults.length ? [summarize(bodyResults, "body-only"), summarize(bodyResults.filter((r) => r.split === "holdout"), "body-only-hold")] : [])];
console.log(`mode=${useSnapshot ? "snapshot" : (useLlm ? "llm" : "db-local")} (${summaries[0].n} cases)`);
for (const s of summaries) {
  console.log(`${s.label.padEnd(18)} n=${String(s.n).padEnd(3)} Hit@3=${s.hitAt3}%  Hit@10=${s.hitAt10}%  RecallHit@20=${s.recallHitAt20}%  MRR=${s.mrr}  nDCG@5=${s.ndcg5}%  hardNeg=${s.hardNegInTop10Rate}%  unmet=${s.unmetConstraintRate}%`);
}

const failures = results.filter((r) => !r.bodyOnly && (!r.hitAt3 || (!r.expectEmpty && r.falsePosTop10.length)));
if (failures.length) {
  console.log(`\n--- Imperfect cases (${failures.length}) ---`);
  for (const r of failures) {
    console.log(`${r.caseId} [${r.suite || "core"}/${r.split}] "${r.query}"  hit3=${r.hitAt3} fp=${r.falsePosTop10.join(",") || "-"}`);
    console.log(`   top3: ${r.top3.join(" | ")}`);
  }
}

const extraSuites = [...new Set(results.map((r) => r.suite || "core"))].filter((s) => s !== "core");
const extraSummaries = extraSuites.map((s) => summarize(results.filter((r) => (r.suite || "core") === s && !r.bodyOnly), "suite:" + s));
for (const s of extraSummaries) {
  console.log(`${s.label.padEnd(24)} n=${String(s.n).padEnd(3)} Hit/Pass@3=${s.hitAt3}%  Hit/Pass@10=${s.hitAt10}%  hardNeg=${s.hardNegInTop10Rate}%`);
}

fs.mkdirSync("logs", { recursive: true });
fs.writeFileSync("logs/skillbench-last.json", JSON.stringify({
  version: SCORING_VERSION, indexVersion: LOCAL_INDEX_VERSION, weights: DEFAULT_WEIGHTS,
  indexEpoch, mode: useSnapshot ? "snapshot" : (useLlm ? "llm" : "local"),
  at: new Date().toISOString(), summaries, extraSummaries, cases: results,
}, null, 2));

if (process.argv.includes("--gate")) {
  const all = summarize(primary, "all");
  const holdoutSummary = summarize(hold, "holdout");
  const bodyAll = summarize(bodyResults, "body-only");
  const bodyHold = summarize(bodyResults.filter((r) => r.split === "holdout"), "body-only-hold");
  const failuresMsg = [];
  if (all.hitAt3 < 94) failuresMsg.push(`all Hit@3 ${all.hitAt3}% < 94%`);
  if (holdoutSummary.hitAt3 < 91) failuresMsg.push(`holdout Hit@3 ${holdoutSummary.hitAt3}% < 91%`);
  if (all.hardNegInTop10Rate > 5) failuresMsg.push(`all hardNegInTop10Rate ${all.hardNegInTop10Rate}% > 5%`);
  if (all.explainCoverage < 90) failuresMsg.push(`explainCoverage ${all.explainCoverage}% < 90%`);
  if (bodyResults.length) {
    if (bodyAll.recallHitAt20 < 80) failuresMsg.push(`body-only RecallHit@20 ${bodyAll.recallHitAt20}% < 80%`);
    if (bodyAll.hitAt10 < 65) failuresMsg.push(`body-only Hit@10 ${bodyAll.hitAt10}% < 65%`);
    if (bodyHold.recallHitAt20 < 75) failuresMsg.push(`body-only holdout RecallHit@20 ${bodyHold.recallHitAt20}% < 75%`);
  }
  if (failuresMsg.length) {
    console.error("\nSkillBench quality gate FAILED:\n  - " + failuresMsg.join("\n  - "));
    process.exit(1);
  }
  console.log("\nSkillBench quality gate PASSED.");
}
