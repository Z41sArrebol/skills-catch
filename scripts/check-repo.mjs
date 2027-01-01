import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const walk = (dir, extFilter) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".git", "data", "logs", "shots", "fonts"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, extFilter));
    else if (!extFilter || extFilter.test(entry.name)) out.push(full);
  }
  return out;
};

const jsFiles = [
  ...walk(path.join(root, "src"), /\.mjs$/),
  ...walk(path.join(root, "scripts"), /\.mjs$/),
  ...walk(path.join(root, "test"), /\.mjs$/),
  ...walk(path.join(root, "public"), /\.(mjs|js)$/).filter((f) => !f.endsWith("icons-data.js")),
];
for (const file of jsFiles) {
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
}
console.log(`Syntax OK: ${jsFiles.length} JS/MJS files`);

// Cross-module relative import/export contract check: catches missing exports
// (e.g. importing a helper that a sibling module never exported) before runtime.
function listExportedNames(src) {
  const names = new Set();
  const reDecl = /export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of src.matchAll(reDecl)) names.add(m[1]);
  const reBlock = /export\s*\{([^}]+)\}/g;
  for (const m of src.matchAll(reBlock)) {
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const asMatch = p.match(/^\S+\s+as\s+(\S+)$/);
      names.add(asMatch ? asMatch[1] : p);
    }
  }
  if (/export\s+default\b/.test(src)) names.add("default");
  return names;
}
const moduleCache = new Map();
const getExportsCached = (absPath) => {
  if (!moduleCache.has(absPath)) moduleCache.set(absPath, listExportedNames(fs.readFileSync(absPath, "utf8")));
  return moduleCache.get(absPath);
};
let importChecks = 0;
for (const file of [...walk(path.join(root, "src"), /\.mjs$/), ...walk(path.join(root, "scripts"), /\.mjs$/)]) {
  const code = fs.readFileSync(file, "utf8");
  const reImport = /import\s+(?:([A-Za-z_$][\w$]*)\s*,\s*)?(?:\{([^}]*)\})?\s*from\s*["'](\.[^"']+)["']/g;
  for (const m of code.matchAll(reImport)) {
    const target = path.resolve(path.dirname(file), m[3]);
    assert.ok(fs.existsSync(target), path.relative(root, file) + " imports missing module " + m[3]);
    const exported = getExportsCached(target);
    if (m[1]) {
      assert.ok(exported.has("default"), path.relative(root, file) + " imports default from " + m[3] + " which has none");
      importChecks++;
    }
    for (const rawPart of (m[2] || "").split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      const importedName = part.replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
      assert.ok(exported.has(importedName), path.relative(root, file) + " imports '" + importedName + "' from " + m[3] + " which does not export it");
      importChecks++;
    }
  }
}
console.log(`Import/export contract OK: ${importChecks} named/default bindings checked`);

// Node version & lockfile consistency + exact production versions.
const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const lockJson = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
assert.equal(lockJson.packages[""].engines.node, pkgJson.engines.node, "package-lock engines.node must match package.json");
const nvmrc = fs.readFileSync(path.join(root, ".nvmrc"), "utf8").trim();
assert.ok(pkgJson.engines.node.replace(/^>=/, "") === nvmrc, `.nvmrc (${nvmrc}) must match engines.node minimum`);
for (const [name, ver] of Object.entries(pkgJson.dependencies || {})) {
  assert.ok(!/^[~^]/.test(ver), `production dependency ${name} must be pinned to an exact version`);
  assert.equal(lockJson.packages[""].dependencies[name], ver, `lockfile root spec mismatch for ${name}`);
}
console.log("Engine, lockfile and pinned dependency check OK");


assert.ok(fs.existsSync(path.join(root, "public", "icons-data.js")), "missing public/icons-data.js");
assert.ok(fs.readFileSync(path.join(root, "public", "icons-data.js"), "utf8").includes("window.neatIcon"), "icons-data.js missing neatIcon helper");
assert.ok(fs.existsSync(path.join(root, "public", "fonts.css")), "missing public/fonts.css");
const fontFiles = fs.readdirSync(path.join(root, "public", "fonts")).filter((f) => /\.woff2?$/.test(f));
assert.ok(fontFiles.length > 0, "no self-hosted font shards found in public/fonts");
console.log(`Assets OK: ${fontFiles.length} local font shards`);

const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;
const emojiTargets = [
  path.join(root, "public", "index.html"),
  ...walk(path.join(root, "public", "js"), /\.mjs$/),
  path.join(root, "public", "app.js"),
];
for (const file of emojiTargets) {
  const content = fs.readFileSync(file, "utf8");
  const rel = path.relative(root, file);
  assert.ok(!emojiRe.test(content), `${rel} contains emoji characters`);
}
console.log("UI emoji guard OK");

const secretRe = /\bsk-[A-Za-z0-9]{20,}\b/;
const localUserPathRe = new RegExp("(?:C:[/\\\\]+Use" + "rs[/\\\\]+|/Use" + "rs/)(?!<redacted>)[^/\\\\|\"'`\\s,]+", "i");
const scanDirs = ["src", "scripts", "test", "evals", ".github", "public"];
const scanFiles = [
  ...scanDirs.flatMap((d) => {
    const dir = path.join(root, d);
    return fs.existsSync(dir) ? walk(dir, /\.(mjs|js|json|jsonl|yml|yaml|md|html|css)$/) : [];
  }),
  path.join(root, "README.md"),
  path.join(root, "package.json"),
  path.join(root, ".env.example"),
].filter((f) => fs.existsSync(f));

for (const file of scanFiles) {
  const text = fs.readFileSync(file, "utf8");
  const rel = path.relative(root, file);
  assert.ok(!secretRe.test(text), `${rel} contains a potential API key`);
  assert.ok(!localUserPathRe.test(text), `${rel} contains an absolute personal user path`);
}
console.log(`Privacy/path scan OK: ${scanFiles.length} files`);

// Real subprocess boot check: importing server.mjs and serving /api/health must work
// under production-safe defaults (no .env interference on port).
import { spawnSync } from "node:child_process";
import os from "node:os";
const bootTmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-check-boot-"));
const bootScript = [
  "const serverModPath = \"./src/server.mjs\";",
  "const dbModPath = \"./src/db.mjs\";",
  "const { createAppServer } = await import(serverModPath);",
  "const s = createAppServer();",
  "await new Promise((r) => s.listen(0, '127.0.0.1', r));",
  "const r = await fetch('http://127.0.0.1:' + s.address().port + '/api/health');",
  "const j = await r.json();",
  "if (!r.ok || j.status !== 'live') { console.error('bad health', r.status, j); process.exit(2); }",
  "s.closeAllConnections();",
  "await new Promise((r) => s.close(r));",
  "const dbMod = await import(dbModPath);",
  "dbMod.default.close();",
].join("\n");
const bootProbe = spawnSync(process.execPath, ["--input-type=module", "-e", bootScript], {
  cwd: root,
  encoding: "utf8",
  timeout: 20000,
  env: { ...process.env, NODE_ENV: "test", SKILLS_CATCH_DATA_DIR: bootTmp, ADMIN_TOKEN: "", ALLOW_LOCAL_ADMIN: "0", TRUST_PROXY: "0", PORT: "0" },
});
try { fs.rmSync(bootTmp, { recursive: true, force: true }); } catch {}
assert.equal(bootProbe.status, 0, "Server boot smoke failed: " + (bootProbe.stderr || bootProbe.stdout || bootProbe.error));
console.log("Server boot smoke OK (createAppServer + /api/health)");
