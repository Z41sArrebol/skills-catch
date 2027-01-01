import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT } from "./env.mjs";

const publicDir = path.join(ROOT, "public");
let versionCache = { hash: "", version: "" };

// One shared version across the whole frontend module graph: any edit to HTML, CSS or any
// JS/MJS module bumps every asset URL together, so parent and child modules can never mix.
export function currentAssetVersion() {
  const files = [
    "index.html", "style.css", "fonts.css", "icons-data.js", "app.js",
    ...fs.readdirSync(path.join(publicDir, "js")).filter((f) => f.endsWith(".mjs")).map((f) => `js/${f}`),
  ].sort();
  const sha = crypto.createHash("sha256");
  for (const rel of files) {
    try {
      sha.update(rel).update("\0").update(fs.readFileSync(path.join(publicDir, rel))).update("\0");
    } catch {
      sha.update(rel).update(":missing\0");
    }
  }
  const hash = sha.digest("hex");
  if (versionCache.hash !== hash) {
    versionCache = { hash, version: hash.slice(0, 12) };
  }
  return versionCache.version;
}

function versionImports(source, version) {
  return source.replace(
    /((?:import|export)\s+(?:[^"';]*?\s+from\s+)?|import\s*\(\s*)(["'])(\.[^"']+)\2/g,
    (full, prefix, quote, specifier) => {
      const clean = specifier.split("?")[0];
      return `${prefix}${quote}${clean}?v=${version}${quote}`;
    }
  );
}

export function renderVersionedIndexHtml() {
  const version = currentAssetVersion();
  const raw = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
  return raw.replace(/(\s(?:href|src)=")(\/(?:style\.css|app\.js|icons-data\.js|fonts\.css))(?:\?v=[^"]*)?"/g, `$1$2?v=${version}"`);
}

const CODE_MIME = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
};

export function readVersionedPublicFile(filePath, url, reqHeaders = {}) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  const ext = path.extname(filePath).toLowerCase();
  const isCode = Object.prototype.hasOwnProperty.call(CODE_MIME, ext);
  const version = currentAssetVersion();
  let body;
  if (isCode && (ext === ".js" || ext === ".mjs")) {
    body = Buffer.from(versionImports(fs.readFileSync(filePath, "utf8"), version), "utf8");
  } else {
    body = fs.readFileSync(filePath);
  }
  const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
  const requestedV = url.searchParams.get("v") || "";
  const headers = {
    "content-type": CODE_MIME[ext] || ({ ".html": "text/html; charset=utf-8" }[ext] || "application/octet-stream"),
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "content-security-policy": "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
    "etag": etag,
  };
  if (ext === ".woff2" || ext === ".woff") headers["cache-control"] = "public, max-age=31536000, immutable";
  else if (requestedV && requestedV === version) headers["cache-control"] = "public, max-age=31536000, immutable";
  else if (isCode || ext === ".html") headers["cache-control"] = "no-cache";
  else headers["cache-control"] = "public, max-age=3600";

  if (reqHeaders["if-none-match"] === etag) return { notModified: true, headers };
  return { body, etag, headers, ext };
}
