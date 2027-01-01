import { Worker } from "node:worker_threads";
import { buildZip } from "./zip.mjs";

const WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
import { buildZip } from ${JSON.stringify(new URL("./zip.mjs", import.meta.url).href)};
parentPort.on("message", (msg) => {
  try {
    const files = msg.files.map((f) => ({ path: f.path, content: Buffer.from(f.data) }));
    const buf = buildZip(files, { modifiedAt: new Date(msg.modifiedAt) });
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    parentPort.postMessage({ ok: true, buf: ab }, [ab]);
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String(e.message || e) });
  }
});
`;

// Run deflate-based ZIP assembly off the main event loop so concurrent downloads
// cannot block HTTP requests. A process-wide cap bounds worker threads/memory.
const MAX_ZIP_WORKERS = 3;
let activeWorkers = 0;
const workerQueue = [];

function runWorker(zipFiles, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, { eval: true });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(Object.assign(new Error("ZIP 打包超时"), { status: 503 }));
    }, options.timeoutMs || 15000);
    timer.unref?.();
    worker.on("message", (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      if (msg.ok) resolve(Buffer.from(msg.buf));
      else reject(new Error(msg.error || "ZIP 打包失败"));
    });
    worker.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    const transfer = zipFiles.map((f) => {
      const b = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ""), "utf8");
      return { path: f.path, data: b };
    });
    worker.postMessage({ files: transfer, modifiedAt: Date.now() });
  });
}

export function buildZipAsync(zipFiles, options = {}) {
  return new Promise((resolve, reject) => {
    const start = () => {
      activeWorkers++;
      runWorker(zipFiles, options)
        .then(resolve, reject)
        .finally(() => {
          activeWorkers--;
          const next = workerQueue.shift();
          if (next) next();
        });
    };
    if (activeWorkers < MAX_ZIP_WORKERS) start();
    else workerQueue.push(start);
  });
}
