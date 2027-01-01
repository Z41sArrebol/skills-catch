import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-search-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { extractBodySections } = await import("../src/skill-sections.mjs");
const { extractCapabilities } = await import("../src/capabilities.mjs");
const { runLocalSearchCore, buildSkillProfile } = await import("../src/local-search.mjs");
const { queryFullSearchResults } = await import("../src/search.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("extractBodySections classifies long tail sections and negated format lines never count as support", () => {
  const md = [
    "---", "name: converter", "description: convert files", "---",
    "# Converter", "This tool transforms documents.", "",
    "## Limitations", "不支持 PDF 输入，仅支持文本文件。", "",
    "## Dependencies", ...Array.from({ length: 120 }, (_, i) => ` filler line ${i} about configuration settings and runtime notes.`), "Install with pip install quixotic-pdf-extractor-libreoffice.", "",
    "## Usage Examples", ...Array.from({ length: 120 }, (_, i) => ` step ${i}: verify intermediate state carefully.`), "Run `python scripts/quixotic-batch-convert.py --input notes/` for batch conversion.",
  ].join("\n");
  const sections = extractBodySections(md);
  assert.ok(sections.security.includes("不支持 PDF"));
  assert.ok(sections.deps.includes("quixotic-pdf-extractor-libreoffice"), "tail of long deps section preserved");
  assert.ok(sections.usage.includes("quixotic-batch-convert"), "tail of usage section preserved");

  const row = { id: "neg-test", name: "txt-converter", summary: "文本文件批量转换工具", tags: "[]", needs: "[]", repo: "a/b", path: "SKILL.md", skill_md: md, deps: "[]" };
  const p = buildSkillProfile(row);
  assert.equal(p.formats.pdf || 0, 0, "negated '不支持 PDF' must not count toward PDF format");
});

test("mixed input/output sentence and hyphenated skill name preserve source format constraints", () => {
  const row = {
    id: "pdf-excel-demo", repo: "example/pdf-excel-demo", path: "skills/pdf-excel-demo/SKILL.md", name: "pdf-table-extract",
    summary: "从 PDF 中提取表格并导出为 Excel 文件", category: "office", tags: '["PDF","Excel"]', needs: '["PDF 表格提取"]',
    deps: "[]", runtime: "prompt+script",
    skill_md: "# pdf-table-extract\n\nExtract tables from PDF and write Excel.\n",
  };
  const p = buildSkillProfile(row);
  assert.ok(p.inputFormats.includes("pdf"), "same-sentence Excel output must not erase PDF input capability");
  assert.ok(p.outputFormats.includes("excel"), "Chinese '导出为 Excel' recognized as output format");
  assert.ok(p.convPairs.includes("pdf->excel"));
  assert.ok(p.formats.pdf > 0 && p.inputFormats.includes("pdf"), "pdf-table-extract keeps PDF input format evidence");
});

test("runLocalSearchCore recalls skills by raw body section evidence when summary omits it and returns bodyMatch", () => {
  const targetMd = [
    "---", "name: doc-helper", "description: document helper", "---",
    "# DocHelper", "Organize notes cleanly.", "",
    "## Installation", ...Array.from({ length: 80 }, (_, i) => `Setup step ${i} checks local environment variables and paths.`), "Requires `pip install zanzibar-ocr-quantum==4.2`.",
  ].join("\n");
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: "row-" + i, name: "misc-" + i, summary: "通用办公文档处理工具", tags: '["办公"]', needs: "[]",
    repo: `org${i}/repo`, path: "SKILL.md", skill_md: "# Generic\nSimple notes.", deps: "[]", stars: 10, category: "office",
  }));
  rows.push({
    id: "body-only-match", name: "doc-helper", summary: "整理日常笔记结构", tags: "[]", needs: "[]",
    repo: "deep/body", path: "SKILL.md", skill_md: targetMd, deps: "[]", stars: 12, category: "office",
  });
  const core = runLocalSearchCore("zanzibar-ocr-quantum 安装依赖", rows, (r, rel100, reason) => ({
    id: r.id, name: r.name, summary: r.summary, tags: JSON.parse(r.tags || "[]"), needs: [], category: r.category, stars: r.stars,
    scores: { relevance: rel100, total: rel100 }, deps: [],
  }), { candidateLimit: 10, poolLimit: 15 });
  const hit = core.items.find((i) => i.id === "body-only-match");
  assert.ok(hit, "body-only keyword recalls skill even when summary/tags omit it");
  assert.ok(hit.bodyMatch?.excerpt?.includes("zanzibar-ocr-quantum"), "bodyMatch excerpt explains raw evidence");
});

