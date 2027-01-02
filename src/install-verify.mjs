import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { config, httpRequest } from "./env.mjs";
import { getGithubToken } from "./github.mjs";
import { extractZipSafe } from "./zip.mjs";
import { buildCanonicalInstallCmd, getClientTarget } from "./trust-model.mjs";

export const INSTALL_VERIFIER_VERSION = 3;

const MAX_ARCHIVE_BYTES = Number(process.env.VERIFY_MAX_ARCHIVE_BYTES || 30 * 1024 * 1024);
const MAX_EXTRACTED_BYTES = Number(process.env.VERIFY_MAX_EXTRACTED_BYTES || 100 * 1024 * 1024);
const MAX_EXTRACTED_FILES = Number(process.env.VERIFY_MAX_EXTRACTED_FILES || 10000);

function normalizeRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function buildWorkerEnv() {
  // Pass only an explicit allowlist of non-secret OS variables to the isolated
  // verification worker. API keys, GitHub tokens and cloud credentials stay in parent.
  const keep = ["PATH", "Path", "HOME", "USERPROFILE", "SystemRoot", "WINDIR", "COMSPEC", "TMP", "TEMP", "TMPDIR", "LANG", "LC_ALL"];
  const env = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.GIT_TERMINAL_PROMPT = "0";
  env.GCM_INTERACTIVE = "Never";
  env.CI = "1";
  env.NO_COLOR = "1";
  return env;
}

async function downloadRepoZip(repo, ref, signal, onPhase) {
  const endpoints = [
    `https://codeload.github.com/${repo}/zip/${encodeURIComponent(ref)}`,
    `https://api.github.com/repos/${repo}/zipball/${encodeURIComponent(ref)}`,
  ];
  let lastErr = null;
  for (const url of endpoints) {
    for (const proxy of [false, true]) {
      if (signal?.aborted) throw Object.assign(new Error("核验已中止"), { code: "ABORTED" });
      try {
        onPhase?.("download");
        const headers = { accept: "application/zip" };
        const token = getGithubToken();
        if (token && url.includes("api.github.com")) headers.authorization = `Bearer ${token}`;
        const res = await httpRequest(url, { proxy, timeoutMs: 30000, headers, signal });
        if (!res.ok) {
          lastErr = Object.assign(new Error(`GitHub 归档下载失败 HTTP ${res.status}`), { code: `HTTP_${res.status}`, status: res.status });
          res.body?.cancel?.();
          if (res.status === 404 || res.status === 422) throw lastErr;
          continue;
        }
        const cl = Number(res.headers.get("content-length") || 0);
        if (cl > MAX_ARCHIVE_BYTES) {
          res.body?.cancel?.();
          throw Object.assign(new Error(`仓库压缩包超过 ${Math.round(MAX_ARCHIVE_BYTES / 1048576)}MB 上限`), { code: "ARCHIVE_TOO_LARGE" });
        }
        const chunks = [];
        let total = 0;
        const reader = res.body.getReader();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_ARCHIVE_BYTES) {
            await reader.cancel();
            throw Object.assign(new Error(`仓库压缩包超过 ${Math.round(MAX_ARCHIVE_BYTES / 1048576)}MB 上限`), { code: "ARCHIVE_TOO_LARGE" });
          }
          chunks.push(Buffer.from(value));
        }
        return Buffer.concat(chunks, total);
      } catch (e) {
        lastErr = e;
        if (e.code === "ABORTED" || signal?.aborted || e.code === "ARCHIVE_TOO_LARGE" || e.status === 404 || e.status === 422) throw e;
      }
    }
  }
  throw lastErr || new Error("仓库压缩包下载失败");
}

function unwrapSingleRootDir(extractRoot) {
  const entries = fs.readdirSync(extractRoot, { withFileTypes: true });
  if (entries.length === 1 && entries[0].isDirectory()) {
    return path.join(extractRoot, entries[0].name);
  }
  return extractRoot;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32" && child.pid) {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

function runIsolatedInstallWorker({ repoRoot, installDir, row, targetAgent, timeoutMs, signal }) {
  const workerPath = fileURLToPath(new URL("./verify-worker.mjs", import.meta.url));
  const child = spawn(process.execPath, [
    "--max-old-space-size=256",
    workerPath,
    JSON.stringify({
      repoRoot, installDir, targetAgent, timeoutMs,
      row: { id: row.id, name: row.name, path: row.path, repo: row.repo, commit_sha: row.commit_sha || "" },
      options: { skillSelector: "" },
    }),
  ], {
    env: buildWorkerEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ ok: false, code: "TIMEOUT", error: `核验子进程超过 ${Math.round(timeoutMs / 1000)}s 已被强制终止` });
    }, timeoutMs + 5000);
    const onAbort = () => {
      killProcessTree(child);
      finish({ ok: false, code: "ABORTED", error: "核验已中止" });
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (d) => {
      if (stdout.length < 65536) stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      if (stderr.length < 8192) stderr += d.toString("utf8");
    });
    child.on("error", (e) => finish({ ok: false, code: "SPAWN_ERROR", error: e.message }));
    child.on("close", (code) => {
      if (signal) signal.removeEventListener("abort", onAbort);
      const lastLine = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "";
      try {
        const parsed = JSON.parse(lastLine);
        return finish(parsed);
      } catch {}
      finish({ ok: false, code: "WORKER_EXIT", error: `核验子进程异常退出（code=${code}）${stderr ? "：" + stderr.slice(0, 200) : ""}` });
    });
  });
}

