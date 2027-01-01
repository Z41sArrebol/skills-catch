import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "../src/env.mjs";

const FILES = [
  { rel: "config.json", sha256: "D4193EAD3A810FD694FA8A31D7FC72FBAEBC0668B603E398734BF2F6538FF42F" },
  { rel: "tokenizer_config.json", sha256: "E6F3B96DB926A37D4039995FBF5AD17DE158DFB8F6343D607E4DBAAD18D75F5A" },
  { rel: "tokenizer.json", sha256: "48CEA5D44424912A6FD1EA647BF4FE50B55AB8B1E5879C3275F80E339E8FAE26" },
  { rel: "onnx/model_quantized.onnx", sha256: "15B717C382BCB518BA457B93EA6850EDE7F4F1CD8937454AA06972366CD19BCC" },
];

function baseDir() {
  if (config.semanticModelPath) return path.join(path.resolve(config.semanticModelPath), config.semanticModelId);
  return path.join(config.dataDir || path.resolve("data"), "models", config.semanticModelId);
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex").toUpperCase();
}

const targetDir = baseDir();
const mirrors = [
  process.env.SEMANTIC_REMOTE_HOST || "https://hf-mirror.com",
  "https://huggingface.co",
];

for (const f of FILES) {
  const dest = path.join(targetDir, f.rel);
  if (fs.existsSync(dest)) {
    const buf = fs.readFileSync(dest);
    if (sha256(buf) === f.sha256) {
      console.log(`ok ${f.rel} (cached)`);
      continue;
    }
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  let lastErr = null;
  for (const base of mirrors) {
    const url = `${base.replace(/\/+$/, "")}/${config.semanticModelId}/resolve/main/${f.rel}`;
    try {
      console.log(`fetch ${url}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (sha256(buf) !== f.sha256) throw new Error("SHA-256 mismatch");
      const tmp = dest + ".tmp";
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, dest);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      console.warn(`  failed from ${base}: ${e.message}`);
    }
  }
  if (lastErr) throw lastErr;
}
console.log(`Semantic model ready at ${targetDir}`);