test("queryFullSearchResults filters before truncation, never relaxes hard constraints and paginates full matching pool", () => {
  const now = new Date().toISOString();
  for (let i = 0; i < 95; i++) {
    const isData = i >= 50;
    const id = `pool-${String(i).padStart(3, "0")}`;
    const repo = `poolorg${i}/tool-${i}`;
    const name = `quarterly-ledger-reconciler-${i}`;
    const summary = `处理季度账本核对与财务明细汇总工具 第${i}号`;
    const md = `# Ledger ${i}\nReconcile quarterly ledger transactions and summarize balances offline.`;
    dbMod.upsertSkill({
      id, repo, path: "SKILL.md", name, summary,
      category: isData ? "data" : "office", tags: JSON.stringify(["账本"]), needs: JSON.stringify(["账本核对"]),
      install_cmd: `npx skills add ${repo}`, clients: '["Claude Code"]',
      deps: JSON.stringify(i % 5 === 0 ? ["需要 API Key", "联网请求"] : []),
      security: "本地", runtime: "prompt", skill_md: md, stars: i * 10,
      capabilities_json: JSON.stringify(extractCapabilities(md, i % 5 === 0 ? ["联网请求"] : [], "")),
      updated_at: now,
    });
  }
  // Also insert posts so platform facet has data on a subset.
  dbMod.upsertPost({ id: "pool-post-1", platform: "reddit", title: "https://github.com/poolorg50/tool-50", content: "https://github.com/poolorg50/tool-50", url: "https://reddit.com/1", author: "p", score: 5, created_at: now });
  dbMod.linkMention("pool-050", "pool-post-1", "reddit mention");

  const p1 = queryFullSearchResults("账本核对与明细汇总", { category: "data", minStars: 500, sort: "semantic", limit: 10, offset: 0 });
  assert.ok(p1.total > 0);
  assert.ok(p1.items.length > 0);
  assert.ok(p1.items.every((s) => s.category === "data" && s.stars >= 500), "hard category and minStars never relaxed");

  const seen = new Set(p1.items.map((s) => s.id));
  const p2 = queryFullSearchResults("账本核对与明细汇总", { category: "data", minStars: 500, sort: "semantic", limit: 10, offset: 10 });
  assert.ok(p2.items.every((s) => !seen.has(s.id)), "offset pages across full filtered pool without duplicates");

  const safe = queryFullSearchResults("账本核对与明细汇总", { category: "data", safeDeps: true, sort: "semantic", limit: 50, offset: 0 });
  assert.ok(safe.items.every((s) => !(s.deps || []).includes("联网请求")), "safeDeps never relaxed by backfill");

  const kw = queryFullSearchResults("账本核对与明细汇总", { keyword: "reconcile quarterly", limit: 30, offset: 0 });
  assert.ok(kw.total >= 10, "keyword filter also searches raw body text");

  const plat = queryFullSearchResults("账本核对与明细汇总", { platform: "reddit", limit: 30, offset: 0 });
  assert.ok(plat.items.some((s) => s.id === "pool-050"), "platform filter finds skill even with modest rank");
  assert.ok(plat.items.every((s) => (s.platforms || []).includes("reddit")));

  const hotFiltered = queryFullSearchResults("账本核对与明细汇总", { sort: "hot", minScore: 55, limit: 50, offset: 0 });
  assert.ok(hotFiltered.items.every((s) => (s.scores?.total || 0) >= 55), "minScore is never silently dropped in hot sort mode");

  const sortedByStars = queryFullSearchResults("账本核对与明细汇总", { sort: "stars", category: "data", limit: 50, offset: 0 });
  for (let i = 1; i < sortedByStars.items.length; i++) {
    assert.ok(sortedByStars.items[i - 1].stars >= sortedByStars.items[i].stars, "stars sort orders the full matched pool");
  }

  const nonsense = queryFullSearchResults("zzqqxxnonexistenttoolname", { limit: 30, offset: 0 });
  assert.equal(nonsense.total, 0, "unknown identifier with no body evidence returns zero total instead of padded noise");
});