export async function runSandboxInstallVerification(row, options = {}) {
  const agentTarget = getClientTarget(options.client || "universal", "");
  const targetAgent = agentTarget.supportedByCli ? agentTarget.agentId : "universal";
  const timeoutMs = Math.min(120000, Math.max(20000, options.timeoutMs || 90000));
  const controller = new AbortController();
  const outerSignal = options.signal;
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skills-catch-verify-"));
  const extractDir = path.join(stagingRoot, "repo");
  const installDir = path.join(stagingRoot, "workspace");
  let lastPhase = "init";

  try {
    const repo = String(row.repo || "").toLowerCase();
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo)) {
      throw Object.assign(new Error("仓库名称格式非法"), { code: "INVALID_REPO" });
    }
    const ref = options.ref || row.commit_sha || "HEAD";
    const zipBuf = await downloadRepoZip(repo, ref, controller.signal, (p) => { lastPhase = p; });
    const archiveBytes = zipBuf.length;

    lastPhase = "extract";
    const extracted = extractZipSafe(zipBuf, extractDir, {
      maxEntries: MAX_EXTRACTED_FILES, maxTotalBytes: MAX_EXTRACTED_BYTES, maxEntryBytes: 16 * 1024 * 1024,
    });
    const repoRoot = unwrapSingleRootDir(extractDir);
    fs.mkdirSync(installDir, { recursive: true });

    const sourceMdPath = path.resolve(repoRoot, normalizeRel(row.path));
    if (!sourceMdPath.startsWith(path.resolve(repoRoot) + path.sep) || !fs.existsSync(sourceMdPath) || !fs.statSync(sourceMdPath).isFile()) {
      throw Object.assign(new Error(`仓库归档中不存在目标文件 ${row.path}`), { code: "MISSING_SOURCE_MD" });
    }

    lastPhase = "install";
    const workerRes = await runIsolatedInstallWorker({
      repoRoot, installDir, row: { ...row, commit_sha: row.commit_sha || "" }, targetAgent, timeoutMs: Math.max(15000, timeoutMs - (Date.now() - t0)), signal: controller.signal,
    });
    if (!workerRes.ok) {
      return {
        ok: false,
        verifierVersion: INSTALL_VERIFIER_VERSION,
        method: "isolated-worker-copy",
        startedAt,
        verifiedAt: new Date().toISOString(),
        durationMs: Date.now() - t0,
        archiveBytes,
      extractedFileCount: extracted.fileCount,
      extractedFiles: extracted.fileCount,
        extractedBytes: extracted.totalBytes,
        code: workerRes.code || "INSTALL_ERROR",
        error: String(workerRes.error || "安装验证未通过").slice(0, 400),
      };
    }
    return {
      ...workerRes,
      method: "isolated-worker-copy",
      isolation: "child-process-scrubbed-env-offline-install",
      networkDuringInstall: "blocked",
      archiveBytes,
      extractedFileCount: extracted.fileCount,
      extractedFiles: extracted.fileCount,
      extractedBytes: extracted.totalBytes,
      startedAt,
      durationMs: Date.now() - t0,
      installCmdEquivalent: buildCanonicalInstallCmd(row.repo, row.path, row.skill_md || "", row.branch || "main") + ` -a ${targetAgent} -y`,
    };
  } catch (e) {
    const aborted = controller.signal.aborted && outerSignal?.aborted;
    return {
      ok: false,
      verifierVersion: INSTALL_VERIFIER_VERSION,
      method: "isolated-worker-copy",
      startedAt,
      verifiedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      phase: lastPhase,
      code: aborted ? "ABORTED" : (e.code || (e.name === "TimeoutError" || e.name === "AbortError" || controller.signal.aborted ? "TIMEOUT" : "INSTALL_ERROR")),
      error: String(e.message || e).replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").slice(0, 400),
    };
  } finally {
    clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuterAbort);
    try { fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
  }
}
