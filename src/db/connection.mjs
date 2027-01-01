import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOT } from "../env.mjs";

export const DATA_DIR = process.env.SKILLS_CATCH_DATA_DIR
  ? path.resolve(process.env.SKILLS_CATCH_DATA_DIR)
  : path.join(ROOT, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

const dbPath = process.env.SKILLS_CATCH_DB_PATH
  ? path.resolve(process.env.SKILLS_CATCH_DB_PATH)
  : path.join(DATA_DIR, "skills.db");

export const db = new DatabaseSync(dbPath);
try { fs.chmodSync(dbPath, 0o600); } catch {}
let txDepth = 0;
let txSavepoint = 0;

export function inTransaction(fn, { immediate = true } = {}) {
  if (txDepth > 0) {
    const sp = "sp_" + (++txSavepoint);
    db.exec("SAVEPOINT " + sp);
    txDepth++;
    try {
      const out = fn();
      db.exec("RELEASE " + sp);
      return out;
    } catch (e) {
      db.exec("ROLLBACK TO " + sp);
      db.exec("RELEASE " + sp);
      throw e;
    } finally {
      txDepth--;
    }
  }
  db.exec(immediate ? "BEGIN IMMEDIATE" : "BEGIN");
  txDepth = 1;
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch {}
    throw e;
  } finally {
    txDepth = 0;
  }
}

db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA busy_timeout = 5000;");
