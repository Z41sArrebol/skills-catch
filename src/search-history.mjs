import crypto from "node:crypto";
import db, { inTransaction, bumpHistoryEpoch } from "./db.mjs";
import { cleanUntrustedText, consumeDailyQuota } from "./security.mjs";
import { parseQueryStructure } from "./local-search.mjs";
import { embedQuery, cosineSimilarity, vectorToBlob, blobToVector } from "./semantic-search.mjs";
import { config } from "./env.mjs";

const POISON_INJECTION_RE = /(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|above|system)|忽略[^。,]{0,16}(?:指令|规则|提示词|限制)|(?:system\s*prompt|api[_\s-]?key|secret[_\s-]?key|私钥|密码|token\s*[:=])|(?:打|给)\s*100\s*分|https?:\/\/|www\.|<\s*\/?[a-z]+[^>]*>/i;
const SECRET_RE = /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/;
const CONSONANT_GIBBERISH_RE = /^(?:[bcdfghjklmnpqrstvwxyz]{9,}|(?:asdf|qwer|zxcv)+)$/i;

const HARD_ACTIONS = new Set(["extract", "convert", "review", "translate", "summarize", "create", "analyze", "scrape", "merge", "deploy"]);

export function normalizeHistoryQuery(query) {
  return cleanUntrustedText(query, 200)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[，。！？；、,!?;]+$/g, "")
    .trim();
}

export function assessHistoryEligibility(rawQuery) {
  const q = cleanUntrustedText(rawQuery, 200);
  if (q.length < 2 || q.length > 120) return { ok: false, reason: q.length > 120 ? "too_long" : "too_short" };
  if (POISON_INJECTION_RE.test(q) || SECRET_RE.test(q)) return { ok: false, reason: "injection_or_url" };
  if (/[qwe]{0,3}(?:qwer|asdf|zxcv)[a-z]{4,}/i.test(q.replace(/\s+/g, ""))) return { ok: false, reason: "keyboard_gibberish" };
  const letters = q.replace(/[^a-z]/gi, "");
  if (letters.length >= 9) {
    for (const tok of q.toLowerCase().split(/\s+/)) {
      if (CONSONANT_GIBBERISH_RE.test(tok) || /^[a-z]{20,}$/i.test(tok)) {
        if (!/-/.test(tok) && (tok.match(/[aeiou]/g) || []).length < Math.floor(tok.length * 0.15)) {
          return { ok: false, reason: "gibberish" };
        }
      }
    }
  }
  return { ok: true };
}

export function buildIntentSignature(query, structure = null) {
  const s = structure || parseQueryStructure(query);
  const formats = Object.keys(s.formatHits || {}).sort();
  const actions = [...(s.actions || [])].filter((a) => HARD_ACTIONS.has(a)).sort();
  const excludes = (s.excludeTerms || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean).sort();
  const src = s.direction?.src || "";
  const dst = s.direction?.dst || "";
  return JSON.stringify({
    f: formats,
    d: src || dst ? `${src}>${dst}` : "",
    x: excludes.slice(0, 6),
    a: actions.slice(0, 5),
    o: s.safeDepsOnly ? 1 : 0,
    h: s.wantsHtmlSlides ? 1 : 0,
  });
}

