import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-dedup-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { buildDedupCandidatePairs, semanticDedup } = await import("../src/pipeline/dedup-stage.mjs");
const { reconcileSkillMerges } = await import("../src/dedup.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sharedBody = [
  "Follow this structured procedure when transforming raw markdown notes into clean knowledge cards.",
  "First inspect headings and links, then normalize indentation and remove duplicate paragraphs carefully.",
  "Next extract key terms and write concise Chinese explanations with references back to source lines.",
  "Finally validate every output card against the original document to prevent hallucinated facts or broken links.",
].join("\n\n");

const mkSkill = (id, repo, name, body = sharedBody, stars = 10) => ({
  id, repo, path: `skills/${name}/SKILL.md`, name, summary: "把 Markdown 笔记整理为知识卡片并校验引用来源",
  category: "writing", tags: ["笔记", "知识卡片"], needs: ["整理笔记"], install_cmd: `npx skills add ${repo}`,
  clients: ["Claude Code"], deps: [], security: "本地", runtime: "prompt", skill_md: `---\nname: ${name}\n---\n# ${name}\n${body}`,
  stars,
});

test("candidate pair generation covers renamed low-star mirrors outside top 210", () => {
  const filler = Array.from({ length: 250 }, (_, i) => ({
    id: `f${i}`, repo: `org${i}/r${i}`, name: `unrelated-${i}`, summary: `领域 ${i} 专用工具`, skill_md: `unique content ${i} ${"z".repeat(40 + i)}`, isStaged: false,
  }));
  const a = { ...mkSkill("c-a", "orga/skills", "card-helper", sharedBody, 500), isStaged: false };
  const b = { ...mkSkill("c-b", "orgb/skills", "card-helper-renamed", sharedBody, 1), isStaged: true };
  const pairs = buildDedupCandidatePairs([...filler, a, b]);
  const hit = pairs.find((p) => (p.a.id === "c-a" && p.b.id === "c-b") || (p.a.id === "c-b" && p.b.id === "c-a"));
  assert.ok(hit, "shingle bands must pair low-star staged mirror with canonical");
  assert.ok(hit.involvesStaged);
  assert.ok(hit.shingle >= 0.6);
});

test("semanticDedup includes staged skills and publishRunStaging keeps validated LLM merges and backfills real net count", async () => {
  dbMod.upsertSkill(mkSkill("win-canon", "orig/skills", "card-normalizer", sharedBody, 300));
  dbMod.upsertPost({ id: "dd-post-1", platform: "x", title: "https://github.com/copy/skills", content: "https://github.com/copy/skills", url: "https://x.com/1", author: "u", score: 2, created_at: new Date().toISOString() });

  const runId = dbMod.createRun();
  // Low shingle (~0.3) renamed fork: cannot pass pure shingle gate alone, but local canMergeCrossRepo or shingle>=0.26 will allow if LLM confirms.
  const forkBody = sharedBody.replace("clean knowledge cards", "clean knowledge flashcards").replace("prevent hallucinated facts or broken links", "avoid made-up claims and dead links");
  const stagedLoser = mkSkill("win-loser-staged", "copy/skills", "card-normalizer-pro", forkBody, 3);
  dbMod.stageSkill(runId, stagedLoser);
  dbMod.stageLinkMention(runId, "win-loser-staged", "dd-post-1", "实测好用");
  dbMod.stageProcessedPost(runId, "dd-post-1");

  const dd = await semanticDedup({
    runId,
    maxLlmPairs: 60,
    chat: async () => ({ duplicates: [{ pair: 0, sameOrigin: true }] }),
  });
  assert.ok(dd.proposedMerges >= 1, `expected at least one merge proposed, got ${JSON.stringify(dd)}`);

  const pub = dbMod.publishRunStaging(runId, {
    reconcileMerges: (preserve) => reconcileSkillMerges({ preserve }),
  });
  assert.ok(pub.netNewDuplicates >= 1, `netNewDuplicates must reflect actual merged rows, got ${pub.netNewDuplicates}`);
  const loser = dbMod.getSkillById("win-loser-staged");
  const winnerRow = db.prepare("SELECT duplicate_of FROM skills WHERE id = ?").get(loser.duplicate_of);
  assert.equal(winnerRow.duplicate_of, null, "winner chain flattened");
  const mention = db.prepare("SELECT skill_id, note FROM mentions WHERE post_id = 'dd-post-1'").all();
  assert.ok(mention.some((m) => m.skill_id === loser.duplicate_of), "mentions moved to winner");
  for (const t of dbMod.STAGING_TABLES) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE run_id = ?`).get(runId).c, 0);
  }
});

test("topic-similar but distinct implementations are never merged even if LLM claims sameOrigin", async () => {
  const bodyA = "Design a CLI command parser using argparse. Handle flags and positional arguments cleanly. Write unit tests for edge cases.";
  const bodyB = "Create watercolor painting tutorials with pigment mixing ratios. Explain brush strokes and paper texture selection in detail.";
  dbMod.upsertSkill(mkSkill("sim-a", "repoone/skills", "cli-arg-parser", bodyA, 100));
  const runId = dbMod.createRun();
  dbMod.stageSkill(runId, mkSkill("sim-b", "repotwo/skills", "cli-arg-painter", bodyB, 50));
  await semanticDedup({ runId, maxLlmPairs: 30, chat: async () => ({ duplicates: [{ pair: 0, sameOrigin: true }] }) });
  dbMod.publishRunStaging(runId);
  assert.equal(dbMod.getSkillById("sim-b").duplicate_of, null);
});
