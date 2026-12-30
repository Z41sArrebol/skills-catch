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
