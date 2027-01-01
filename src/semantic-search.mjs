import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { config, ROOT } from "./env.mjs";
import db, { DATA_DIR } from "./db.mjs";

export const EMBED_VERSION = "bge-small-zh-v1.5-q8-text-v3";
export const EMBED_DIM = 512;

let extractorPromise = null;
let initError = "";
let matrixCache = { key: "", ids: [], matrix: null, hashes: new Map() };
let buildChain = Promise.resolve();
const embedHighQueue = [];
const embedLowQueue = [];
let embedWorkerRunning = false;
const queryVecCache = new Map();

const VEC_JSON = path.join(DATA_DIR, "semantic-vectors.json");
const VEC_BIN = path.join(DATA_DIR, "semantic-vectors.bin");

function modelDir() {
  if (config.semanticModelPath) return path.resolve(config.semanticModelPath);
  const inData = path.join(DATA_DIR, "models");
  if (fs.existsSync(inData)) return inData;
  return path.join(ROOT, "data", "models");
}

function localModelAvailable() {
  const base = path.join(modelDir(), config.semanticModelId);
  return fs.existsSync(path.join(base, "config.json"))
    && (fs.existsSync(path.join(base, "onnx", "model_quantized.onnx")) || fs.existsSync(path.join(base, "onnx", "model.onnx")));
}

async function getExtractor() {
  if (!config.semanticSearchEnabled) throw new Error("semantic_search_disabled");
  if (!extractorPromise) {
    extractorPromise = (async () => {
      const { env, pipeline } = await import("@huggingface/transformers");
      env.allowLocalModels = true;
      env.allowRemoteModels = !!config.semanticAllowDownload;
      env.localModelPath = modelDir() + path.sep;
      env.cacheDir = modelDir();
      const threads = Math.max(1, Math.min(4, Number(config.semanticThreads) || Math.min(4, os.cpus().length || 2)));
      const opts = {
        dtype: "q8",
        session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
      };
      if (config.semanticAllowDownload) {
        env.remoteHost = process.env.SEMANTIC_REMOTE_HOST || "https://hf-mirror.com";
      }
      try {
        return await pipeline("feature-extraction", config.semanticModelId, opts);
      } catch (e) {
        if (!config.semanticAllowDownload || env.remoteHost === "https://huggingface.co") throw e;
        env.remoteHost = "https://huggingface.co";
        return pipeline("feature-extraction", config.semanticModelId, opts);
      }
    })().catch((e) => {
      initError = e.message || String(e);
      extractorPromise = null;
      throw e;
    });
  }
  return extractorPromise;
}

function parseArr(v) {
  try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}

export function buildSkillEmbedText(row) {
  const needs = parseArr(row.needs).slice(0, 5).join("；");
  const tags = parseArr(row.tags).slice(0, 6).join("、");
  const fmDesc = (String(row.skill_md || "").match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1] || row.frontmatter_desc || "").slice(0, 240);
  const parts = [row.name || "", row.summary || row.repo_desc || ""];
  if (fmDesc) parts.push(fmDesc);
  if (needs) parts.push(`适用场景：${needs}`);
  if (tags) parts.push(`关键词：${tags}`);
  return parts.filter(Boolean).join("\n").slice(0, 512);
}

function textHash(text) {
  return crypto.createHash("sha1").update(`${EMBED_VERSION}|${text}`).digest("hex").slice(0, 16);
}

function loadStoredVectors() {
  try {
    if (!fs.existsSync(VEC_JSON) || !fs.existsSync(VEC_BIN)) return null;
    const meta = JSON.parse(fs.readFileSync(VEC_JSON, "utf8"));
    if (meta.version !== EMBED_VERSION || meta.dim !== EMBED_DIM || !Array.isArray(meta.ids) || !Array.isArray(meta.hashes)) return null;
    const buf = fs.readFileSync(VEC_BIN);
    if (buf.byteLength !== meta.ids.length * EMBED_DIM * 4) return null;
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return { ids: meta.ids, hashes: meta.hashes, matrix: new Float32Array(ab) };
  } catch {
    return null;
  }
}

