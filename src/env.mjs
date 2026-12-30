import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";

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
  port: Number(process.env.PORT || 5190),
  kimiApiKey: process.env.KIMI_API_KEY || "",
  kimiBaseUrl: (process.env.KIMI_BASE_URL || "https://api.moonshot.cn/v1").replace(/\/+$/, ""),
  kimiModel: process.env.KIMI_MODEL || "k3.2-flash",
  githubToken: process.env.GITHUB_TOKEN || "",
  proxyUrl: process.env.PROXY_URL || "",
  chromePath: process.env.CHROME_PATH || "",
  redlibBaseUrl: (process.env.REDLIB_BASE_URL || "https://redlib.tiekoetter.com").replace(/\/+$/, ""),
  crawlCron: process.env.CRAWL_CRON || "20 3 * * *",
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

if (!config.proxyUrl) {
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

export async function httpRequest(url, options = {}) {
  const { proxy = false, timeoutMs = 20000, headers = {}, method = "GET", body } = options;
  const dispatcher = proxy && proxyAgent ? proxyAgent : directAgent;
  return undiciFetch(url, {
    dispatcher,
    method,
    body,
    headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9", ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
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

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findChromeExecutable() {
  if (config.chromePath && fs.existsSync(config.chromePath)) return config.chromePath;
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
