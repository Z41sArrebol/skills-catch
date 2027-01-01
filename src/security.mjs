import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { config } from "./env.mjs";
import db, { consumeDailyQuota, releaseDailyQuota, consumeRateLimitBucket, applyRateLimitBucketDelta, DATA_DIR } from "./db.mjs";

export { consumeDailyQuota, releaseDailyQuota };

const keyDir = DATA_DIR;
fs.mkdirSync(keyDir, { recursive: true });
const keyPath = path.join(keyDir, ".security-key");
let saltSecret;
const loadOrCreateSalt = () => {
  try {
    const existing = fs.readFileSync(keyPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  } catch {}
  saltSecret = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(keyPath, saltSecret, { mode: 0o600, flag: "wx" });
    return saltSecret;
  } catch (e) {
    if (e.code === "EEXIST") {
      const again = fs.readFileSync(keyPath, "utf8").trim();
      if (again.length >= 32) return again;
    }
    fs.writeFileSync(keyPath, saltSecret, { mode: 0o600 });
    return saltSecret;
  }
};
saltSecret = loadOrCreateSalt();

function parseIpBigInt(rawIp) {
  let ip = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (ip.startsWith("::ffff:") && ip.slice(7).includes(".")) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    let v = 0n;
    for (const p of parts) v = (v << 8n) | BigInt(p);
    return { family: 4, bits: 32, value: v };
  }
  if (net.isIPv6(ip)) {
    let head = ip, tail = "";
    const dbl = ip.indexOf("::");
    if (dbl !== -1) { head = ip.slice(0, dbl); tail = ip.slice(dbl + 2); }
    const parsePart = (part) => {
      if (!part) return [];
      const segs = part.split(":");
      const out = [];
      for (const s of segs) {
        if (s.includes(".")) {
          const v4 = s.split(".").map(Number);
          out.push(((v4[0] << 8) | v4[1]).toString(16), ((v4[2] << 8) | v4[3]).toString(16));
        } else out.push(s);
      }
      return out;
    };
    const h = parsePart(head), t = parsePart(tail);
    const groups = dbl !== -1 ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
    if (groups.length !== 8) return null;
    let v = 0n;
    for (const g of groups) v = (v << 16n) | BigInt(parseInt(g || "0", 16));
    return { family: 6, bits: 128, value: v };
  }
  return null;
}

export function ipMatchesCidr(ip, cidrSpec) {
  const target = parseIpBigInt(ip);
  if (!target) return false;
  const spec = String(cidrSpec || "").trim();
  if (!spec) return false;
  const [addrPart, prefixPart] = spec.split("/");
  const base = parseIpBigInt(addrPart);
  if (!base || base.family !== target.family) return false;
  const prefix = prefixPart !== undefined ? Number(prefixPart) : base.bits;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > base.bits) return false;
  const shift = BigInt(base.bits - prefix);
  return (base.value >> shift) === (target.value >> shift);
}

export function isTrustedProxyIp(ip, cidrs = config.trustedProxyCidrs) {
  const list = Array.isArray(cidrs) ? cidrs : String(cidrs || "").split(",");
  return list.some((c) => ipMatchesCidr(ip, c));
}

// Walk X-Forwarded-For from right (closest hop to this server) to left, skipping
// trusted proxies. Untrusted direct peers can never spoof their address via XFF.
export function resolveClientIp({ remoteAddress, xForwardedFor, trustProxy = config.trustProxy, trustedProxyCidrs = config.trustedProxyCidrs }) {
  const cleanRemote = String(remoteAddress || "0.0.0.0").replace(/^::ffff:/i, "");
  if (!trustProxy || !isTrustedProxyIp(cleanRemote, trustedProxyCidrs)) return cleanRemote;
  const chain = String(xForwardedFor || "").split(",").map((s) => s.trim().replace(/^\[|\]$/g, "")).filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    const cand = chain[i].replace(/^::ffff:/i, "");
    const parsed = parseIpBigInt(cand);
    if (!parsed) continue;
    if (isTrustedProxyIp(cand, trustedProxyCidrs)) continue;
    return cand;
  }
  return cleanRemote;
}

export function getClientIp(req) {
  return resolveClientIp({
    remoteAddress: req.socket?.remoteAddress || "0.0.0.0",
    xForwardedFor: req.headers["x-forwarded-for"],
  });
}

