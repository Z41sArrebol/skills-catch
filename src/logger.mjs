import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./db.mjs";

const logsDir = path.join(DATA_DIR, "logs");
const logFile = path.join(logsDir, "events.jsonl");

function ensureLogDir() {
  try { fs.mkdirSync(logsDir, { recursive: true }); } catch {}
}

// Structured JSON event log with size-bounded rotation (keep current + 1 rotated file <= 4 MB).
export function logEvent(event, fields = {}) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...fields,
  };
  try {
    ensureLogDir();
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 4 * 1024 * 1024) {
      const prev = logFile + ".1";
      if (fs.existsSync(prev)) fs.rmSync(prev, { force: true });
      fs.renameSync(logFile, prev);
    }
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\n", "utf8");
  } catch {}
  return entry;
}
