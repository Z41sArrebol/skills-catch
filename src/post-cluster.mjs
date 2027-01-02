import crypto from "node:crypto";
import { db, inTransaction } from "./db/connection.mjs";

export const MIN_CLUSTER_SKELETON = 25;
export const CLUSTER_JACCARD_THRESHOLD = 0.85;

export function normalizeCopySkeleton(text) {
  let s = String(text || "").toLowerCase();
  s = s.replace(/https?:\/\/[^\s"'<>)\]，。；！]+/gi, " ");
  s = s.replace(/\b(?:www\.)?github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\S*/gi, " ");
  s = s.replace(/\bt\.co\/[a-z0-9]+\b/gi, " ");
  s = s.replace(/\brt\s*@[a-z0-9_]+\b/g, " ");
  s = s.replace(/@[a-z0-9_]{1,30}\b/g, " ");
  s = s.replace(/#[^\s#]+/g, " ");
  s = s.replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}]/gu, "");
  s = s.replace(/[\p{P}\p{S}]+/gu, "");
  s = s.replace(/\s+/g, "");
  return s.length >= MIN_CLUSTER_SKELETON ? s : "";
}

function trigrams(skeleton) {
  const grams = new Set();
  for (let i = 0; i <= skeleton.length - 3; i++) grams.add(skeleton.slice(i, i + 3));
  return grams;
}

function newClusterKey(skeleton) {
  return "ck:" + crypto.createHash("sha1").update(skeleton).digest("hex").slice(0, 16);
}

export function createPostClusterer(seedRows = []) {
  const reps = new Map();
  const gramIndex = new Map();

  const registerRep = (key, grams) => {
    if (!key || !grams.size || reps.has(key)) return;
    reps.set(key, grams);
    for (const g of grams) {
      let set = gramIndex.get(g);
      if (!set) gramIndex.set(g, (set = new Set()));
      set.add(key);
    }
  };

  for (const row of seedRows) {
    const skeleton = normalizeCopySkeleton(`${row.content || row.title || ""}`);
    if (skeleton) registerRep(row.cluster_key || newClusterKey(skeleton), trigrams(skeleton));
  }

  const matchOrCreate = (skeleton) => {
    if (!skeleton) return "";
    const grams = trigrams(skeleton);
    if (!grams.size) return "";
    const counts = new Map();
    for (const g of grams) {
      const keys = gramIndex.get(g);
      if (!keys) continue;
      for (const k of keys) counts.set(k, (counts.get(k) || 0) + 1);
    }
    let bestKey = "";
    let bestSim = 0;
    for (const [k, shared] of counts) {
      const sim = shared / (grams.size + reps.get(k).size - shared);
      if (sim >= CLUSTER_JACCARD_THRESHOLD && (sim > bestSim || (sim === bestSim && k < bestKey))) {
        bestSim = sim;
        bestKey = k;
      }
    }
    if (bestKey) return bestKey;
    const key = newClusterKey(skeleton);
    if (!reps.has(key)) registerRep(key, grams);
    return key;
  };

  return {
    keyForPost(post) {
      if (!post || post.platform !== "x") return "";
      const skeleton = normalizeCopySkeleton(post.content || post.title || "");
      return matchOrCreate(skeleton);
    },
    get size() { return reps.size; },
  };
}

let sharedClusterer = null;
const MAX_SHARED_CLUSTERS = 5000;

export function sharedClusterKeyForPost(post) {
  if (!post || post.platform !== "x") return "";
  if (post.cluster_key) return post.cluster_key;
  if (!sharedClusterer || sharedClusterer.size > MAX_SHARED_CLUSTERS) {
    const rows = db.prepare(`
      SELECT cluster_key, MIN(title) AS title, MIN(content) AS content
      FROM posts WHERE platform = 'x' AND cluster_key != '' GROUP BY cluster_key
    `).all();
    sharedClusterer = createPostClusterer(rows);
  }
  return sharedClusterer.keyForPost(post);
}

export function backfillPostClustersOnce() {
  const done = db.prepare("SELECT value FROM meta_kv WHERE key = 'cluster_backfill_v1'").get();
  if (done) return { ran: false, updated: 0 };
  const rows = db.prepare("SELECT id, platform, title, content FROM posts WHERE platform = 'x' ORDER BY COALESCE(created_at, fetched_at) ASC, id ASC").all();
  const clusterer = createPostClusterer();
  const updates = rows.map((r) => ({ id: r.id, key: clusterer.keyForPost(r) }));
  let updated = 0;
  inTransaction(() => {
    const upd = db.prepare("UPDATE posts SET cluster_key = ? WHERE id = ? AND cluster_key != ?");
    for (const u of updates) updated += upd.run(u.key, u.id, u.key).changes;
    db.prepare("INSERT INTO meta_kv (key, value) VALUES ('cluster_backfill_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
  });
  sharedClusterer = null;
  return { ran: true, updated };
}
