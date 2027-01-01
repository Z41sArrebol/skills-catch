import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-core-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;
test.after(async () => {
  const { default: db } = await import("../src/db.mjs");
  db.close();
  await new Promise((r) => setTimeout(r, 150));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const { extractGithubUrls, parseGithubRepoUrl } = await import("../src/github.mjs");
const { parseFrontmatter, skillIdOf, pickRepresentativePaths } = await import("../src/pipeline.mjs");
const { parseJsonLoose } = await import("../src/kimi.mjs");
const { extractCapabilities, redactPersonalInfo, redactDeep } = await import("../src/capabilities.mjs");

test("capability evidence redacts personal user paths and secrets", () => {
  const md = [
    "# test-skill",
    "Run `" + ["C:\\Users", "22915", "AppData\\Local\\Programs\\Python\\python.exe checkin.py"].join("\\") + "` with --key " + ["sk", "1234567890abcdefghij1234567890"].join("-"),
  ].join("\n");
  const fakeKey = ["sk", "1234567890abcdefghij1234567890"].join("-");
  const caps = extractCapabilities(md, [], "示例 " + fakeKey);
  const raw = JSON.stringify(caps);
  assert.ok(!raw.includes("22915"));
  assert.ok(!raw.includes(fakeKey));
  assert.ok(raw.includes("<redacted>"));
  assert.equal(redactPersonalInfo(["/Users", "alice", "project/run.sh"].join("/")).includes("alice"), false);
  assert.deepEqual(redactDeep({ a: [["C:\\Users", "bob", "x"].join("\\")] }).a[0].includes("bob"), false);
});

test("extractGithubUrls normalizes repo and sub-path links", () => {
  const text = "推荐 https://github.com/obra/superpowers 和 github.com/anthropics/skills/tree/main/skills/pdf，忽略 https://github.com/topics/claude-skills 与 https://example.com";
  const found = extractGithubUrls(text);
  assert.ok(found.some((f) => f.repo === "obra/superpowers"));
  const anth = found.find((f) => f.repo.toLowerCase() === "anthropics/skills");
  assert.ok(anth);
  assert.equal(anth.subPath, "skills/pdf/SKILL.md");
  assert.ok(!found.some((f) => f.repo === "topics/claude-skills"));
});

test("extractGithubUrls supports skills add commands and ignores ellipsized URLs", () => {
  const text = "安装命令 npx skills add anthropics/skills --skill pdf 或 bunx skills add https://github.com/octocat/hello-world.git；截断文本 github.com/obra/superp… 不应入库";
  const found = extractGithubUrls(text);
  assert.ok(found.some((f) => f.repo.toLowerCase() === "anthropics/skills"));
  assert.ok(found.some((f) => f.repo === "octocat/hello-world"));
  assert.ok(!found.some((f) => f.repo === "obra/superp"));
  assert.equal(found.find((f) => f.repo.toLowerCase() === "anthropics/skills")?.subPath, "pdf/SKILL.md");
});

test("parseGithubRepoUrl rejects non-github domains", () => {
  assert.equal(parseGithubRepoUrl("https://gitlab.com/foo/bar"), null);
  assert.equal(parseGithubRepoUrl("https://github.com/"), null);
  assert.equal(parseGithubRepoUrl("https://github.com/OWNER/REPO"), null);
  assert.deepEqual(parseGithubRepoUrl("https://github.com/foo/bar.git"), { repo: "foo/bar", subPath: null, cleanUrl: "https://github.com/foo/bar" });
});

test("parseFrontmatter extracts name and description", () => {
  const fm = parseFrontmatter("---\nname: pdf-tools\ndescription: \"Extract PDF tables\"\n---\n# Body");
  assert.equal(fm.name, "pdf-tools");
  assert.equal(fm.description, "Extract PDF tables");
});

test("skillIdOf is stable and case-insensitive on repo", () => {
  assert.equal(skillIdOf("Owner/Repo", "SKILL.md"), skillIdOf("owner/repo", "SKILL.md"));
  assert.notEqual(skillIdOf("owner/repo", "a/SKILL.md"), skillIdOf("owner/repo", "b/SKILL.md"));
});

test("parseJsonLoose strips markdown fences and extracts object", () => {
  assert.deepEqual(parseJsonLoose("```json\n{\"a\": 1, \"b\": [true, false,]}\n```"), { a: 1, b: [true, false] });
  assert.deepEqual(parseJsonLoose("前缀说明\n{\"ok\": true}\n后缀"), { ok: true });
});

test("pickRepresentativePaths preserves diverse paths beyond alphabetical prefix", () => {
  const paths = [
    "skills/academy-guide/SKILL.md", "skills/algorithmic-art/SKILL.md", "skills/brand-guidelines/SKILL.md",
    "skills/canvas-design/SKILL.md", "skills/claude-api/SKILL.md", "skills/docx/SKILL.md", "skills/frontend-design/SKILL.md",
    "skills/internal-comms/SKILL.md", "skills/mcp-builder/SKILL.md", "skills/pdf/SKILL.md", "skills/pptx/SKILL.md",
    "skills/skill-creator/SKILL.md", "skills/webapp-testing/SKILL.md", "skills/xlsx/SKILL.md",
  ];
  const picked = pickRepresentativePaths(paths, 8);
  assert.equal(picked.length, 8);
  assert.equal(new Set(picked).size, 8);
  assert.ok(picked.some((p) => p.includes("/pdf/")));
  assert.ok(picked.some((p) => p.includes("/xlsx/") || p.includes("/pptx/")));
});
