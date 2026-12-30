import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { config, ROOT } from "./env.mjs";
import { consumeDailyQuota } from "./db.mjs";

const keyDir = path.join(ROOT, "data");
fs.mkdirSync(keyDir, { recursive: true });
const keyPath = path.join(keyDir, ".security-key");
let saltSecret;
try {
  saltSecret = fs.readFileSync(keyPath, "utf8").trim();
  if (saltSecret.length < 32) throw new Error("short key");
} catch {
  saltSecret = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(keyPath, saltSecret, { mode: 0o600 });
}

export function getClientIp(req) {
  let ip = req.socket?.remoteAddress || "0.0.0.0";
  if (config.trustProxy) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (xff && net.isIP(xff)) ip = xff;
  }
  return ip.replace(/^::ffff:/, "");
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

const buckets = new Map();

export function rateLimit(ip, scope, { capacity, refillPerSec }) {
  const key = `${scope}:${ip}`;
  const now = Date.now();
  let b = buckets.get(key);
  if (!b) {
    b = { tokens: capacity, last: now };
    buckets.set(key, b);
  }
  b.tokens = Math.min(capacity, b.tokens + ((now - b.last) / 1000) * refillPerSec);
  b.last = now;
  if (b.tokens < 1) {
    const retryAfter = Math.max(1, Math.ceil((1 - b.tokens) / refillPerSec));
    return { ok: false, retryAfter };
  }
  b.tokens -= 1;
  if (buckets.size > 50000) {
    for (const [k, v] of buckets) if (now - v.last > 3600_000) buckets.delete(k);
  }
  return { ok: true, remaining: Math.floor(b.tokens) };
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
  const parsed = parseHostPort(req.headers.host);
  if (!parsed) return false;
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1") return true;
  const extra = String(process.env.ALLOWED_HOSTS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bindHost = String(config.host || "127.0.0.1").toLowerCase();
  return parsed.hostname === bindHost || extra.includes(parsed.hostname);
}

export function isSameOrigin(req) {
  const target = parseHostPort(req.headers.host);
  if (!target) return false;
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
  return config.allowLocalAdmin && isLoopback(ip);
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
