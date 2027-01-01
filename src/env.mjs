import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import dns from "node:dns/promises";
import { fileURLToPath } from "node:url";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";
import { chromium } from "playwright-core";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export const config = {
  dataDir: process.env.SKILLS_CATCH_DATA_DIR ? path.resolve(process.env.SKILLS_CATCH_DATA_DIR) : path.join(ROOT, "data"),
  port: Number(process.env.PORT || 5190),
  host: process.env.HOST || "127.0.0.1",
  isProduction: process.env.NODE_ENV === "production",
  trustProxy: process.env.TRUST_PROXY === "1" || process.env.TRUST_PROXY === "true",
  trustedProxyCidrs: (process.env.TRUSTED_PROXY_CIDRS || "127.0.0.1/32,::1/128").split(",").map((s) => s.trim()).filter(Boolean),
  adminToken: process.env.ADMIN_TOKEN || "",
  allowLocalAdmin: process.env.NODE_ENV !== "production" && process.env.ALLOW_LOCAL_ADMIN === "1",
  publicOrigin: (process.env.PUBLIC_ORIGIN || "").replace(/\/+$/, ""),
  searchDailyPerIp: Number(process.env.SEARCH_DAILY_PER_IP || 8),
  rateSearchCapacity: Number(process.env.RATE_SEARCH_CAPACITY || 8),
  rateSearchRefillPerSec: Number(process.env.RATE_SEARCH_REFILL_PER_SEC || 0.12),
  rateSearchPageCapacity: Number(process.env.RATE_SEARCH_PAGE_CAPACITY || 60),
  rateSearchPageRefillPerSec: Number(process.env.RATE_SEARCH_PAGE_REFILL_PER_SEC || 2),
  rateApiPostCapacity: Number(process.env.RATE_API_POST_CAPACITY || 30),
  rateApiPostRefillPerSec: Number(process.env.RATE_API_POST_REFILL_PER_SEC || 1),
  rateApiGetCapacity: Number(process.env.RATE_API_GET_CAPACITY || 240),
  rateApiGetRefillPerSec: Number(process.env.RATE_API_GET_REFILL_PER_SEC || 8),
  searchLlmDailyBudget: Number(process.env.SEARCH_LLM_DAILY_BUDGET || 300),
  crawlLlmDailyBudget: Number(process.env.CRAWL_LLM_DAILY_BUDGET || 6000),
  llmGlobalDailyHttpBudget: Number(process.env.LLM_GLOBAL_DAILY_HTTP_BUDGET || 1500),
  llmGlobalDailyTokenBudget: Number(process.env.LLM_GLOBAL_DAILY_TOKEN_BUDGET || 8000000),
  kimiSearchApiKey: process.env.KIMI_SEARCH_API_KEY || "",
  kimiApiKey: process.env.KIMI_API_KEY || "",
  kimiBaseUrl: (process.env.KIMI_BASE_URL || "https://api.moonshot.cn/v1").replace(/\/+$/, ""),
  kimiModel: process.env.KIMI_MODEL || "k3.2-flash",
  githubToken: process.env.GITHUB_TOKEN || "",
  proxyUrl: process.env.PROXY_URL || "",
  chromePath: process.env.CHROME_PATH || "",
  chromeNoSandbox: process.env.CHROME_NO_SANDBOX === "1",
  redlibBaseUrl: (process.env.REDLIB_BASE_URL || "https://redlib.tiekoetter.com").replace(/\/+$/, ""),
  crawlCron: process.env.CRAWL_CRON || "20 3 * * *",
  serverRequestTimeoutMs: Number(process.env.SERVER_REQUEST_TIMEOUT_MS || 45000),
  serverHeadersTimeoutMs: Number(process.env.SERVER_HEADERS_TIMEOUT_MS || 10000),
  serverKeepAliveTimeoutMs: Number(process.env.SERVER_KEEPALIVE_TIMEOUT_MS || 5000),
  serverMaxConnections: Number(process.env.SERVER_MAX_CONNECTIONS || 512),
  postMaxOffset: Number(process.env.POST_MAX_OFFSET || 5000),
  adminVerifyCooldownMs: Number(process.env.ADMIN_VERIFY_COOLDOWN_MS || 10 * 60_000),
  adminVerifyDailyMax: Number(process.env.ADMIN_VERIFY_DAILY_MAX || 6),
  adminVerifyDailySandboxMax: Number(process.env.ADMIN_VERIFY_DAILY_SANDBOX_MAX || 180),
  allowGitCredential: process.env.NODE_ENV !== "production" && process.env.ALLOW_GIT_CREDENTIAL !== "0",
  backupIntervalMs: Number(process.env.BACKUP_INTERVAL_MS || 24 * 3600_000),
  alertDiskFreeMb: Number(process.env.ALERT_DISK_FREE_MB || 1024),
  alertMemoryRssMb: Number(process.env.ALERT_MEMORY_RSS_MB || 1024),
  alertBacklogTasks: Number(process.env.ALERT_BACKLOG_TASKS || 500),
  semanticSearchEnabled: process.env.SEMANTIC_SEARCH_ENABLED !== "0",
  semanticModelId: process.env.SEMANTIC_MODEL_ID || "Xenova/bge-small-zh-v1.5",
  semanticModelPath: process.env.SEMANTIC_MODEL_PATH || "",
  semanticAllowDownload: process.env.SEMANTIC_ALLOW_DOWNLOAD === "1",
  semanticThreads: Number(process.env.SEMANTIC_THREADS || 0),
  searchHistoryEnabled: process.env.SEARCH_HISTORY_ENABLED !== "0",
};

