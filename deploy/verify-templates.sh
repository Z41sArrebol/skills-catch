#!/usr/bin/env bash
# Real verification of Dockerfile and deploy/nginx.conf.example.
# Run on a Linux host with docker, nginx, openssl, curl and node installed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

IMAGE="skills-catch:template-verify"
CONTAINER="sc-template-verify"
VOLUME="sc-template-verify-data"
WORK="$(mktemp -d)"

cleanup() {
  set +e
  docker rm -f "$CONTAINER" sc-drain-reopen >/dev/null 2>&1
  docker volume rm "$VOLUME" >/dev/null 2>&1
  if [[ -f "$WORK/pid" ]]; then
    sudo kill "$(cat "$WORK/pid")" >/dev/null 2>&1
    sleep 1
  fi
  sudo rm -rf "$WORK"
}
trap cleanup EXIT

echo "== 1. nginx -t against deploy/nginx.conf.example =="
mkdir -p "$WORK/cache" "$WORK/client_body" "$WORK/proxy"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$WORK/key.pem" -out "$WORK/cert.pem" \
  -days 1 -subj "/CN=skills.example.com" >/dev/null 2>&1
sed -e "s#/var/cache/nginx#$WORK/cache#g" \
    -e "s#listen 443 ssl http2;#listen 127.0.0.1:18443 ssl http2;#" \
    -e "/^server {/a\\    ssl_certificate $WORK/cert.pem;\n    ssl_certificate_key $WORK/key.pem;" \
    deploy/nginx.conf.example > "$WORK/snippet.conf"
{
  echo "user root;"
  echo "worker_processes 1;"
  echo "pid $WORK/nginx.pid;"
  echo "error_log $WORK/error.log;"
  echo "events {}"
  echo "http {"
  echo "  access_log off;"
  echo "  client_body_temp_path $WORK/client_body;"
  echo "  proxy_temp_path $WORK/proxy;"
  echo "  include $WORK/snippet.conf;"
  echo "}"
} > "$WORK/nginx.conf"
nginx -t -c "$WORK/nginx.conf" -p "$WORK"

echo "== 2. docker build =="
docker build -t "$IMAGE" .

echo "== 3. production fail-fast without ADMIN_TOKEN =="
if docker run --rm "$IMAGE" >"$WORK/failfast.log" 2>&1; then
  echo "ERROR: container started without ADMIN_TOKEN"
  exit 1
fi
grep -q "生产配置校验未通过" "$WORK/failfast.log"
echo "Production fail-fast verified"

echo "== 4. non-root boot, writable named volume and health check =="
docker volume create "$VOLUME" >/dev/null
docker run -d --name "$CONTAINER" \
  -v "$VOLUME":/app/data \
  -e ADMIN_TOKEN="template-verify-admin-token-0123456789abcdef" \
  -e PUBLIC_ORIGIN="https://skills.example.com" \
  -p 127.0.0.1:5190:5190 \
  "$IMAGE" >/dev/null

live=0
for _ in $(seq 1 40); do
  if curl -fsS -H "Host: skills.example.com" http://127.0.0.1:5190/api/health 2>/dev/null | grep -q '"status":"live"'; then
    live=1
    break
  fi
  sleep 1
done
if [[ "$live" != "1" ]]; then
  docker logs "$CONTAINER" || true
  echo "ERROR: container did not become live"
  exit 1
fi
docker exec "$CONTAINER" sh -c 'test "$(id -u)" != "0" && touch /app/data/.verify && rm /app/data/.verify'
echo "Non-root user and named volume write OK"

echo "== 5. local ONNX semantic model inference inside container =="
docker exec "$CONTAINER" node --input-type=module -e '
import { embedQuery } from "./src/semantic-search.mjs";
const vec = await embedQuery("帮我整理会议纪要");
if (!vec || vec.length <= 0) {
  console.error("embedQuery returned no vector");
  process.exit(1);
}
console.log("embedQuery OK, dimension =", vec.length);
'

echo "== 6. Chromium + playwright-core inside container =="
for sandbox_flag in 1 0; do
  echo "-- CHROME_NO_SANDBOX=$sandbox_flag"
  if docker exec -e CHROME_NO_SANDBOX="$sandbox_flag" "$CONTAINER" node --input-type=module -e '
import { chromium } from "playwright-core";
import { findChromeExecutable, config } from "./src/env.mjs";
const executablePath = findChromeExecutable();
if (!executablePath) { console.error("no chromium executable found"); process.exit(1); }
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ["--disable-blink-features=AutomationControlled", ...(config.chromeNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
});
const page = await browser.newPage();
await page.setContent("<h1>ok</h1>");
const text = await page.textContent("h1");
await browser.close();
if (text !== "ok") process.exit(1);
console.log("Chromium launch + page OK:", executablePath);
' 2>"$WORK/chrome-$sandbox_flag.err"; then
    echo "RESULT CHROME_NO_SANDBOX=$sandbox_flag: PASS"
  else
    echo "RESULT CHROME_NO_SANDBOX=$sandbox_flag: FAIL (last lines below)"
    tail -n 8 "$WORK/chrome-$sandbox_flag.err" || true
    if [[ "$sandbox_flag" == "1" ]]; then
      echo "ERROR: CHROME_NO_SANDBOX=1 must work in container"
      exit 1
    fi
  fi
