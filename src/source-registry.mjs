import net from "node:net";
import db, { inTransaction } from "./db.mjs";
import { httpRequest } from "./env.mjs";

export const PARTICIPATION_MODES = {
  editorial: { label: "主推荐源", desc: "进入推荐帖子流并参与模型提炼" },
  hot_signal: { label: "热度信号源", desc: "计入热度与交叉佐证，不挤占主推荐流" },
};

export const SOURCE_KIND_META = {
  builtin: { label: "内置平台采集器" },
  discourse_rss: { label: "Discourse 社区 RSS" },
  discourse_json: { label: "Discourse 社区 JSON" },
  rss: { label: "RSS / Atom 订阅" },
  sitemap: { label: "站点 Sitemap 监控" },
};

export const BUILTIN_SOURCES = [
  { key: "x", label: "X (Twitter)", platform: "x", participation: "editorial", intervalMinutes: 360, timeoutMs: 210000 },
  { key: "reddit", label: "Reddit", platform: "reddit", participation: "editorial", intervalMinutes: 360, timeoutMs: 210000 },
  { key: "github", label: "GitHub Issues & Discussions", platform: "github", participation: "editorial", intervalMinutes: 240, timeoutMs: 150000 },
  { key: "hackernews", label: "Hacker News", platform: "hackernews", participation: "editorial", intervalMinutes: 240, timeoutMs: 60000 },
  { key: "linuxdo", label: "Linux.do", platform: "linuxdo", participation: "editorial", intervalMinutes: 180, timeoutMs: 90000 },
  { key: "cursor_forum", label: "Cursor 社区", platform: "cursor_forum", participation: "editorial", intervalMinutes: 180, timeoutMs: 90000 },
  { key: "openai_forum", label: "OpenAI 社区", platform: "openai_forum", participation: "editorial", intervalMinutes: 360, timeoutMs: 90000 },
  { key: "anthropic", label: "Anthropic 官方动态", platform: "anthropic", participation: "editorial", intervalMinutes: 360, timeoutMs: 90000 },
  { key: "v2ex", label: "V2EX", platform: "v2ex", participation: "editorial", intervalMinutes: 360, timeoutMs: 90000 },
  { key: "devto", label: "dev.to", platform: "devto", participation: "hot_signal", intervalMinutes: 720, timeoutMs: 60000 },
  { key: "juejin", label: "掘金", platform: "juejin", participation: "hot_signal", intervalMinutes: 720, timeoutMs: 120000 },
];

export const BUILTIN_SOURCE_MAP = new Map(BUILTIN_SOURCES.map((s) => [s.key, s]));

const COMMON_KEYS = ["urls", "queries", "maxItems", "detailBudget", "minIntervalMinutes", "maxIntervalMinutes", "urlPrefix", "publishedAfter", "includeKeywords", "excludeKeywords"];
const ALLOWED_KEYS_BY_KIND = {
  discourse_rss: new Set([...COMMON_KEYS, "fetchReplies"]),
  discourse_json: new Set(COMMON_KEYS),
  rss: new Set(COMMON_KEYS),
  sitemap: new Set(["urls", "urlPattern", "maxItems", "publishedAfter", "includeKeywords", "excludeKeywords"]),
};