function isPortOpen(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => done(true));
    socket.on("timeout", () => done(false));
    socket.on("error", () => done(false));
  });
}

if (!config.proxyUrl && !config.isProduction) {
  for (const port of [7890, 7897]) {
    if (await isPortOpen(port)) {
      config.proxyUrl = `http://127.0.0.1:${port}`;
      break;
    }
  }
}

const directAgent = new Agent({ connectTimeout: 10000 });
let proxyAgent = null;
if (config.proxyUrl) {
  proxyAgent = new ProxyAgent({ uri: config.proxyUrl, connectTimeout: 12000 });
}

export const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function ipv4IsPrivate(v4) {
  const [a, b] = String(v4 || "").split(".").map(Number);
  if (![a, b].every(Number.isInteger)) return true;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

function ipv6BigInt(ip) {
  const clean = String(ip).replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const dbl = clean.indexOf("::");
  const head = dbl === -1 ? clean : clean.slice(0, dbl);
  const tail = dbl === -1 ? "" : clean.slice(dbl + 2);
  const parsePart = (part) => {
    if (!part) return [];
    const out = [];
    for (const s of part.split(":")) {
      if (!s) continue;
      if (s.includes(".")) {
        const v = s.split(".").map(Number);
        if (v.length !== 4 || v.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push(((v[0] << 8) | v[1]).toString(16), ((v[2] << 8) | v[3]).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
        out.push(s);
      }
    }
    return out;
  };
  const h = parsePart(head), t = parsePart(tail);
  if (!h || !t) return null;
  const groups = dbl !== -1 ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  if (groups.length !== 8) return null;
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(parseInt(g, 16));
  return v;
}

function isPrivateIp(rawIp) {
  if (!rawIp) return true;
  const clean = String(rawIp).replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (net.isIPv4(clean)) return ipv4IsPrivate(clean);
  const v = ipv6BigInt(clean);
  if (v === null) return true;
  const top32 = v >> 32n;
  // ::/96 (IPv4-compatible + unspecified + loopback) and ::ffff:0:0/96 (IPv4-mapped)
  if (top32 === 0n || top32 === 0xffffn) {
    const low32 = Number(v & 0xffffffffn);
    const v4 = [(low32 >>> 24) & 255, (low32 >>> 16) & 255, (low32 >>> 8) & 255, low32 & 255].join(".");
    return ipv4IsPrivate(v4);
  }
  // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast, 2001:db8::/32 documentation
  if ((v >> 121n) === 126n || (v >> 118n) === 1018n || (v >> 120n) === 255n || (v >> 96n) === 0x20010db8n) return true;
  return false;
}

function isAllowedPrivateOrigin(u) {
  try {
    const targetOrigin = new URL(u).origin;
    const bareHost = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return [config.redlibBaseUrl, config.kimiBaseUrl].filter(Boolean).some((base) => {
      const b = new URL(base);
      if (b.origin !== targetOrigin) return false;
      const bHost = b.hostname.replace(/^\[|\]$/g, "").toLowerCase();
      return net.isIP(bHost) || bHost === "localhost" || isPrivateIp(bHost);
    });
  } catch {
    return false;
  }
}

export async function assertPublicTarget(targetUrl) {
  let u;
  try { u = new URL(String(targetUrl)); } catch { throw new Error("Invalid target URL"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Blocked non-HTTP target URL");
  if (u.username || u.password) throw new Error("Blocked target URL with embedded credentials");
  if (isAllowedPrivateOrigin(u)) return;
  const bareHost = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost)) {
    if (isPrivateIp(bareHost)) throw new Error("Blocked private network target");
    return;
  }
  if (/^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home|.*\.lan)$/i.test(u.hostname)) {
    throw new Error("Blocked private DNS target");
  }
  try {
    const addrs = await dns.lookup(u.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error("Blocked private DNS target");
  } catch (e) {
    throw new Error(e.message.includes("Blocked") ? e.message : `DNS resolution failed for ${u.hostname}`);
  }
}

export async function httpRequest(url, options = {}) {
  const { proxy = false, timeoutMs = 20000, headers = {}, method = "GET", body, signal, deadlineMs = 0, maxBodyBytes = 0 } = options;
  if (deadlineMs > 0 && Date.now() >= deadlineMs) throw Object.assign(new Error("Source deadline exceeded"), { code: "DEADLINE_EXCEEDED", name: "TimeoutError", deadlineExceeded: true });
  const effectiveTimeoutMs = deadlineMs > 0 ? Math.max(1000, Math.min(timeoutMs, deadlineMs - Date.now())) : timeoutMs;
  const dispatcher = proxy && proxyAgent ? proxyAgent : directAgent;
  const timeoutSignal = effectiveTimeoutMs > 0 ? AbortSignal.timeout(effectiveTimeoutMs) : null;
  const combinedSignal = signal && timeoutSignal
    ? (AbortSignal.any ? AbortSignal.any([signal, timeoutSignal]) : signal)
    : (signal || timeoutSignal);
  let currentUrl = String(url);
  let curMethod = method;
  let curBody = body;
  const baseHeaders = { "user-agent": UA, "accept-language": "en-US,en;q=0.9", ...headers };
  try {
  for (let hop = 0; hop <= 3; hop++) {
    const isConfiguredPrivate = isAllowedPrivateOrigin(currentUrl);
    if (!isConfiguredPrivate) await assertPublicTarget(currentUrl);
    const res = await undiciFetch(currentUrl, {
      dispatcher,
      method: curMethod,
      body: curBody,
      redirect: "manual",
      headers: baseHeaders,
      signal: combinedSignal,
    });
    const location = res.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(res.status) && location && hop < 3) {
      res.body?.cancel?.();
      const nextUrl = new URL(location, currentUrl);
      try {
        if (isConfiguredPrivate && new URL(currentUrl).origin !== nextUrl.origin) {
          throw new Error("Blocked cross-origin redirect from configured private endpoint");
        }
      } catch (e) {
        if (e.message.startsWith("Blocked")) throw e;
      }
      if (nextUrl.origin !== new URL(currentUrl).origin) {
        for (const k of Object.keys(baseHeaders)) {
          if (/^(authorization|cookie|proxy-authorization)$/i.test(k)) delete baseHeaders[k];
        }
      }
      currentUrl = nextUrl.toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && curMethod === "POST")) {
        curMethod = "GET";
        curBody = undefined;
      }
      continue;
    }
    if (maxBodyBytes > 0 && res.body && res.status !== 204 && res.status !== 304) {
      const reader = res.body.getReader();
      let sent = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            if (sent >= maxBodyBytes) {
              controller.close();
              await reader.cancel().catch(() => {});
              return;
            }
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            if (sent + value.byteLength > maxBodyBytes) {
              controller.enqueue(value.subarray(0, maxBodyBytes - sent));
              sent = maxBodyBytes;
              controller.close();
              await reader.cancel().catch(() => {});
              return;
            }
            sent += value.byteLength;
            controller.enqueue(value);
          } catch (e) {
            controller.error(e);
          }
        },
        cancel(reason) {
          return reader.cancel(reason).catch(() => {});
        },
      });
      return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    return res;
  }
  } catch (e) {
    if (!signal?.aborted && timeoutSignal?.aborted) {
      throw Object.assign(new Error(`Request timeout after ${effectiveTimeoutMs}ms for ${new URL(currentUrl).hostname}`), { code: "ETIMEDOUT", name: "TimeoutError", deadlineExceeded: deadlineMs > 0 && Date.now() >= deadlineMs - 200 });
    }
    throw e;
  }
}

export async function httpText(url, options = {}) {
  const res = await httpRequest(url, options);
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    err.body = text.slice(0, 300);
    throw err;
  }
  return text;
}

export async function httpJson(url, options = {}) {
  const text = await httpText(url, options);
  return JSON.parse(text);
}

export const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() {
    if (signal) signal.removeEventListener("abort", done);
    clearTimeout(timer);
    resolve();
  }
  if (signal) signal.addEventListener("abort", done, { once: true });
});

export function findChromeExecutable() {
  if (config.chromePath && fs.existsSync(config.chromePath)) return config.chromePath;
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {}
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return undefined;
}