done

echo "== 7. Nginx reverse proxy: routing, sitemap cache and rate limit =="
sudo nginx -c "$WORK/nginx.conf" -p "$WORK"
cp "$WORK/nginx.pid" "$WORK/pid"

home_code="$(curl -k -s -o /dev/null -w '%{http_code}' -H 'Host: skills.example.com' https://127.0.0.1:18443/)"
[[ "$home_code" == "200" ]] || { echo "ERROR: Nginx proxy home returned $home_code"; exit 1; }

curl -k -s -o /dev/null -D "$WORK/smap1.h" -H 'Host: skills.example.com' https://127.0.0.1:18443/sitemap.xml
sleep 0.3
curl -k -s -o /dev/null -D "$WORK/smap2.h" -H 'Host: skills.example.com' https://127.0.0.1:18443/sitemap.xml
grep -qi '^x-cache-status: HIT' "$WORK/smap2.h" || {
  echo "ERROR: second sitemap request did not hit Nginx proxy_cache"
  cat "$WORK/smap2.h"
  exit 1
}

limited=0
for _ in $(seq 1 150); do
  code="$(curl -k -s -o /dev/null -w '%{http_code}' -H 'Host: skills.example.com' https://127.0.0.1:18443/api/skills?limit=1)"
  if [[ "$code" == "503" || "$code" == "429" ]]; then limited=1; break; fi
done
[[ "$limited" == "1" ]] || { echo "ERROR: Nginx limit_req never rejected burst traffic"; exit 1; }
echo "Nginx proxy, sitemap cache HIT and limit_req all verified"

echo "== 8. Graceful SIGTERM drain in container with concurrent in-flight requests =="
docker run -d --name sc-drain-reopen -e ADMIN_TOKEN="template-verify-admin-token-0123456789abcdef" -e PUBLIC_ORIGIN="https://skills.example.com" -p 127.0.0.1:15299:5190 "$IMAGE" >/dev/null
for _ in $(seq 1 40); do
  if curl -fsS -H "Host: skills.example.com" http://127.0.0.1:15299/api/health 2>/dev/null | grep -q '"status":"live"'; then break; fi
  sleep 1
done
node --input-type=module -e '
import net from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

// Establish real TCP connections first, queue HTTP requests and hold off reading
// until after SIGTERM so responses are genuinely in-flight during shutdown.
const tasks = [];
await new Promise((resolve, reject) => {
  let connected = 0;
  for (let i = 0; i < 20; i++) {
    tasks.push(new Promise((done) => {
      const sock = net.createConnection(15299, "127.0.0.1");
      let buf = Buffer.alloc(0);
      let err = null;
      sock.pause();
      sock.on("connect", () => {
        sock.write("GET /api/skills?limit=60 HTTP/1.1\r\nHost: skills.example.com\r\nConnection: close\r\n\r\n");
        connected++;
        if (connected === 20) resolve();
      });
      sock.on("error", (e) => { err = e; });
      sock.on("close", () => {
        if (err) return done({ error: err.code || err.message });
        const sep = buf.indexOf("\r\n\r\n");
        const head = sep >= 0 ? buf.subarray(0, sep).toString() : "";
        try {
          const parsed = JSON.parse(buf.subarray(sep + 4).toString("utf8"));
          done({ status: Number(head.split(" ")[1]), ok: Array.isArray(parsed.items), len: buf.length });
        } catch (e) {
          done({ error: "incomplete_body", head: head.slice(0, 40), len: buf.length });
        }
      });
      sock.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); });
      setTimeout(() => { sock.resume(); }, 500);
      sock.on("end", () => sock.end());
    }));
  }
});
const killPromise = execFileAsync("docker", ["kill", "--signal=SIGTERM", "sc-drain-reopen"]);
const results = await Promise.all(tasks);
await killPromise;
const bad = results.filter((r) => r.error || r.status !== 200 || !r.ok);
if (bad.length) {
  console.error("Drain failed for", bad.length, "requests, sample:", bad[0]);
  process.exit(1);
}
console.log("All 20 in-flight connections drained with HTTP 200 and complete JSON:", results[0].len, "bytes sample");
'
docker wait sc-drain-reopen | grep -qx '0' || {
  echo "ERROR: container did not exit 0 on SIGTERM"
  docker logs sc-drain-reopen 2>&1 | tail -n 30
  exit 1
}
docker rm -f sc-drain-reopen >/dev/null
docker stop --time 10 "$CONTAINER" >/dev/null
docker inspect -f '{{.State.ExitCode}}' "$CONTAINER" | grep -qx '0' || {
  echo "ERROR: main container did not exit 0 on SIGTERM"
  exit 1
}
echo "Container exited cleanly with code 0 on SIGTERM"
echo "ALL TEMPLATE VERIFICATIONS PASSED"