export function isPrivateHostLiteral(hostname) {
  const h = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || /\.(localhost|local|internal|lan|home)$/.test(h)) return true;
  if (net.isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (net.isIP(h) === 6) {
    if (h === "::" || h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
    if (h.startsWith("::ffff:")) return isPrivateHostLiteral(h.slice(7));
  }
  return false;
}

function validateHttpUrl(raw, label = "URL") {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { throw new Error(`${label} 不是有效网址：${String(raw).slice(0, 80)}`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${label} 仅支持 http/https`);
  if (u.username || u.password) throw new Error(`${label} 禁止携带账号密码或内嵌凭据`);
  if (isPrivateHostLiteral(u.hostname)) throw new Error(`${label} 禁止指向本机或内网地址（${u.hostname}）`);
  return u.toString();
}

function cleanStringList(arr, { max = 20, maxLen = 200, label = "列表" } = {}) {
  if (arr === undefined || arr === null) return [];
  if (!Array.isArray(arr)) throw new Error(`${label} 必须是字符串数组`);
  if (arr.length > max) throw new Error(`${label} 最多 ${max} 项`);
  return arr.map((x) => String(x || "").trim()).filter(Boolean).map((s) => {
    if (s.length > maxLen) throw new Error(`${label} 单项长度不能超过 ${maxLen} 字`);
    return s;
  });
}

export function validateSourceSpec(input = {}) {
  const kind = String(input.kind || "").trim();
  if (!SOURCE_KIND_META[kind] || kind === "builtin") {
    throw new Error(`不支持的信源类型：${kind || "(空)"}，可选 ${Object.keys(SOURCE_KIND_META).filter((k) => k !== "builtin").join(", ")}`);
  }
  let key = String(input.key || "").trim().toLowerCase();
  if (BUILTIN_SOURCE_MAP.has(key)) throw new Error(`信源 ID ${key} 与内置平台冲突`);
  if (!/^[a-z][a-z0-9_-]{2,39}$/.test(key)) throw new Error("信源 ID 需为 3–40 位小写字母开头的字母/数字/下划线/短横线");
  const label = String(input.label || "").trim().slice(0, 60);
  if (!label) throw new Error("信源名称不能为空");
  const participation = input.participation || "editorial";
  if (!PARTICIPATION_MODES[participation]) throw new Error("participation 只能是 editorial 或 hot_signal");

  const rawConfig = input.config && typeof input.config === "object" && !Array.isArray(input.config) ? input.config : {};
  const allowed = ALLOWED_KEYS_BY_KIND[kind];
  for (const k of Object.keys(rawConfig)) {
    if (!allowed.has(k)) throw new Error(`信源类型 ${kind} 不认识的配置项：${k}（支持：${[...allowed].join(", ")}）`);
  }

  const config = {};
  config.urls = cleanStringList(rawConfig.urls, { max: kind === "sitemap" ? 3 : 10, label: "urls" }).map((u) => validateHttpUrl(u, "urls 中的地址"));
  if (!config.urls.length) throw new Error(kind === "discourse_json" ? "urls 需填写社区根地址（如 https://forum.example.com）" : "urls 至少填写一个订阅/列表地址");
  if (kind === "discourse_json") {
    config.urls = config.urls.map((u) => u.replace(/\/+$/, ""));
  }
  config.queries = cleanStringList(rawConfig.queries, { max: 12, maxLen: 80, label: "queries" });
  if (kind === "discourse_json" && !config.queries.length) throw new Error("discourse_json 类型需要至少一个搜索词 queries");
  const maxItems = Number(rawConfig.maxItems ?? 40);
  if (!Number.isInteger(maxItems) || maxItems < 5 || maxItems > 150) throw new Error("maxItems 需为 5–150 的整数");
  config.maxItems = maxItems;
  const detailBudget = Number(rawConfig.detailBudget ?? 12);
  if (!Number.isInteger(detailBudget) || detailBudget < 0 || detailBudget > 40) throw new Error("detailBudget 需为 0–40 的整数");
  config.detailBudget = detailBudget;

  if (rawConfig.minIntervalMinutes !== undefined) {
    const m = Number(rawConfig.minIntervalMinutes);
    if (!Number.isInteger(m) || m < 30 || m > 10080) throw new Error("minIntervalMinutes 需在 30–10080 分钟之间");
    config.minIntervalMinutes = m;
  }
  if (rawConfig.maxIntervalMinutes !== undefined) {
    const m = Number(rawConfig.maxIntervalMinutes);
    if (!Number.isInteger(m) || m < 30 || m > 43200) throw new Error("maxIntervalMinutes 需在 30–43200 分钟之间");
    config.maxIntervalMinutes = m;
  }
  if (rawConfig.urlPrefix !== undefined && rawConfig.urlPrefix !== "") {
    config.urlPrefix = validateHttpUrl(rawConfig.urlPrefix, "urlPrefix");
  }
  if (rawConfig.publishedAfter !== undefined && rawConfig.publishedAfter !== "") {
    const t = Date.parse(String(rawConfig.publishedAfter));
    if (!Number.isFinite(t)) throw new Error("publishedAfter 不是有效时间");
    config.publishedAfter = new Date(t).toISOString();
  }
  config.includeKeywords = cleanStringList(rawConfig.includeKeywords, { max: 20, maxLen: 40, label: "includeKeywords" }).map((s) => s.toLowerCase());
  config.excludeKeywords = cleanStringList(rawConfig.excludeKeywords, { max: 30, maxLen: 40, label: "excludeKeywords" }).map((s) => s.toLowerCase());

  if (kind === "discourse_rss" && rawConfig.fetchReplies !== undefined) {
    config.fetchReplies = !!rawConfig.fetchReplies;
  }
  if (kind === "sitemap") {
    const pat = String(rawConfig.urlPattern || "").trim();
    if (!pat || pat.length > 160) throw new Error("sitemap 类型需要填写 urlPattern（筛选 URL 的关键词或正则）");
    if (!isSafeUrlPattern(pat)) throw new Error("urlPattern 包含高风险嵌套量词，请改用简单关键词或扁平正则");
    try { new RegExp(pat, "i"); } catch { throw new Error(`urlPattern 正则无效：${pat}`); }
    config.urlPattern = pat;
  }

  const intervalMinutes = Number(input.intervalMinutes ?? 360);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 30 || intervalMinutes > 10080) {
    throw new Error("抓取间隔 intervalMinutes 需在 30–10080 分钟之间");
  }
  const enabled = input.enabled === undefined ? true : !!input.enabled;
  return {
    key, label, kind, participation, intervalMinutes, enabled,
    platform: key, config,
  };
}

export function parseRowConfig(row) {
  try { return row?.config_json ? JSON.parse(row.config_json) : {}; } catch { return {}; }
}

export function parseRowCursor(row) {
  try { return row?.cursor_json ? JSON.parse(row.cursor_json) : {}; } catch { return {}; }
}

export function ensureBuiltinSourcesRegistered() {
  const insert = db.prepare(`
    INSERT INTO source_health (source, label, kind, enabled, participation, interval_minutes, next_run_at, config_json, last_attempt_at, last_success_at, last_count)
    VALUES (?, ?, 'builtin', 1, ?, ?, NULL, '{}', NULL, NULL, 0)
    ON CONFLICT(source) DO NOTHING
  `);
  inTransaction(() => {
    for (const s of BUILTIN_SOURCES) insert.run(s.key, s.label, s.participation, s.intervalMinutes);
  });
  const now = Date.now();
  const stagger = db.prepare("UPDATE source_health SET next_run_at = ? WHERE source = ? AND next_run_at IS NULL AND enabled = 1");
  BUILTIN_SOURCES.forEach((s, i) => stagger.run(new Date(now + (i + 1) * 45_000).toISOString(), s.key));
  if (!db.prepare("SELECT value FROM meta_kv WHERE key = 'builtin_roles_aligned_v1'").get()) {
    inTransaction(() => {
      db.prepare("UPDATE source_health SET participation = 'hot_signal', interval_minutes = 720 WHERE source IN ('devto', 'juejin') AND participation = 'editorial' AND config_json = '{}'").run();
      db.prepare("UPDATE source_health SET participation = 'editorial' WHERE source = 'anthropic'").run();
      db.prepare("INSERT INTO meta_kv (key, value) VALUES ('builtin_roles_aligned_v1', ?)").run(new Date().toISOString());
    });
  }
}

export function listSourceRecords() {
  const rows = db.prepare("SELECT * FROM source_health").all();
  const byKey = new Map(rows.map((r) => [r.source, r]));
  const ordered = [];
  for (const b of BUILTIN_SOURCES) {
    const r = byKey.get(b.key) || {};
    ordered.push(normalizeSourceRecord({ ...r, source: b.key }, b));
    byKey.delete(b.key);
  }
  for (const r of [...byKey.values()].sort((a, b) => String(a.source).localeCompare(String(b.source)))) {
    ordered.push(normalizeSourceRecord(r, null));
  }
  return ordered;
}

export function normalizeSourceRecord(r, builtinDef) {
  return {
    key: r.source,
    label: r.label || builtinDef?.label || r.source,
    kind: r.kind && r.kind !== "builtin" ? r.kind : (builtinDef ? "builtin" : "rss"),
    isBuiltin: !!builtinDef,
    platform: builtinDef?.platform || r.source,
    enabled: r.enabled !== 0,
    participation: r.participation || builtinDef?.participation || "editorial",
    intervalMinutes: Number(r.interval_minutes) || builtinDef?.intervalMinutes || 360,
    timeoutMs: builtinDef?.timeoutMs || 120000,
    nextRunAt: r.next_run_at || null,
    lastAttemptAt: r.last_attempt_at || null,
    lastSuccessAt: r.last_success_at || null,
    lastCount: Number(r.last_count || 0),
    lastNewCount: Number(r.new_count || 0),
    lastNewAt: r.last_new_at || null,
    consecutiveFailures: Number(r.consecutive_failures || 0),
    failCount: Number(r.fail_count || 0),
    nextRetryAt: r.next_retry_at || null,
    lastError: r.last_error || "",
    lastDurationMs: Number(r.last_duration_ms || 0),
    emptyRuns: Number(r.empty_runs || 0),
    parseEmptyRuns: Number(r.parse_empty_runs || 0),
    config: r.config_json && r.config_json !== "{}" ? parseRowConfig(r) : (builtinDef?.config || {}),
    cursor: parseRowCursor(r),
  };
}

export function getSourceRecord(key) {
  return listSourceRecords().find((s) => s.key === key) || null;
}

export function upsertCustomSource(input, { isNew = false } = {}) {
  const spec = validateSourceSpec(input);
  ensureBuiltinSourcesRegistered();
  const exists = db.prepare("SELECT source, kind FROM source_health WHERE source = ?").get(spec.key);
  if (exists && exists.kind === "builtin") throw new Error(`内置信源 ${spec.key} 不能通过此接口修改配置（可改启停、分级与频率）`);
  if (isNew && exists) throw new Error(`信源 ID ${spec.key} 已存在`);
  if (!isNew && !exists) throw new Error(`信源 ${spec.key} 不存在`);
  const nextRunAt = spec.enabled ? new Date(Date.now() + 60_000).toISOString() : null;
  db.prepare(`
    INSERT INTO source_health (source, label, kind, enabled, participation, interval_minutes, next_run_at, config_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      label = excluded.label,
      kind = excluded.kind,
      enabled = excluded.enabled,
      participation = excluded.participation,
      interval_minutes = excluded.interval_minutes,
      next_run_at = COALESCE(source_health.next_run_at, excluded.next_run_at),
      config_json = excluded.config_json
  `).run(spec.key, spec.label, spec.kind, spec.enabled ? 1 : 0, spec.participation, spec.intervalMinutes, nextRunAt, JSON.stringify(spec.config));
  return getSourceRecord(spec.key);
}

export function updateSourceControl(key, patch = {}) {
  ensureBuiltinSourcesRegistered();
  const cur = getSourceRecord(key);
  if (!cur) throw new Error(`信源 ${key} 不存在`);
  const enabled = patch.enabled === undefined ? cur.enabled : !!patch.enabled;
  const participation = patch.participation === undefined ? cur.participation : String(patch.participation);
  if (!PARTICIPATION_MODES[participation]) throw new Error("participation 只能是 editorial 或 hot_signal");
  const intervalMinutes = patch.intervalMinutes === undefined ? cur.intervalMinutes : Number(patch.intervalMinutes);
  if (!Number.isInteger(intervalMinutes) || intervalMinutes < 30 || intervalMinutes > 10080) {
    throw new Error("intervalMinutes 需在 30–10080 分钟之间");
  }
  const nextRunAt = !enabled ? null : (patch.resetSchedule || !cur.nextRunAt ? new Date(Date.now() + 60_000).toISOString() : cur.nextRunAt);
  db.prepare(`
    UPDATE source_health SET enabled = ?, participation = ?, interval_minutes = ?, next_run_at = ? WHERE source = ?
  `).run(enabled ? 1 : 0, participation, intervalMinutes, nextRunAt, key);
  return getSourceRecord(key);
}

export function deleteCustomSource(key) {
  const cur = getSourceRecord(key);
  if (!cur) throw new Error(`信源 ${key} 不存在`);
  if (cur.isBuiltin) throw new Error("内置信源不可删除，可将其停用");
  db.prepare("DELETE FROM source_health WHERE source = ?").run(key);
}

export function computeAdaptiveInterval(currentMinutes, { perDay, emptyRuns = 0, consecutiveFailures = 0, participation = "editorial", minMinutes = 30, maxMinutes = 1440 }) {
  if (consecutiveFailures >= 2) return Math.min(maxMinutes, Math.max(currentMinutes, Math.round(currentMinutes * 1.5)));
  if (emptyRuns >= 4) return Math.min(maxMinutes, Math.max(currentMinutes, currentMinutes * 2));
  const signalMin = participation === "hot_signal" ? Math.max(minMinutes, 120) : minMinutes;
  if (perDay <= 0.1) return Math.min(maxMinutes, Math.max(currentMinutes, Math.round(currentMinutes * 1.8)));
  if (emptyRuns >= 2 || !perDay || perDay <= 0.15) {
    return Math.min(maxMinutes, Math.max(currentMinutes, Math.round(currentMinutes * 1.35)));
  }
  const target = 1440 / Math.max(1, perDay * 2);
  return Math.max(signalMin, Math.min(maxMinutes, Math.round(Math.max(Math.min(currentMinutes, target), minMinutes))));
}

export async function assertSourceNetworkTargets(config) {
  const { assertPublicTarget } = await import("./env.mjs");
  for (const u of config.urls || []) await assertPublicTarget(u);
  if (config.urlPrefix) await assertPublicTarget(config.urlPrefix);
}

export async function fetchTextForSource(url, options = {}) {
  const res = await httpRequest(url, { proxy: options.proxy ?? false, timeoutMs: options.timeoutMs || 15000, headers: options.headers || {}, signal: options.signal });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    throw err;
  }
  return text;
}
// Reject nested quantifiers / overlapping repeats that can cause catastrophic
// backtracking (ReDoS) even with bounded URL lengths.
export function isSafeUrlPattern(pat) {
  const s = String(pat || "");
  if (!s || s.length > 160) return false;
  // Strip escaped characters so \(+ etc. are not misread as group delimiters.
  const unescaped = s.replace(/\\./g, "_");
  // Nested quantifier groups such as (a+)+, (.*)* or ([ab]*){2,} cause exponential backtracking.
  if (/\([^()]*[+*{][^()]*\)\s*[*+{]/.test(unescaped)) return false;
  if (/[*+]\s*[*+]/.test(unescaped)) return false;
  if (/\{\d+(?:,\d*)?\}\s*[*+{]/.test(unescaped)) return false;
  return true;
}

