import { canonicalPathRank } from "./local-search.mjs";
import db, { inTransaction } from "./db.mjs";

// Word 5-shingle Jaccard on the body (excluding frontmatter) detects mirrors/forks
// without relying on LLM-paraphrased summaries.
export function bodyShingles(md) {
  const body = String(md || "")
    .replace(/^---[\s\S]*?---/, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  const words = body.match(/[a-z0-9_-]{2,}|[一-龥]{2}/g) || [];
  const set = new Set();
  for (let i = 0; i < words.length; i++) set.add(words.slice(i, i + 5).join(" "));
  return set;
}

export function shingleJaccard(a, b) {
  const A = a instanceof Set ? a : bodyShingles(a);
  const B = b instanceof Set ? b : bodyShingles(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

export function normalizedSkillName(name) {
  return String(name || "").toLowerCase().replace(/[^a-z0-9一-龥]/g, "");
}

// Cross-repo merges are only safe when the SKILL.md implementations are near-identical
// (mirrors, forks, copies). Same name alone never merges distinct implementations.
export function canMergeCrossRepo(a, b) {
  if (a.repo === b.repo) return true;
  if (normalizedSkillName(a.name) === "skills") return false;
  return shingleJaccard(a.skill_md || "", b.skill_md || "") >= 0.38;
}

export function canMergePair(a, b) {
  if (a.id === b.id) return false;
  if (normalizedSkillName(a.name) === "skills") return false;
  const j = shingleJaccard(a.skill_md || "", b.skill_md || "");
  if (a.repo !== b.repo) {
    return j >= 0.38;
  }
  const rankDiff = Math.abs(canonicalPathRank(a.path) - canonicalPathRank(b.path));
  if (rankDiff >= 2) {
    // Same-named bench/example variants inside the same repo fold into the official skill.
    if (normalizedSkillName(a.name) === normalizedSkillName(b.name)) return j >= 0.45;
    return j >= 0.6;
  }
  return j >= 0.5 || (canonicalPathRank(a.path) === 4 && canonicalPathRank(b.path) === 4 && j >= 0.35);
}

export function compareCanonicalPreference(a, b) {
  const rankDiff = canonicalPathRank(a.path) - canonicalPathRank(b.path);
  if (rankDiff !== 0) return rankDiff;
  const starsDiff = (b.stars || 0) - (a.stars || 0);
  if (starsDiff !== 0) return starsDiff;
  return String(a.id).localeCompare(String(b.id));
}

// Re-link mentions for a skill from posts that explicitly mention its repo/path.
export function relinkMentionsFromPosts(skill) {
  const repoLow = skill.repo.toLowerCase();
  const rows = db.prepare("SELECT id, title, content FROM posts WHERE LOWER(title || ' ' || content) LIKE ?").all(`%${repoLow}%`);
  const ins = db.prepare("INSERT INTO mentions (skill_id, post_id, note) VALUES (?, ?, '') ON CONFLICT(skill_id, post_id) DO NOTHING");
  const skDir = skill.path.toLowerCase().replace(/\/skill\.md$/, "");
  const skLeaf = skDir.split("/").pop();
  for (const p of rows) {
    const text = (p.title + "\n" + p.content).toLowerCase();
    const repoEsc = repoLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const subRe = new RegExp(`github\\.com/${repoEsc}/(?:tree|blob)/[^/\\s]+/([^\\s"'<>),\\]]+)`, "gi");
    const subDirs = new Set();
    for (const m of text.matchAll(subRe)) {
      const sub = m[1].replace(/\/+$/, "");
      if (sub && sub !== "skills" && sub !== ".claude/skills" && sub !== "skill") subDirs.add(sub);
    }
    const rootMention = new RegExp(`github\\.com/${repoEsc}(?:\\s|$|[)"'<>\\]，。、；])`, "i").test(text)
      || new RegExp(`skills\\s+add\\s+(?:https?://github\\.com/)?${repoEsc}`).test(text);
    if (rootMention || !subDirs.size) {
      if (rootMention || text.includes(repoLow)) ins.run(skill.id, p.id);
      continue;
    }
    const matched = [...subDirs].some((sd) => {
      const cleanSd = sd.replace(/\/skill\.md$/i, "");
      return skDir === cleanSd || skDir.endsWith("/" + cleanSd) || cleanSd.endsWith("/" + skDir) || (cleanSd.split("/").length === 1 && skLeaf === cleanSd);
    });
    if (matched) ins.run(skill.id, p.id);
  }
}

// Deterministic, idempotent dedup pass: separates false historical merges and merges
// true mirror copies in canonical path order. Safe to run before LLM semantic dedup.
export function reconcileSkillMerges({ runId = null, preserve = null } = {}) {
  const all = db.prepare("SELECT id, repo, path, name, stars, skill_md, duplicate_of FROM skills").all();
  const byId = new Map(all.map((s) => [s.id, s]));
  // Union-Find ensures transitive components so repeated runs never oscillate.
  const uf = new Map(all.map((s) => [s.id, s.id]));
  const find = (x) => {
    let r = x;
    while (uf.get(r) !== r) r = uf.get(r);
    let c = x;
    while (uf.get(c) !== c) { const n = uf.get(c); uf.set(c, r); c = n; }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) uf.set(rb, ra);
  };

  // Keep only valid existing links as weak evidence
  for (const s of all) {
    if (s.duplicate_of && byId.has(s.duplicate_of) && canMergePair(byId.get(s.duplicate_of), s)) {
      union(s.id, s.duplicate_of);
    }
  }
  if (preserve) {
    const entries = preserve instanceof Map ? preserve.entries() : Object.entries(preserve);
    for (const [loserId, winnerId] of entries) {
      if (loserId !== winnerId && byId.has(loserId) && byId.has(winnerId)) union(loserId, winnerId);
    }
  }
  const groups = new Map();
  for (const s of all) {
    const key = normalizedSkillName(s.name);
    if (!key || key === "skills" || key.length < 2) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort(compareCanonicalPreference);
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        if (canMergePair(group[i], group[j])) union(group[i].id, group[j].id);
      }
    }
  }

  const components = new Map();
  for (const s of all) {
    const root = find(s.id);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(s);
  }
  const desiredParent = new Map();
  for (const members of components.values()) {
    if (members.length < 2) continue;
    members.sort(compareCanonicalPreference);
    const winner = members[0];
    for (const loser of members.slice(1)) desiredParent.set(loser.id, winner.id);
  }
  if (preserve) {
    const entries = preserve instanceof Map ? preserve.entries() : Object.entries(preserve);
    for (const [loserId, winnerId] of entries) {
      if (loserId !== winnerId && byId.has(loserId) && byId.has(winnerId)) desiredParent.set(loserId, winnerId);
    }
    const resolveWant = (id) => {
      let cur = desiredParent.get(id);
      const seen = new Set([id]);
      while (cur && desiredParent.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = desiredParent.get(cur);
      }
      return cur || null;
    };
    for (const id of [...desiredParent.keys()]) {
      const target = resolveWant(id);
      if (target && target !== id) desiredParent.set(id, target);
      else desiredParent.delete(id);
    }
  }
  let mergedCount = 0;
  let newlyMerged = 0;
  for (const s of all) {
    const want = desiredParent.get(s.id) || null;
    if (want && s.duplicate_of !== want) mergedCount++;
    if (want && s.duplicate_of !== want) newlyMerged++;
  }

  inTransaction(() => {
    const updDup = db.prepare("UPDATE skills SET duplicate_of = ? WHERE id = ?");
    const moveM = db.prepare("UPDATE OR IGNORE mentions SET skill_id = ? WHERE skill_id = ?");
    const delM = db.prepare("DELETE FROM mentions WHERE skill_id = ?");
    const toRelink = [];
    for (const s of all) {
      const want = desiredParent.get(s.id) || null;
      const cur = s.duplicate_of || null;
      if (want !== cur) {
        updDup.run(want, s.id);
        if (want) {
          moveM.run(want, s.id);
          delM.run(s.id);
        } else {
          toRelink.push(s);
        }
      }
    }
    for (const s of toRelink) relinkMentionsFromPosts(s);

    db.prepare(`INSERT INTO meta_kv (key, value) VALUES ('index_epoch', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run();
    db.prepare(`INSERT INTO meta_kv (key, value) VALUES ('list_epoch', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`).run();
  });

  return { mergedCount, newlyMerged, unmergedCount: Math.max(0, all.filter((s) => s.duplicate_of).length - desiredParent.size), totalDuplicates: desiredParent.size };
}