export function isLoopback(ip) {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

export function hashIp(ip) {
  const day = new Date().toISOString().slice(0, 10);
  const hmac = crypto.createHmac("sha256", saltSecret).update(`${day}:${ip}`).digest("hex");
  return crypto.createHash("sha256").update(`${day}:${hmac}`).digest("hex").slice(0, 32);
}

export function hashIpStable(ip) {
  return crypto.createHmac("sha256", saltSecret).update(ip).digest("hex");
}

export function hashIpMonthly(ip) {
  const month = new Date().toISOString().slice(0, 7);
  const hmac = crypto.createHmac("sha256", saltSecret).update(`${month}:monthly:${ip}`).digest("hex");
  return crypto.createHash("sha256").update(`monthly:${month}:${hmac}`).digest("hex").slice(0, 32);
}

export function hashIpMonthlyPrev(ip) {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  const month = d.toISOString().slice(0, 7);
  const hmac = crypto.createHmac("sha256", saltSecret).update(`${month}:monthly:${ip}`).digest("hex");
  return crypto.createHash("sha256").update(`monthly:${month}:${hmac}`).digest("hex").slice(0, 32);
}

// IPv6 end hosts can rotate arbitrary interface addresses inside one /64 prefix.
// Bind event tokens and rate-limit buckets to /64 so rotating suffixes inside a
// single allocation cannot multiply per-IP quotas. IPv4 stays exact so unrelated
// users behind a shared carrier/NAT /24 do not share one quota bucket.
export function clientIpGroup(rawIp) {
  const parsed = parseIpBigInt(rawIp);
  if (!parsed) return String(rawIp || "0.0.0.0");
  if (parsed.family === 4) return `v4:${parsed.value.toString(16)}`;
  return `v6:${(parsed.value >> 64n).toString(16)}::/64`;
}

const EVENT_TOKEN_TTL_MS = 15 * 60 * 1000;

export function issueEventToken(ip, skillId, scope = "detail") {
  const exp = Date.now() + EVENT_TOKEN_TTL_MS;
  const bind = crypto.createHmac("sha256", saltSecret).update(`evbind:${clientIpGroup(ip)}`).digest("hex").slice(0, 24);
  const body = `${exp}.${bind}.${scope}.${String(skillId || "").slice(0, 80)}`;
  const sig = crypto.createHmac("sha256", saltSecret).update(`ev:${body}`).digest("base64url");
  return Buffer.from(`${exp}.${scope}`, "utf8").toString("base64url") + "." + sig;
}

export function verifyEventToken(token, ip, skillId, scope = "detail") {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) return false;
  let meta = "";
  try { meta = Buffer.from(parts[0], "base64url").toString("utf8"); } catch { return false; }
  const [expStr, scopeGot] = meta.split(".");
  const exp = Number(expStr);
  if (scopeGot !== scope || !Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + EVENT_TOKEN_TTL_MS + 5000) return false;
  const bind = crypto.createHmac("sha256", saltSecret).update(`evbind:${clientIpGroup(ip)}`).digest("hex").slice(0, 24);
  const body = `${exp}.${bind}.${scope}.${String(skillId || "").slice(0, 80)}`;
  const expectedSig = crypto.createHmac("sha256", saltSecret).update(`ev:${body}`).digest("base64url");
  const a = Buffer.from(parts[1]), b = Buffer.from(expectedSig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// In-memory fast path avoids SQLite writes for normal browsing and blocks rotating-IP
// floods before they can create unbounded rate_limit_buckets rows. Buckets are still
// synced to SQLite during bursts so limits survive process restarts.
const memBuckets = new Map();
const MEM_BUCKETS_MAX = 50000;

export function rateLimit(ip, scope, { capacity, refillPerSec }) {
  const key = `${scope}:${crypto.createHmac("sha256", saltSecret).update(clientIpGroup(ip)).digest("hex").slice(0, 32)}`;
  const now = Date.now();
  let entry = memBuckets.get(key);
  if (!entry) {
    if (memBuckets.size >= MEM_BUCKETS_MAX) {
      let toDrop = Math.floor(MEM_BUCKETS_MAX / 4);
      for (const [k, v] of memBuckets) {
        if (v.unsynced > 0) continue;
        memBuckets.delete(k);
        if (--toDrop <= 0) break;
      }
    }
    const first = consumeRateLimitBucket(key, capacity, refillPerSec, now);
    entry = { tokens: first.ok ? first.remaining : 0, updatedAt: now, unsynced: 0, lastSync: now };
    memBuckets.set(key, entry);
    if (!first.ok) return first;
    return { ok: true, remaining: first.remaining };
  }
  entry.tokens = Math.min(capacity, entry.tokens + ((now - entry.updatedAt) / 1000) * refillPerSec);
  entry.updatedAt = now;
  if (entry.tokens < 1) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((1 - entry.tokens) / refillPerSec)) };
  }
  entry.tokens -= 1;
  entry.unsynced += 1;
  if (entry.tokens < capacity * 0.5 || entry.unsynced >= 16 || now - entry.lastSync > 60_000) {
    const delta = entry.unsynced;
    entry.unsynced = 0;
    entry.lastSync = now;
    const res = applyRateLimitBucketDelta(key, delta, capacity, refillPerSec, now);
    if (res) entry.tokens = Math.min(entry.tokens, res.remaining);
  }
  return { ok: true, remaining: Math.floor(entry.tokens) };
}

