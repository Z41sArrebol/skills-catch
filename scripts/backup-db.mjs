import { createOnlineBackup } from "../src/db-backup.mjs";
import db from "../src/db.mjs";

const result = await createOnlineBackup();
console.log(`Backup verified and saved: ${result.path} (skills=${result.verified.skillsCount})`);
db.close();
