import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-proxy-"));
process.env.SKILLS_CATCH_DATA_DIR = tmp;

const dbMod = await import("../src/db.mjs");
const db = dbMod.default;
const { ipMatchesCidr, resolveClientIp, rateLimit } = await import("../src/security.mjs");
const { fetchRawReadme } = await import("../src/github.mjs");
const { searchYahooJp } = await import("../src/crawlers/x.mjs");

test.after(async () => {
  db.close();
  await new Promise((r) => setTimeout(r, 200));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("security salt is stored inside configured DATA_DIR with isolated boundary", () => {
  const keyFile = path.join(tmp, ".security-key");
  assert.ok(fs.existsSync(keyFile), ".security-key must live inside SKILLS_CATCH_DATA_DIR");
  assert.ok(fs.readFileSync(keyFile, "utf8").trim().length >= 32);
});

test("CIDR matching supports IPv4 and IPv6 networks", () => {
  assert.equal(ipMatchesCidr("10.2.3.4", "10.0.0.0/8"), true);
  assert.equal(ipMatchesCidr("11.2.3.4", "10.0.0.0/8"), false);
  assert.equal(ipMatchesCidr("2001:db8::1", "2001:db8::/32"), true);
  assert.equal(ipMatchesCidr("2001:db9::1", "2001:db8::/32"), false);
  assert.equal(ipMatchesCidr("::ffff:127.0.0.1", "127.0.0.1/32"), true);
});

test("XFF spoofing blocked for untrusted direct peers; trusted proxies resolve right-to-left", () => {
  const cidrs = ["127.0.0.1/32", "::1/128", "10.0.0.0/8"];
  // Direct untrusted client sends forged XFF: must be ignored.
  assert.equal(resolveClientIp({ remoteAddress: "203.0.113.9", xForwardedFor: "1.1.1.1", trustProxy: true, trustedProxyCidrs: cidrs }), "203.0.113.9");
  assert.equal(resolveClientIp({ remoteAddress: "203.0.113.9", xForwardedFor: "1.1.1.1", trustProxy: false, trustedProxyCidrs: cidrs }), "203.0.113.9");

  // Loopback reverse proxy: chain [spoofed-left, real-client, trusted-upstream-proxy] -> skip trusted right side, return first untrusted.
  assert.equal(resolveClientIp({ remoteAddress: "127.0.0.1", xForwardedFor: "6.6.6.6, 198.51.100.7, 10.1.2.3", trustProxy: true, trustedProxyCidrs: cidrs }), "198.51.100.7");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.2", xForwardedFor: "198.51.100.8, ::1", trustProxy: true, trustedProxyCidrs: cidrs }), "198.51.100.8");
});

test("rateLimit persists token buckets in SQLite keyed by HMAC, never plaintext IP", () => {
  const ip = "203.0.113.77";
  for (let i = 0; i < 2; i++) {
    const r = rateLimit(ip, "test-burst", { capacity: 2, refillPerSec: 0.01 });
    assert.equal(r.ok, true);
  }
  const blocked = rateLimit(ip, "test-burst", { capacity: 2, refillPerSec: 0.01 });
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter >= 1);
  const rows = db.prepare("SELECT key FROM rate_limit_buckets WHERE key LIKE 'test-burst:%'").all();
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].key.includes(ip));
});

test("fetchRawReadme and searchYahooJp immediately reject when signal already aborted", async () => {
  await assert.rejects(fetchRawReadme("octocat/Hello-World", "README.md", { signal: AbortSignal.abort() }), (e) => e.code === "ABORTED");
  await assert.rejects(searchYahooJp("claude skill", AbortSignal.abort()), (e) => e.code === "ABORTED");
});

test("extractCapabilities distinguishes scripts referenced in body and package installs", async () => {
  const { extractCapabilities } = await import("../src/capabilities.mjs");
  const md = [
    "---", "name: asset-check", "description: demo", "---",
    "# Asset Check",
    "Run `python3 scripts/analyze_report.py --input data.csv` then call `node helpers/validate.mjs`.",
    "Install prerequisites via `pip install beautifulsoup4 pandas` or `npm install cheerio`.",
    "This runs entirely offline and does not require network requests or any api key.",
  ].join("\n");
  const caps = extractCapabilities(md, [], "");
  assert.ok(caps.referencedScripts.some((s) => s.includes("analyze_report.py")));
  assert.ok(caps.referencedScripts.some((s) => s.includes("validate.mjs")));
  assert.ok(caps.externalPackages.includes("beautifulsoup4"));
  assert.ok(caps.externalPackages.includes("cheerio"));
  assert.equal(caps.inspectionScope.repoScriptsChecked, false);
  assert.equal(caps.offlineSafe, true);
  assert.equal(caps.offlineBasis, "checked");
});
