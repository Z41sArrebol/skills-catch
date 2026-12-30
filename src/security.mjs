import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { config } from "./env.mjs";
import { consumeDailyQuota, consumeRateLimitBucket, DATA_DIR } from "./db.mjs";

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

export function rateLimit(ip, scope, { capacity, refillPerSec }) {
  const ipHash = crypto.createHmac("sha256", saltSecret).update(String(ip)).digest("hex").slice(0, 32);
  return consumeRateLimitBucket(`${scope}:${ipHash}`, capacity, refillPerSec);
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
