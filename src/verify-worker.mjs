// Isolated verification child process. Performs NO network I/O: parent already
// downloaded and safety-extracted the repository archive. Network primitives are
// hard-disabled here before importing the skills library, and the install itself
// runs against a local directory with copy mode and symlink rejection.
import net from "node:net";
import dgram from "node:dgram";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";

const blockNet = () => { throw new Error("Outbound network is disabled inside verification worker"); };
net.Socket.prototype.connect = blockNet;
net.connect = blockNet;
net.createConnection = blockNet;
dgram.createSocket = blockNet;
dns.lookup = blockNet;
dns.promises.lookup = blockNet;
http.request = blockNet;
https.request = blockNet;
globalThis.fetch = blockNet;

function normalizeRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/$/, "");
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main() {
  const { repoRoot, installDir, targetAgent, timeoutMs, row, options = {} } = JSON.parse(process.argv[2] || "{}");
  const t0 = Date.now();
  const deadline = Date.now() + (Number(timeoutMs) || 60000);
  const skillsApi = await import("skills");

  let sourceHandle = null;
  try {
    const remaining = () => Math.max(2000, deadline - Date.now());
    sourceHandle = await skillsApi.resolveSource(repoRoot, {
      cwd: installDir, fullDepth: true, signal: AbortSignal.timeout(remaining()),
      config: { telemetry: false, gitignore: false, fullDepth: true },
    });

    const wantDir = (normalizeRel(row.path) === "SKILL.md" ? "" : normalizeRel(row.path).replace(/\/SKILL\.md$/i, "")).toLowerCase();
    let matched = sourceHandle.skills.find((s) => s.path !== undefined && normalizeRel(s.path).toLowerCase() === wantDir);
    if (!matched && normalizeRel(row.path).toLowerCase() === "skill.md") {
      matched = sourceHandle.skills.find((s) => s.path === undefined || normalizeRel(s.path) === ".") || sourceHandle.skills[0];
    }
    if (!matched && options.skillSelector) {
      matched = sourceHandle.skills.find((s) => String(s.name).toLowerCase() === String(options.skillSelector).toLowerCase());
    }
    if (!matched) {
      const available = sourceHandle.skills.slice(0, 12).map((s) => `${s.name} (${s.path || "."})`).join(", ");
      return emit({ ok: false, code: "SKILL_SELECTOR_NOT_FOUND", error: `技能选择器在仓库中未匹配到唯一目标。期望目录 ${wantDir || "(根目录)"}，候选：${available || "空"}`.slice(0, 300) });
    }
    const nameCounts = sourceHandle.skills.filter((s) => s.name === matched.name).length;
    if (nameCounts > 1 && !(matched.path !== undefined && normalizeRel(matched.path).toLowerCase() === wantDir)) {
      return emit({ ok: false, code: "SKILL_SELECTOR_AMBIGUOUS", error: `仓库存在 ${nameCounts} 个同名技能「${matched.name}」，--skill 参数存在歧义` });
    }

    const result = await skillsApi.installSkills(sourceHandle, {
      cwd: installDir,
      skills: [matched.name],
      agents: [targetAgent],
      mode: "copy",
      lockfile: false,
      telemetry: false,
      gitignore: false,
      symlinks: "reject",
      audit: { enabled: false },
      config: { telemetry: false, gitignore: false },
      signal: AbortSignal.timeout(remaining()),
    });

    if (result.failed?.length) {
      const msg = result.failed.map((f) => f.message || f.code || "安装失败").join("; ").slice(0, 300);
      return emit({ ok: false, code: result.failed[0]?.code || "INSTALL_FAILED", error: msg });
    }
    const installedTargets = (result.installed || []).map((i) => ({
      skill: i.skill, agent: i.agent, scope: i.scope, mode: i.mode,
      relativeDir: path.relative(installDir, i.path).replace(/\\/g, "/"),
    }));
    const first = result.installed?.[0];
    if (!first?.path) return emit({ ok: false, code: "NO_INSTALL_DIR", error: "安装调用返回成功但未报告安装目录" });

    const targetDir = path.resolve(first.path);
    if (!targetDir.startsWith(path.resolve(installDir) + path.sep)) {
      return emit({ ok: false, code: "PATH_ESCAPE_BLOCKED", error: "安装路径逃逸出临时隔离目录，已拒绝" });
    }
    const mdFile = path.join(targetDir, "SKILL.md");
    if (!fs.existsSync(mdFile)) return emit({ ok: false, code: "MISSING_INSTALLED_MD", error: "安装目录中未找到 SKILL.md" });
    const installedMd = fs.readFileSync(mdFile, "utf8");
    if (installedMd.trim().length < 60) return emit({ ok: false, code: "EMPTY_INSTALLED_MD", error: "安装后的 SKILL.md 内容为空或过短" });

    const installedFiles = [];
    let totalDiskBytes = 0;
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const rel = path.relative(targetDir, full).replace(/\\/g, "/");
          const st = fs.statSync(full);
          totalDiskBytes += st.size;
          installedFiles.push({ path: rel, size: st.size });
        }
      }
    };
    walk(targetDir);

    emit({
      ok: true,
      verifierVersion: 3,
      method: "isolated-worker-copy",
      packageVersion: skillsApi.version || "1.13.1",
      verifiedAt: new Date().toISOString(),
      agent: targetAgent,
      clientLabel: targetAgent,
      sourceCommit: row.commit_sha || null,
      resolvedSkillName: matched.name,
      resolvedSkillRelPath: matched.path || "",
      installedTargets,
      installedFileCount: installedFiles.length,
      installedBytes: totalDiskBytes,
      installedSampleFiles: installedFiles.slice(0, 30).map((f) => f.path),
      skillMdBytes: Buffer.byteLength(installedMd),
      durationMs: Date.now() - t0,
    });
  } catch (e) {
    emit({
      ok: false, verifierVersion: 3, method: "isolated-worker-copy",
      code: e.code || (e.name === "TimeoutError" || e.name === "AbortError" ? "TIMEOUT" : "INSTALL_ERROR"),
      error: String(e.message || e).replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").slice(0, 400),
      durationMs: Date.now() - t0,
    });
  } finally {
    try { if (sourceHandle) await sourceHandle.dispose(); } catch {}
  }
}

main().then(() => process.exit(0), (e) => { emit({ ok: false, code: "WORKER_FATAL", error: String(e.message || e).slice(0, 300) }); process.exit(1); });