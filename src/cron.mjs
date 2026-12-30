// Standard 5-field cron parser: minute hour day-of-month month day-of-week.
// Supports "*", "*/n", numbers, ranges "a-b", lists "a,b,c" and combinations.

const RANGES = [
  { min: 0, max: 59, name: "minute" },
  { min: 0, max: 23, name: "hour" },
  { min: 1, max: 31, name: "day-of-month" },
  { min: 1, max: 12, name: "month" },
  { min: 0, max: 7, name: "day-of-week" },
];

function parseField(field, { min, max, name }) {
  const set = new Set();
  const parts = String(field || "").split(",");
  if (!field || parts.some((p) => !p)) throw new Error(`Invalid cron ${name} field: "${field}"`);
  for (const part of parts) {
    const stepMatch = part.match(/^(.+)\/(\d+)$/);
    const base = stepMatch ? stepMatch[1] : part;
    const step = stepMatch ? Number(stepMatch[2]) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step in ${name}: "${part}"`);
    let lo = min, hi = max;
    if (base !== "*") {
      if (base.includes("-")) {
        const [a, b, extra] = base.split("-");
        lo = Number(a); hi = Number(b);
        if (extra !== undefined) throw new Error(`Invalid cron range in ${name}: "${part}"`);
      } else {
        lo = hi = Number(base);
        if (stepMatch) hi = max;
      }
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`Cron ${name} out of range: "${part}"`);
    }
    for (let v = lo; v <= hi; v += step) set.add(v === 7 && name === "day-of-week" ? 0 : v);
  }
  return set;
}

export function parseCron(expr) {
  const fields = String(expr || "").trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Cron expression must have 5 fields, got ${fields.length}`);
  const [minute, hour, dom, month, dow] = fields.map((f, i) => parseField(f, RANGES[i]));
  return {
    minute, hour, dom, month, dow,
    domWildcard: fields[2] === "*",
    dowWildcard: fields[4] === "*",
  };
}

export function nextCronOccurrence(cronExpr, from = new Date()) {
  const spec = typeof cronExpr === "string" ? parseCron(cronExpr) : cronExpr;
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  const limit = cursor.getTime() + 366 * 24 * 3600 * 1000;
  while (cursor.getTime() <= limit) {
    if (!spec.month.has(cursor.getMonth() + 1)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    const domOk = spec.dom.has(cursor.getDate());
    const dowOk = spec.dow.has(cursor.getDay());
    const dayOk = (spec.domWildcard || spec.dowWildcard)
      ? (spec.domWildcard && spec.dowWildcard ? true : (spec.domWildcard ? dowOk : domOk))
      : (domOk || dowOk);
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (!spec.hour.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.minute.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }
    return cursor;
  }
  return null;
}