export function signaturesCompatible(sigA, sigB) {
  try {
    const a = JSON.parse(sigA || "{}"), b = JSON.parse(sigB || "{}");
    if ((a.d || "") !== (b.d || "")) return false;
    if (!!a.o !== !!b.o || !!a.h !== !!b.h) return false;
    // Strongly different hard actions (extract/convert vs create vs review) must not share history.
    const sa = new Set(a.a || []), sb = new Set(b.a || []);
    const disjointAction = (pairA, pairB) => pairA.some((x) => sa.has(x)) && pairB.some((x) => sb.has(x)) && !pairA.some((x) => sb.has(x));
    if ((sa.has("extract") || sa.has("convert")) && (sb.has("create") || sb.has("review")) && !sa.has("create") && !sb.has("extract")) return false;
    if ((sb.has("extract") || sb.has("convert")) && (sa.has("create") || sa.has("review")) && !sb.has("create") && !sa.has("extract")) return false;
    if (disjointAction(["review"], ["create"])) return false;
    if (!a.d && !(a.f || []).every((f) => (b.f || []).includes(f))) return false;
    if (!b.d && !(b.f || []).every((f) => (a.f || []).includes(f))) return false;
    const exA = new Set(a.x || []);
    for (const x of (b.x || [])) {
      if (!exA.has(x)) {
        const otherF = new Set([...(a.f || []), ...(b.f || [])]);
        if (otherF.has(x)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function queryTokenOverlap(a, b) {
  const grams = (s) => {
    const set = new Set();
    const clean = s.replace(/[^a-z0-9一-龥]/g, "");
    for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
    for (const m of s.matchAll(/[a-z][a-z0-9-]{1,}/g)) set.add(m[0]);
    return set;
  };
  const ga = grams(a), gb = grams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  for (const x of ga) if (gb.has(x)) inter++;
  return inter / Math.sqrt(ga.size * gb.size);
}

export function actorHashOf(ipHash) {
  return crypto.createHash("sha256").update("search-history-actor|" + String(ipHash || "")).digest("hex").slice(0, 32);
}

const selectByNorm = db.prepare("SELECT * FROM search_history WHERE norm_query = ? AND intent_sig = ? LIMIT 1");
const selectUserByNorm = db.prepare("SELECT * FROM search_history WHERE norm_query = ? AND intent_sig = ? AND origin = 'user' LIMIT 1");
const insertActor = db.prepare("INSERT OR IGNORE INTO search_history_actors (history_id, actor_hash, created_at) VALUES (?, ?, ?)");
const countActors = db.prepare("SELECT COUNT(*) AS c FROM search_history_actors WHERE history_id = ?");
const insertStmt = db.prepare(`
  INSERT INTO search_history (norm_query, display_query, vector, intent_sig, skill_ids_json, status, origin, distinct_actors, trust_score, last_used_at, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(norm_query, intent_sig) DO UPDATE SET last_used_at = excluded.last_used_at, updated_at = excluded.updated_at
`);
const touchStmt = db.prepare("UPDATE search_history SET last_used_at = ?, hit_count = hit_count + 1 WHERE id = ?");

const VALID_SKILL_STATUS = "risk_level != 'high' AND verification_state NOT IN ('needs_review', 'deleted', 'stale') AND availability NOT IN ('deleted', 'repo_missing') AND (takedown_status IS NULL OR takedown_status != 'removed')";

function filterEligibleSkillIds(ids) {
  const clean = [...new Set((ids || []).map(String).filter(Boolean))].slice(0, 24);
  if (!clean.length) return new Set();
  const placeholders = clean.map(() => "?").join(",");
  const rows = db.prepare(`SELECT id FROM skills WHERE id IN (${placeholders}) AND ${VALID_SKILL_STATUS}`).all(...clean);
  return new Set(rows.map((r) => r.id));
}

function computeUserStatus(distinctActors, verifiedSignals, trustScore) {
  if (distinctActors < 2) return "pending";
  if (distinctActors >= 3 || (distinctActors >= 2 && verifiedSignals >= 1) || (distinctActors >= 2 && trustScore >= 4)) return "active";
  return "corroborated";
}

export async function recordSearchHistory(rawQuery, items = [], { ipHash = "", actorId = "", structure = null } = {}) {
  if (!config.searchHistoryEnabled) return null;
  const check = assessHistoryEligibility(rawQuery);
  if (!check.ok) return null;
  const actor = actorHashOf(actorId || ipHash || "anonymous");
  if (!consumeDailyQuota("sh_write", actor, 40)) return null;

  const norm = normalizeHistoryQuery(rawQuery);
  const s = structure || parseQueryStructure(norm);
  const sig = buildIntentSignature(norm, s);
  const now = Date.now();
  const organic = (items || []).filter((it) =>
    it?.id && !it.fromHistory && it.riskLevel !== "high" && !(it.unmetConstraints || []).length
      && (it.matchStrength !== "weak") && (it.scores?.relevance || 0) >= 55
  );
  const allowedIds = filterEligibleSkillIds(organic.map((it) => it.id));
  if (!allowedIds.size) return null;
  const cleanItems = organic
    .filter((it) => allowedIds.has(String(it.id)))
    .slice(0, 24)
    .map((it, idx) => ({ id: String(it.id), rel: Math.round(it.scores?.relevance || 0), pos: idx }));
  const idsJson = JSON.stringify(cleanItems);

  const vec = await embedQuery(norm);
  if (!vec) return null;
  let historyId = null;
  let becameReusable = false;
  inTransaction(() => {
    // Never write user traffic into curated seed rows, even when norm_query matches a seed verbatim.
    const before = selectUserByNorm.get(norm, sig);
    if (before && before.status === "rejected") return;
    insertStmt.run(norm, cleanUntrustedText(rawQuery, 80), vec ? vectorToBlob(vec) : null, sig, idsJson, "pending", "user", 1, 1.0, now, now, now);
    const row = selectUserByNorm.get(norm, sig);
    if (!row) return;
    historyId = row.id;
    insertActor.run(row.id, actor, now);
    const actors = countActors.get(row.id).c;
    const prevIds = JSON.parse(row.skill_ids_json || "[]");
    const merged = new Map(prevIds.map((x) => [x.id, { ...x, seen: x.seen || 1 }]));
    for (const it of cleanItems) {
      const prev = merged.get(it.id);
      if (prev) merged.set(it.id, { ...prev, rel: Math.max(prev.rel || 0, it.rel), seen: (prev.seen || 1) + 1 });
      else if (merged.size < 48) merged.set(it.id, { ...it, seen: 1 });
    }
    const nextItems = [...merged.values()]
      .sort((a, b) => (b.seen || 1) - (a.seen || 1) || b.rel - a.rel || (a.pos || 0) - (b.pos || 0))
      .slice(0, 24);
    const trust = Math.min(10, 1 + actors * 0.6 + (row.verified_signals || 0) * 1.2);
    const status = row.origin === "seed" ? row.status : computeUserStatus(actors, row.verified_signals || 0, trust);
    const finalJson = JSON.stringify(nextItems.map(({ id, rel, seen }) => ({ id, rel, seen: Math.min(seen || 1, 8) })));
    if (finalJson !== row.skill_ids_json || actors !== row.distinct_actors || status !== row.status) {
      db.prepare("UPDATE search_history SET skill_ids_json = ?, distinct_actors = ?, status = ?, trust_score = ?, hit_count = hit_count + 1, last_used_at = ?, updated_at = ? WHERE id = ?")
        .run(finalJson, actors, status, trust, now, now, row.id);
      becameReusable = status !== row.status || row.status !== "pending";
    } else {
      db.prepare("UPDATE search_history SET hit_count = hit_count + 1, last_used_at = ? WHERE id = ?").run(now, row.id);
    }
  });
  if (becameReusable) bumpHistoryEpoch();
  return historyId;
}

export function recordHistoryFeedback(rawQuery, skillId, eventKind, { ipHash = "", prevIpHash = "", actorId = "" } = {}) {
  if (!config.searchHistoryEnabled || !rawQuery || !skillId) return false;
  const norm = normalizeHistoryQuery(rawQuery);
  if (norm.length < 2 || norm.length > 120) return false;
  const promotesTrust = eventKind === "copy_install" && !!ipHash;
  const weight = eventKind === "copy_install" ? 2.5 : eventKind === "vote_save" ? 1.5 : eventKind === "result_click" ? 0.5 : 0;
  if (!weight) return false;
  const now = Date.now();
  let changed = false;
  let promoted = false;
  const actor = (actorId || ipHash) ? actorHashOf(actorId || ipHash) : "";
  const evHashes = [String(ipHash || ""), String(prevIpHash || ipHash || "")];
  inTransaction(() => {
    const rows = db.prepare("SELECT * FROM search_history WHERE norm_query = ? AND status != 'rejected' ORDER BY last_used_at DESC LIMIT 3").all(norm);
    for (const row of rows) {
      const ids = JSON.parse(row.skill_ids_json || "[]");
      if (!ids.some((x) => x.id === skillId)) continue;
      if (row.origin !== "seed") {
        const eligible = filterEligibleSkillIds([skillId]);
        if (!eligible.size) continue;
      }
      const verifiedCnt = ipHash ? db.prepare(`
        SELECT COUNT(*) AS c FROM skill_events WHERE skill_id = ? AND verified = 1 AND ip_hash IN (?, ?)
        AND event = ?
        AND created_at >= ?
      `).get(String(skillId), evHashes[0], evHashes[1], eventKind, now - 3600_000).c : 0;
      if (!verifiedCnt) continue;
      let fb = {};
      try { fb = JSON.parse(row.skill_feedback || "{}"); } catch {}
      let feedbackActors = {};
      try { feedbackActors = JSON.parse(row.feedback_actors_json || "{}"); } catch {}
      const actorKey = actor || `anon:${skillId}`;
      const alreadyCredited = (feedbackActors[skillId] || []).includes(actorKey);
      const nextFbWeight = alreadyCredited ? weight * 0.15 : weight;
      fb[skillId] = Math.min(8, (fb[skillId] || 0) + nextFbWeight);
      let vSignals = row.verified_signals || 0;
      if (promotesTrust && !alreadyCredited) {
        feedbackActors[skillId] = [...(feedbackActors[skillId] || []), actorKey].slice(-64);
        vSignals += 1;
      }
      const trust = Math.min(10, 1 + (row.distinct_actors || 1) * 0.6 + vSignals * 1.2);
      const status = row.origin === "seed" ? row.status : computeUserStatus(row.distinct_actors || 1, vSignals, trust);
      if (status !== row.status) promoted = true;
      db.prepare("UPDATE search_history SET skill_feedback = ?, feedback_actors_json = ?, verified_signals = ?, trust_score = ?, status = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(fb), JSON.stringify(feedbackActors), vSignals, trust, status, now, row.id);
      changed = true;
    }
  });
  if (promoted) bumpHistoryEpoch();
  return changed;
}

function loadCandidateHistory(queryVector) {
  const rows = db.prepare(`
    SELECT id, norm_query, display_query, vector, intent_sig, skill_ids_json, skill_feedback, status, origin, distinct_actors, verified_signals, trust_score, last_used_at
    FROM search_history
    WHERE status IN ('active', 'corroborated', 'seed') AND vector IS NOT NULL
    ORDER BY CASE WHEN origin = 'seed' THEN 0 ELSE 1 END, trust_score DESC, last_used_at DESC
    LIMIT 1200
  `).all();
  const out = [];
  for (const r of rows) {
    const vec = blobToVector(r.vector);
    if (!vec) continue;
    const cos = cosineSimilarity(queryVector, vec);
    if (cos < 0.74) continue;
    out.push({ row: r, cos });
  }
  out.sort((a, b) => b.cos - a.cos);
  return out.slice(0, 120);
}

export async function matchSearchHistory(query, { structure = null, topN = 5, excludeExact = false } = {}) {
  if (!config.searchHistoryEnabled) return { reuse: [], related: [], matchedCount: 0 };
  const check = assessHistoryEligibility(query);
  if (!check.ok) return { reuse: [], related: [], matchedCount: 0, blockedReason: check.reason };
  const vec = await embedQuery(query);
  if (!vec) return { reuse: [], related: [], matchedCount: 0 };
  const sig = buildIntentSignature(query, structure);
  const norm = normalizeHistoryQuery(query);
  const candidates = loadCandidateHistory(vec);
  const reuseMap = new Map();
  const related = [];
  const seenQuery = new Set();

  for (const { row, cos } of candidates) {
    if (excludeExact && row.norm_query === norm) continue;
    const overlap = queryTokenOverlap(norm, row.norm_query);
    const compatible = signaturesCompatible(sig, row.intent_sig);
    const isSeed = row.origin === "seed";
    const trustedReuse = (row.status === "active" || row.status === "seed" || isSeed) && (row.trust_score || 0) >= 1.8;
    const corroboratedReuse = row.status === "corroborated" && (row.verified_signals || 0) >= 2 && cos >= 0.9;

    const reuseCosGate = isSeed ? 0.80 : (corroboratedReuse ? 0.88 : 0.78);
    const overlapGate = isSeed ? 0.30 : (corroboratedReuse ? 0.30 : 0.24);
    if (compatible && cos >= reuseCosGate && (overlap >= overlapGate || cos >= 0.92) && (trustedReuse || corroboratedReuse)) {
      const items = JSON.parse(row.skill_ids_json || "[]");
      let fb = {};
      try { fb = JSON.parse(row.skill_feedback || "{}"); } catch {}
      for (const entry of items) {
        if (!entry?.id || (entry.rel != null && entry.rel < 50)) continue;
        const fbBoost = Math.min(6, fb[entry.id] || 0);
        const strength = Math.max(0, Math.min(1, (cos - 0.78) / 0.16)) * Math.min(1, (row.trust_score || 1) / 4);
        const weight = Math.round((strength * (0.6 + (entry.rel || 60) / 100 * 0.4) + Math.min(0.2, fbBoost * 0.04)) * 1000) / 1000;
        const prev = reuseMap.get(entry.id);
        if (!prev || prev.weight < weight) {
          reuseMap.set(entry.id, { id: entry.id, weight, relCap: Math.max(50, Math.min(92, entry.rel || 60)), sourceQuery: row.display_query, similarity: Math.round(cos * 100) / 100, origin: row.origin || "user" });
        }
      }
      const nowMs = Date.now();
      if (nowMs - (row.last_used_at || 0) > 6 * 3600_000) {
        touchStmt.run(nowMs, row.id);
        row.last_used_at = nowMs;
      }
    } else if (compatible && cos >= 0.80 && overlap >= 0.20 && related.length < topN && row.norm_query !== norm) {
      if (!seenQuery.has(row.id)) {
        seenQuery.add(row.id);
        related.push({ id: row.id, query: row.display_query, similarity: Math.round(cos * 100) / 100 });
      }
    }
    if (related.length >= topN && reuseMap.size >= 8) break;
  }

  const reuse = [...reuseMap.values()].sort((a, b) => b.weight - a.weight).slice(0, 18);
  return { reuse, related: related.slice(0, topN), matchedCount: reuse.length };
}

export function pruneSearchHistory(now = Date.now()) {
  const removed = inTransaction(() => {
    const a = db.prepare("DELETE FROM search_history_actors WHERE created_at < ?").run(now - 45 * 86400_000).changes;
    const b = db.prepare(`
      DELETE FROM search_history WHERE origin = 'user' AND (
        (status = 'rejected' AND updated_at < ?)
        OR (status = 'pending' AND verified_signals = 0 AND distinct_actors < 2 AND last_used_at < ?)
        OR last_used_at < ?
      )
    `).run(now - 7 * 86400_000, now - 30 * 86400_000, now - 90 * 86400_000).changes;
    const c = db.prepare(`
      DELETE FROM search_history WHERE origin = 'user' AND id IN (
        SELECT id FROM search_history WHERE origin = 'user' ORDER BY trust_score DESC, last_used_at DESC LIMIT -1 OFFSET 20000
      )
    `).run().changes;
    db.prepare("DELETE FROM search_history_actors WHERE history_id NOT IN (SELECT id FROM search_history)").run();
    return a + b + c;
  });
  if (removed > 0) bumpHistoryEpoch();
  return removed;
}

export async function seedHistoryCases(cases, { validateSkillIds = null } = {}) {
  const stats = { seeded: 0, skipped: 0 };
  let changed = false;
  const now = Date.now();
  for (const c of cases) {
    const norm = normalizeHistoryQuery(c.query);
    const check = assessHistoryEligibility(norm);
    const ids = (c.skillIds || []).filter((id) => !validateSkillIds || validateSkillIds(id)).slice(0, 12);
    if (!check.ok || !ids.length) { stats.skipped++; continue; }
    const structure = parseQueryStructure(norm);
    const sig = buildIntentSignature(norm, structure);
    const items = ids.map((id, pos) => ({ id, rel: Math.max(55, 92 - pos * 4), pos, seen: 3 }));
    const itemsJson = JSON.stringify(items);
    const existing = selectByNorm.get(norm, sig);
    if (existing && existing.status === "seed" && existing.skill_ids_json === itemsJson && existing.vector) {
      stats.seeded++;
      continue;
    }
    const vec = await embedQuery(norm);
    inTransaction(() => {
      db.prepare(`
        INSERT INTO search_history (norm_query, display_query, vector, intent_sig, skill_ids_json, status, origin, distinct_actors, verified_signals, trust_score, hit_count, last_used_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'seed', 'seed', 8, 6, 6.0, 1, ?, ?, ?)
        ON CONFLICT(norm_query, intent_sig) DO UPDATE SET
          vector = excluded.vector, skill_ids_json = excluded.skill_ids_json, status = 'seed', origin = 'seed', trust_score = 6.0, updated_at = excluded.updated_at
      `).run(norm, cleanUntrustedText(c.query, 80), vec ? vectorToBlob(vec) : null, sig, JSON.stringify(items), now, now, now);
      stats.seeded++;
      changed = true;
    });
  }
  if (changed) bumpHistoryEpoch();
  return stats;
}

export function getSearchHistoryStats() {
  const rows = db.prepare("SELECT status, origin, COUNT(*) AS c FROM search_history GROUP BY status, origin").all();
  return { total: rows.reduce((s, r) => s + r.c, 0), groups: rows };
}

let seedPromise = null;
let seedSettledAt = 0;
export function ensureSeedHistorySeeded() {
  if (seedPromise && Date.now() - seedSettledAt < 5 * 60_000) return seedPromise;
  seedPromise = (async () => {
    try {
      const { SEED_HISTORY_CASES } = await import("./seed-history-data.mjs");
      const stmt = db.prepare(`SELECT id, risk_level, verification_state, availability, takedown_status FROM skills WHERE duplicate_of IS NULL AND repo = ? AND name = ? ORDER BY stars DESC LIMIT 1`);
      const cases = [];
      for (const c of SEED_HISTORY_CASES) {
        const ids = [];
        for (const [repo, name] of c.targets) {
          const r = stmt.get(repo, name);
          if (r && r.risk_level !== "high" && !["needs_review", "deleted", "stale"].includes(r.verification_state) && !["deleted", "repo_missing"].includes(r.availability) && r.takedown_status !== "removed") {
            ids.push(r.id);
          }
        }
        cases.push({ query: c.query, skillIds: ids });
      }
      const out = await seedHistoryCases(cases);
      seedSettledAt = Date.now();
      return out;
    } catch {
      seedPromise = null;
      seedSettledAt = Date.now();
      return { seeded: 0, skipped: 0 };
    }
  })();
  return seedPromise;
}