export function checkDailySearchQuota(ipHash) {
  return consumeDailyQuota("search", ipHash, config.searchDailyPerIp);
}

export function checkDailyVoteQuota(ipHash) {
  return consumeDailyQuota("vote", ipHash, 60);
}

function parseHostPort(rawHost, defaultProto = "http:") {
  try {
    const u = new URL(`${defaultProto}//${String(rawHost || "")}`);
    const hostname = u.hostname.toLowerCase() === "localhost" ? "127.0.0.1" : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    return { hostname, port };
  } catch {
    return null;
  }
}

export function isAllowedHostHeader(req) {
  const parsed = parseHostPort(req.headers.host, resolveRequestProtocol(req));
  if (!parsed) return false;
  const allowed = allowedCanonicalHosts();
  // Always allow direct loopback probes (local uptime monitors / health checks);
  // canonical URLs and sitemap still use PUBLIC_ORIGIN exclusively.
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1") {
    return true;
  }
  if (config.publicOrigin) {
    return allowed.has(`${parsed.hostname}:${parsed.port}`);
  }
  const bindHost = String(config.host || "127.0.0.1").toLowerCase();
  return parsed.hostname === bindHost || allowed.has(parsed.hostname) || allowed.has(`${parsed.hostname}:${parsed.port}`);
}

function allowedCanonicalHosts() {
  const set = new Set();
  if (config.publicOrigin) {
    try {
      const u = new URL(config.publicOrigin);
      set.add(u.hostname.toLowerCase());
      set.add(`${u.hostname.toLowerCase()}:${u.port || (u.protocol === "https:" ? "443" : "80")}`);
    } catch {}
  }
  for (const s of String(process.env.ALLOWED_HOSTS || "").split(",")) {
    const v = s.trim().toLowerCase();
    if (!v) continue;
    set.add(v);
    if (!v.includes(":")) set.add(`${v}:443`);
  }
  return set;
}

export function resolveRequestProtocol(req) {
  if (config.publicOrigin) {
    try { return new URL(config.publicOrigin).protocol; } catch {}
  }
  const remote = String(req.socket?.remoteAddress || "").replace(/^::ffff:/i, "");
  if (isTrustedProxyIp(remote)) {
    const fwd = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
    if (fwd === "https" || fwd === "http") return `${fwd}:`;
  }
  return "http:";
}

export function resolvePublicOrigin(req) {
  if (config.publicOrigin) return config.publicOrigin;
  const host = String(req.headers.host || `127.0.0.1:${config.port}`).replace(/[^A-Za-z0-9.:[\]-]/g, "");
  return `${resolveRequestProtocol(req)}//${host}`;
}

export function isSameOrigin(req) {
  const proto = resolveRequestProtocol(req);
  const target = parseHostPort(req.headers.host, proto);
  if (!target) return false;
  if (config.publicOrigin) {
    try {
      const pub = new URL(config.publicOrigin);
      if (target.hostname !== pub.hostname.toLowerCase() || target.port !== (pub.port || (pub.protocol === "https:" ? "443" : "80"))) {
        const isLoopbackTarget = isLoopback(target.hostname) && !config.isProduction;
        if (!isLoopbackTarget) return false;
      }
    } catch {}
  }
  for (const h of [req.headers.origin, req.headers.referer]) {
    if (!h) continue;
    try {
      const u = new URL(String(h));
      const src = parseHostPort(u.host, u.protocol);
      if (!src || src.hostname !== target.hostname || src.port !== target.port) return false;
    } catch {
      return false;
    }
  }
  const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (site === "cross-site") return false;
  return true;
}

export function isAuthorizedAdmin(req, ip) {
  if (config.adminToken) {
    const auth = String(req.headers.authorization || "");
    const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const a = Buffer.from(given);
    const b = Buffer.from(config.adminToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  // Without ADMIN_TOKEN, local admin is only for direct loopback connections in
  // non-production with no proxy configuration and no forwarding headers at all.
  if (!config.allowLocalAdmin || config.trustProxy) return false;
  const remote = String(req.socket?.remoteAddress || "");
  const proxyHeaders = ["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host", "x-forwarded-proto"];
  const hasProxyHeader = proxyHeaders.some((h) => req.headers[h] !== undefined);
  const directLoopback = isLoopback(remote) && !hasProxyHeader;
  return config.allowLocalAdmin && directLoopback && isLoopback(ip);
}

export function cleanUntrustedText(value, maxLen = 200) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, " ")
    .replace(/<\/?(?:untrusted_data|system|assistant|user|instruction)[^>]*>/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function wrapUntrustedPayload(obj) {
  const safe = JSON.stringify(obj).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `<untrusted_data>\n${safe}\n</untrusted_data>`;
}

export function safeHttpUrl(url, fallback = "") {
  try {
    const u = new URL(String(url || ""));
    if (u.protocol === "https:" || u.protocol === "http:") return u.toString();
  } catch {}
  return fallback;
}
