import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import db, { DATA_DIR } from "./db.mjs";
import { config } from "./env.mjs";

const DEFAULT_KEEP = 5;
let backupInFlight = null;

function timestampTag(d = new Date()) {
  return d.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
}

export function verifyBackupFile(filePath) {
  const checkDb = new DatabaseSync(filePath, { readOnly: true });
  try {
    const row = checkDb.prepare("PRAGMA quick_check").get();
    const val = row ? Object.values(row)[0] : null;
    if (val !== "ok") throw new Error(`备份完整性校验失败: ${String(val)}`);
    const skillsCount = checkDb.prepare("SELECT COUNT(*) AS c FROM skills").get()?.c ?? null;
    return { ok: true, skillsCount };
  } finally {
    checkDb.close();
  }
}

export async function createOnlineBackup({ outDir = path.join(DATA_DIR, "backups"), keep = DEFAULT_KEEP } = {}) {
  if (backupInFlight) return backupInFlight;
  backupInFlight = (async () => {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(outDir, 0o700); } catch {}
    const finalPath = path.join(outDir, `skills-${timestampTag()}.db`);
    const tmpPath = finalPath + ".partial";
    await backup(db, tmpPath);
    try { fs.chmodSync(tmpPath, 0o600); } catch {}
    const verified = verifyBackupFile(tmpPath);
    fs.renameSync(tmpPath, finalPath);
    const files = fs.readdirSync(outDir)
      .filter((f) => /^skills-\d{8}-\d{6}\.db$/.test(f))
      .sort()
      .reverse();
    for (const old of files.slice(Math.max(1, keep))) {
      fs.rmSync(path.join(outDir, old), { force: true });
    }
    try {
      db.prepare("INSERT INTO meta_kv (key, value) VALUES ('last_backup_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(Date.now()));
    } catch {}
    return { path: finalPath, verified };
  })().finally(() => {
    backupInFlight = null;
  });
  return backupInFlight;
}

export async function maybeRunScheduledBackup() {
  if (process.env.BACKUP_ENABLED === "0") return null;
  const last = Number(db.prepare("SELECT value FROM meta_kv WHERE key = 'last_backup_at'").get()?.value || 0);
  const interval = Number(config.backupIntervalMs || 24 * 3600_000);
  if (Date.now() - last < interval) return null;
  return createOnlineBackup();
}