function saveStoredVectors(ids, hashes, matrix) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const suffix = `.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpBin = VEC_BIN + suffix;
  const tmpJson = VEC_JSON + suffix;
  fs.writeFileSync(tmpBin, Buffer.from(matrix.buffer, matrix.byteOffset, matrix.byteLength));
  fs.writeFileSync(tmpJson, JSON.stringify({ version: EMBED_VERSION, dim: EMBED_DIM, ids, hashes }));
  fs.renameSync(tmpBin, VEC_BIN);
  fs.renameSync(tmpJson, VEC_JSON);
}

// Single ONNX worker with a priority lane: foreground user queries jump ahead of
// queued background index batches instead of waiting behind the whole FIFO chain,
// while avoiding concurrent InferenceSession.run calls on one shared pipeline.
async function drainEmbedQueue() {
  if (embedWorkerRunning) return;
  embedWorkerRunning = true;
  try {
    while (embedHighQueue.length || embedLowQueue.length) {
      const job = (embedHighQueue.length ? embedHighQueue : embedLowQueue).shift();
      try {
        const ex = await getExtractor();
        const out = await ex(job.texts, { pooling: "cls", normalize: true });
        job.resolve(out.data);
      } catch (e) {
        job.reject(e);
      }
    }
  } finally {
    embedWorkerRunning = false;
  }
}

function embedBatch(texts, { priority = false } = {}) {
  return new Promise((resolve, reject) => {
    (priority ? embedHighQueue : embedLowQueue).push({ texts, resolve, reject });
    drainEmbedQueue();
  });
}

export function ensureSemanticIndex(rows) {
  buildChain = buildChain.then(() => doEnsureSemanticIndex(rows)).catch(() => {});
  return buildChain;
}

async function doEnsureSemanticIndex(rows) {
  if (!config.semanticSearchEnabled) return false;
  if (!localModelAvailable() && !config.semanticAllowDownload) {
    initError = "local_model_not_found";
    return false;
  }
  try {
    await getExtractor();
    const liveIds = rows.map((r) => r.id);
    const epoch = Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'index_epoch'").get()?.value || 0);
    const sig = `${epoch}|${rows.length}|${EMBED_VERSION}`;
    if (matrixCache.matrix && matrixCache.key === sig) return true;

    const stored = matrixCache.matrix ? { ids: matrixCache.ids, hashes: matrixCache.hashes, matrix: matrixCache.matrix } : loadStoredVectors();
    const oldIdx = new Map();
    if (stored) stored.ids.forEach((id, i) => oldIdx.set(id, i));

    const nextHashes = [];
    const keepFromOld = new Int32Array(liveIds.length).fill(-1);
    const missing = [];
    for (let i = 0; i < rows.length; i++) {
      const h = textHash(buildSkillEmbedText(rows[i]));
      nextHashes.push(h);
      const oi = oldIdx.get(rows[i].id);
      if (oi !== undefined && stored.hashes[oi] === h) keepFromOld[i] = oi;
      else missing.push(i);
    }

    const nextMatrix = new Float32Array(liveIds.length * EMBED_DIM);
    for (let i = 0; i < liveIds.length; i++) {
      const oi = keepFromOld[i];
      if (oi >= 0) nextMatrix.set(stored.matrix.subarray(oi * EMBED_DIM, (oi + 1) * EMBED_DIM), i * EMBED_DIM);
    }
    for (let b = 0; b < missing.length; b += 24) {
      const slice = missing.slice(b, b + 24);
      const data = await embedBatch(slice.map((i) => buildSkillEmbedText(rows[i])));
      for (let j = 0; j < slice.length; j++) {
        nextMatrix.set(data.subarray(j * EMBED_DIM, (j + 1) * EMBED_DIM), slice[j] * EMBED_DIM);
      }
    }
    matrixCache = { key: sig, ids: liveIds, matrix: nextMatrix, hashes: new Map(liveIds.map((id, i) => [id, nextHashes[i]])) };
    if (process.env.NODE_ENV !== "test") {
      try { saveStoredVectors(liveIds, nextHashes, nextMatrix); } catch {}
    }
    initError = "";
    return true;
  } catch (e) {
    initError = e.message || String(e);
    return false;
  }
}

export function isSemanticReady() {
  return !!(matrixCache.matrix && matrixCache.ids.length);
}

export function getSemanticStatus() {
  return {
    enabled: config.semanticSearchEnabled,
    model: config.semanticModelId,
    modelLocal: localModelAvailable(),
    ready: isSemanticReady(),
    indexedSkills: matrixCache.ids.length,
    error: initError || null,
  };
}

export function rankSkillsByVector(queryVector, { limit = 60 } = {}) {
  const { ids, matrix } = matrixCache;
  if (!matrix || !queryVector || queryVector.length !== EMBED_DIM) return [];
  const scores = new Float64Array(ids.length);
  let sum = 0;
  for (let i = 0; i < ids.length; i++) {
    let dot = 0;
    const off = i * EMBED_DIM;
    for (let j = 0; j < EMBED_DIM; j++) dot += queryVector[j] * matrix[off + j];
    scores[i] = dot;
    sum += dot;
  }
  const mean = sum / Math.max(1, ids.length);
  let variance = 0;
  for (let i = 0; i < ids.length; i++) variance += (scores[i] - mean) ** 2;
  const std = Math.sqrt(variance / Math.max(1, ids.length)) || 0.04;

  const ranked = Array.from(scores, (cos, i) => ({ id: ids[i], cos, z: (cos - mean) / std }));
  ranked.sort((a, b) => b.cos - a.cos);
  return ranked.slice(0, limit).map((r, i) => ({ ...r, rank: i + 1 }));
}

export async function embedQueries(texts, { priority = true } = {}) {
  if (!texts.length) return [];
  if (!config.semanticSearchEnabled) return [];
  if (!localModelAvailable() && !config.semanticAllowDownload) {
    initError = "local_model_not_found";
    return [];
  }
  await getExtractor();
  const out = [];
  for (let i = 0; i < texts.length; i += 16) {
    out.push(await embedBatch(texts.slice(i, i + 16), { priority }));
  }
  const result = [];
  for (const chunk of out) {
    for (let off = 0; off + EMBED_DIM <= chunk.length; off += EMBED_DIM) {
      result.push(chunk.slice(off, off + EMBED_DIM));
    }
  }
  return result;
}

export async function embedQuery(text) {
  const clean = String(text || "").trim().replace(/\s+/g, " ").slice(0, 200);
  if (!clean) return null;
  if (queryVecCache.has(clean)) return queryVecCache.get(clean);
  const list = await embedQueries([clean]);
  const vec = list[0] || null;
  if (vec) {
    if (queryVecCache.size >= 1024) queryVecCache.delete(queryVecCache.keys().next().value);
    queryVecCache.set(clean, vec);
  }
  return vec;
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

export function vectorToBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVector(buf) {
  if (!buf || buf.byteLength !== EMBED_DIM * 4) return null;
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(ab);
}
