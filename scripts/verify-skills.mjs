import "../src/env.mjs";
import { verifySkillsOnline, getVerifyRuntimeState } from "../src/verify.mjs";
import { backfillSourceHealthFromHistory, backfillInitialTrustFields } from "../src/db.mjs";
import { db } from "../src/db.mjs";

const argNum = (name, def) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) || def : def;
};
const skillIds = [];
process.argv.forEach((a, i) => { if (a === "--skill" && process.argv[i + 1]) skillIds.push(process.argv[i + 1]); });

const limit = argNum("--limit", 1300);
const sandboxLimit = argNum("--sandbox", 60);
const concurrency = argNum("--concurrency", 5);

console.log("Backfilling source_health:", backfillSourceHealthFromHistory());
console.log("Backfilling offline trust fields:", backfillInitialTrustFields());
console.log(`Starting online verification: limit=${limit}, sandbox=${sandboxLimit}, concurrency=${concurrency}`);

let lastLog = Date.now();
try {
  const summary = await verifySkillsOnline({
    limit, sandboxLimit, concurrency,
    skillIds: skillIds.length ? skillIds : null,
    onProgress: (p) => {
      if (Date.now() - lastLog < 4000 && p.processed !== p.total && p.done !== p.total) return;
      lastLog = Date.now();
      if (p.phase === "sandbox") console.log(`[sandbox] ${p.done}/${p.total} ${p.name} -> ${p.ok ? "PASS" : "FAIL:" + p.code}`);
      else console.log(`[repo] processed ${p.processed}/${p.total} (${p.repo} ${p.status || ""})`);
    },
  });
  console.log("Verification summary:", JSON.stringify(summary, null, 2));
  console.log("Final runtime:", getVerifyRuntimeState());
} finally {
  try { db.close(); } catch {}
  process.exit(0);
}
