import { chromium } from "playwright-core";
import { httpText, httpJson, httpRequest, sleep, findChromeExecutable, config } from "../env.mjs";
import { getGithubToken } from "../github.mjs";
import { isAbortError, makeAbortError, sleepOrAbort, throwIfAborted, errorKind, tweetCreatedAt } from "./common.mjs";

const README_QUERIES = [
  'filename:README.md "SKILL.md" "x.com"',
  'filename:README.md "claude skill" "x.com"',
  'filename:README.md "claude skills" "x.com"',
  'filename:README.md "agent skills" "x.com"',
  'filename:README.md "SKILL.md" "twitter.com"',
  'filename:README.md "skill" "status/" "x.com" claude',
  'filename:README.md "npx skills" "x.com"',
  'filename:README.md "SKILL.md" "t.co"',
];

const BASE_PROFILES = [
  "AnthropicAI", "claudeai", "kepano", "mattpocockuk", "steipete", "GitHub_Daily",
  "GithubProjects", "berryxia", "op7418", "vista8", "shao__meng",
  "dotey", "bcherny", "trq212", "karpathy", "aigclink", "goocarlos", "tualatrix",
];

export function expandTweetUrls(text, facets = []) {
  let out = String(text || "");
  for (const f of facets) {
    if (f && f.type === "url" && f.original && f.replacement && /^https?:\/\/(t\.co|x\.com)\//i.test(f.original)) {
      out = out.split(f.original).join(f.replacement);
    }
  }
  return out;
}

export function extractStatusIds(text) {
  if (!text) return [];
  const unescaped = String(text)
    .replace(/\\u002F/g, "/")
    .replace(/\\\//g, "/")
    .replace(/&amp;/g, "&")
    .replace(/%2F/gi, "/");
  const ids = new Set();
  for (const m of unescaped.matchAll(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,20})\/status(?:es)?\/(\d{15,22})/g)) {
    ids.add(`${m[1]}/${m[2]}`);
  }
  return [...ids];
}

export async function discoverViaGithubReadmes(onLog = () => {}, signal) {
  const found = new Set();
  const token = getGithubToken();
  if (!token) {
    onLog("GitHub token unavailable, skipping README tweet-link discovery");
    return found;
  }
  for (const q of README_QUERIES) {
    throwIfAborted(signal);
    try {
      const resp = await httpRequest(
        `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=40`,
        { proxy: false, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.text-match+json" }, timeoutMs: 15000, signal }
      );
      throwIfAborted(signal);
      if (!resp.ok) {
        onLog(`README discovery [http_${resp.status}] "${q}"`);
        await sleepOrAbort(2500, signal);
        continue;
      }
      const j = await resp.json();
      throwIfAborted(signal);
      let added = 0;
      for (const item of j.items || []) {
        for (const tm of item.text_matches || []) {
          for (const pair of extractStatusIds(tm.fragment || "")) {
            const id = pair.split("/")[1];
            if (!found.has(id)) { found.add(id); added++; }
          }
        }
      }
      const rawCandidates = (j.items || []).slice(0, 10);
      let rawFetchFailures = 0;
      await Promise.all(rawCandidates.map(async (it) => {
        const p = it.path.split("/").map(encodeURIComponent).join("/");
        const rawUrl = `https://raw.githubusercontent.com/${it.repository.full_name}/HEAD/${p}`;
        for (const proxy of [true, false]) {
          throwIfAborted(signal);
          try {
            const rr = await httpRequest(rawUrl, { proxy, timeoutMs: 9000, signal });
            if (rr.ok) {
              const txt = await rr.text();
              for (const pair of extractStatusIds(txt)) {
                const id = pair.split("/")[1];
                if (!found.has(id)) { found.add(id); added++; }
              }
              break;
            }
          } catch (e) {
            if (isAbortError(e, signal)) throw makeAbortError();
            rawFetchFailures++;
          }
        }
      }));
      onLog(`X link discovery via GitHub README "${q}": +${added} (unique ${found.size})${rawFetchFailures ? `, raw fetch errors ${rawFetchFailures}` : ""}`);
    } catch (e) {
      if (isAbortError(e, signal)) throw makeAbortError();
      onLog(`README discovery error [${errorKind(e)}]: ${String(e.message || e).slice(0, 140)}`);
    }
    await sleepOrAbort(2300, signal);
  }
  return found;
}

export async function searchYahooJp(query, signal, onLog = () => {}) {
  const ids = new Set();
  const u = `https://search.yahoo.co.jp/search?p=${encodeURIComponent(query)}&n=20&ei=UTF-8`;
  try {
    const html = await httpText(u, { proxy: true, timeoutMs: 14000, signal });
    throwIfAborted(signal);
    for (const s of extractStatusIds(html)) ids.add(s.split("/")[1]);
    for (const m of html.matchAll(/(?:x\.com|twitter\.com)(?:%2F|\/)[A-Za-z0-9_]{1,20}(?:%2F|\/)status(?:es)?(?:%2F|\/)(\d{15,22})/gi)) {
      ids.add(m[1]);
    }
  } catch (e) {
    if (isAbortError(e, signal)) throw makeAbortError();
    onLog(`X Yahoo JP HTTP fallback [${errorKind(e)}]: ${String(e.message || e).slice(0, 120)}`);
  }
  return [...ids];
}

const UA_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function discoverViaYahooJpBrowser(queries, signal, onLog) {
  const ids = new Set();
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error("Chrome/Chromium not found for Yahoo browser fallback");
  throwIfAborted(signal);
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: config.proxyUrl ? { server: config.proxyUrl } : undefined,
    args: ["--disable-blink-features=AutomationControlled", ...(config.chromeNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
  });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const page = await (await browser.newContext({ userAgent: UA_CHROME, locale: "ja-JP" })).newPage();
    let okPages = 0;
    for (const q of queries) {
      throwIfAborted(signal);
      try {
        await page.goto(`https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}&n=20&ei=UTF-8`, { waitUntil: "domcontentloaded", timeout: 20000 });
        await sleepOrAbort(1500, signal);
        const html = await page.content();
        throwIfAborted(signal);
        okPages++;
        const before = ids.size;
        for (const m of html.matchAll(/(?:x\.com|twitter\.com)(?:%2F|\/)[A-Za-z0-9_]{1,20}(?:%2F|\/)status(?:es)?(?:%2F|\/)(\d{15,22})/gi)) {
          ids.add(m[1]);
        }
        onLog(`X discovery via Yahoo JP "${q}": +${ids.size - before} ids (unique ${ids.size})`);
      } catch (e) {
        if (isAbortError(e, signal)) throw makeAbortError();
        onLog(`X Yahoo JP error [${errorKind(e)}] "${q}": ${String(e.message || e).slice(0, 120)}`);
      }
      await sleepOrAbort(4200, signal);
    }
    if (okPages === 0 && queries.length) throw new Error("Yahoo JP browser returned no readable pages");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }
  return ids;
}

function tweetToPost(t, fallbackId, fallbackUser) {
  const id = String(t.id || fallbackId);
  const user = t.author?.screen_name || fallbackUser || "i";
  const rawBody = t.text || t.raw_text?.text || "";
  const facetUrls = (t.raw_text?.facets || []).filter((f) => f.type === "url" && f.replacement).map((f) => f.replacement);
  const expanded = expandTweetUrls(rawBody, t.raw_text?.facets || []);
  const parts = [expanded];
  const extraUrls = facetUrls.filter((u) => !expanded.includes(u));
  if (extraUrls.length) parts.push(extraUrls.join("\n"));
  let title = "";
  if (t.article) {
    title = t.article.title || "";
    parts.push(title, t.article.preview_text || "");
    for (const b of t.article.content?.blocks || []) {
      if (b.text && b.text.trim()) parts.push(b.text.trim());
      for (const u of b.data?.urls || []) if (u.text) parts.push(u.text);
    }
  }
  if (t.quote) {
    const qText = expandTweetUrls(t.quote.text || "", t.quote.raw_text?.facets || []);
    parts.push(`[Quoted @${t.quote.author?.screen_name || ""}]: ${qText}`);
    for (const f of t.quote.raw_text?.facets || []) if (f.replacement && !qText.includes(f.replacement)) parts.push(f.replacement);
  }
  const content = parts.filter(Boolean).join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  if (content.length < 20) return null;
  return {
    id: `x:${id}`,
    platform: "x",
    title: title || (content.split("\n")[0] || "").slice(0, 120),
    url: `https://x.com/${user}/status/${id}`,
    author: user,
    content: content.slice(0, 24000),
    score: t.likes || 0,
    likes: t.likes || 0,
    comments: Number.isFinite(Number(t.replies)) ? Number(t.replies) : null,
    created_at: tweetCreatedAt(id, t.created_at),
  };
}

function parseGqlTweets(node, out) {
  if (!node || typeof node !== "object") return;
  if (node.__typename === "Tweet" && (node.rest_id || node.legacy?.full_text) && (node.legacy || node.note_tweet)) {
    try {
      const legacy = node.legacy || {};
      const userResult = node.core?.user_results?.result;
      const screenName = userResult?.core?.screen_name || userResult?.legacy?.screen_name || "i";
      const fullText = node.note_tweet?.note_tweet_results?.result?.text || legacy.full_text || "";
      const urls = (legacy.entities?.urls || []).map((u) => u.expanded_url).filter(Boolean);
      let expandedText = fullText;
      for (const u of legacy.entities?.urls || []) {
        if (u.url && u.expanded_url && !/pic\.x\.com|x\.com\/.*\/photo\//.test(u.expanded_url)) {
          expandedText = expandedText.split(u.url).join(u.expanded_url);
        }
      }
      const articleResult = node.article?.article_results?.result;
      let content = expandedText;
      if (articleResult) {
        content += `\n\n# ${articleResult.title || ""}\n${articleResult.preview_text || ""}`;
        for (const b of articleResult.content_state?.blocks || []) {
          if (b.text) content += "\n" + b.text;
        }
        const artJson = JSON.stringify(articleResult);
        for (const m of artJson.matchAll(/https?:\\?\/\\?\/(?:www\.)?github\.com\\?\/[A-Za-z0-9_.-]+\\?\/[A-Za-z0-9_.-]+/g)) {
          content += "\n" + m[0].replace(/\\/g, "");
        }
      }
      if (urls.length) content += "\n" + urls.join("\n");
      const quoteTweet = node.quoted_status_result?.result;
      if (quoteTweet?.legacy?.full_text) {
        content += `\n\n[Quoted]: ${quoteTweet.legacy.full_text}`;
      }
      const restId = String(node.rest_id);
      const key = `x:${restId}`;
      if (!out.has(key) && content.length > 20) {
        out.set(key, {
          id: key,
          platform: "x",
          title: articleResult?.title || content.split("\n")[0].slice(0, 120),
          url: `https://x.com/${screenName}/status/${restId}`,
          author: screenName,
          content: content.slice(0, 24000),
          score: legacy.favorite_count || 0,
          likes: legacy.favorite_count || 0,
          comments: legacy.reply_count ?? null,
          created_at: tweetCreatedAt(restId, legacy.created_at),
        });
      }
    } catch (e) {
      // Malformed single tweet node must not break the timeline stream.
      out.parseErrors = (out.parseErrors || 0) + 1;
    }
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === "object") parseGqlTweets(v, out);
  }
}

export function rankXProfiles(topAuthors = []) {
  const core = ["AnthropicAI", "claudeai", "shao__meng", "op7418", "dotey", "mattpocockuk"];
  const out = [];
  const seen = new Set();
  for (const h of [...topAuthors, ...core, ...BASE_PROFILES]) {
    const clean = String(h || "").replace(/^@/, "").trim();
    if (!clean || !/^[A-Za-z0-9_]{1,20}$/.test(clean) || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

async function crawlXViaProfiles(signal, onLog, profiles = BASE_PROFILES.slice(0, 8), budgetMs = 45000) {
  const executablePath = findChromeExecutable();
  if (!executablePath || signal?.aborted) return [];
  const out = new Map();
  const deadline = Date.now() + budgetMs;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: config.proxyUrl ? { server: config.proxyUrl } : undefined,
    args: ["--disable-blink-features=AutomationControlled", ...(config.chromeNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
  });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const context = await browser.newContext({ userAgent: UA_CHROME, locale: "en-US" });
    const page = await context.newPage();
    let gqlResponseErrors = 0;
    page.on("response", async (res) => {
      const u = res.url();
      if (u.includes("/graphql/") && (u.includes("UserOriginalsTimeline") || u.includes("UserTweets"))) {
        try {
          const text = await res.text();
          if (text.includes("Tweet")) parseGqlTweets(JSON.parse(text), out);
        } catch {
          if (!signal?.aborted) gqlResponseErrors++;
        }
      }
    });

    let navFailures = 0;
    const lastErrors = [];
    for (const profile of profiles) {
      if (signal?.aborted || Date.now() > deadline) break;
      try {
        try {
          await page.goto(`https://x.com/${profile}`, { waitUntil: "domcontentloaded", timeout: 12000 });
        } catch (e) {
          if (isAbortError(e, signal) || signal?.aborted) throw makeAbortError();
          navFailures++;
          if (lastErrors.length < 3) lastErrors.push(`${profile}:${errorKind(e)}`);
          continue;
        }
        const start = Date.now();
        while (Date.now() - start < 3800 && Date.now() < deadline && !signal?.aborted) {
          await sleep(500, signal);
          if (signal?.aborted) throw makeAbortError();
          const articleCount = await page.evaluate(() => document.querySelectorAll("article").length).catch((e) => {
            if (signal?.aborted) throw makeAbortError();
            return 0;
          });
          if (articleCount >= 3 && Date.now() - start > 1800) break;
        }
      } catch (e) {
        if (isAbortError(e, signal) || signal?.aborted) throw makeAbortError();
        navFailures++;
        if (lastErrors.length < 3) lastErrors.push(`${profile}:${errorKind(e)}`);
      }
    }
    onLog(`X public profile timelines collected ${out.size} tweets${navFailures ? ` (profile errors ${navFailures}: ${lastErrors.join(", ")})` : ""}${out.parseErrors ? `, gql parse skips ${out.parseErrors}` : ""}`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }
  return [...out.values()];
}

async function expandShortLinksHttp(idsText) {
  // Kept small: FxTwitter already expands facets; this only resolves leftover t.co links via HEAD redirect.
  const shortUrls = [...new Set([...String(idsText || "").matchAll(/https?:\/\/t\.co\/[A-Za-z0-9]+/g)].map((m) => m[0]))].slice(0, 12);
  if (!shortUrls.length) return "";
  const expanded = [];
  await Promise.all(shortUrls.map(async (u) => {
    try {
      const r = await fetch(u, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(5000) });
      if (r.url && r.url !== u && !r.url.includes("x.com/i/")) expanded.push(r.url);
    } catch {}
  }));
  return expanded.length ? expanded.join("\n") : "";
}

export async function crawlX(signal, onLog = () => {}, srcCtx = {}) {
  const postsMap = new Map();
  const foundIds = new Set();
  const previewMode = srcCtx?.previewMode === true;
  const deadline = Date.now() + (previewMode ? 26000 : 250000);
  const knownIds = new Set(Array.isArray(srcCtx.knownPostIds) ? srcCtx.knownPostIds.map((id) => String(id).replace(/^x:/, "")) : []);
  const priorityIds = Array.isArray(srcCtx.priorityStatusIds) ? srcCtx.priorityStatusIds : [];
  for (const id of priorityIds) foundIds.add(String(id));

  if (!previewMode) {
    const fromReadmes = await discoverViaGithubReadmes(onLog, signal);
    if (signal?.aborted) throw makeAbortError();
    for (const id of fromReadmes) foundIds.add(id);
  }

  const yahooQueries = [
    'site:x.com "npx skills add"',
    'site:x.com "claude skills" 推荐',
    'site:x.com "SKILL.md" 开源',
    'site:x.com "agent skills" github',
    'site:x.com "SKILL.md" "github.com" after:' + new Date(Date.now() - 45 * 86400_000).toISOString().slice(0, 10),
  ];
  if (previewMode && !signal?.aborted) {
    const results = await Promise.all(yahooQueries.slice(0, 3).map((q) => searchYahooJp(q, signal, onLog)));
    for (const arr of results) for (const id of arr) foundIds.add(id);
  } else if (!signal?.aborted) {
    try {
      const yahooIds = await discoverViaYahooJpBrowser(yahooQueries, signal, onLog);
      for (const id of yahooIds) foundIds.add(id);
    } catch (e) {
      if (isAbortError(e, signal)) throw makeAbortError();
      onLog(`X Yahoo JP browser fallback failed [${errorKind(e)}]: ${String(e.message || e).slice(0, 140)}`);
      for (const q of yahooQueries.slice(0, 3)) {
        if (signal?.aborted) break;
        for (const id of await searchYahooJp(q, signal, onLog)) foundIds.add(id);
        await sleepOrAbort(4500, signal);
      }
    }
  }
  throwIfAborted(signal);
  const freshCandidateIds = [...foundIds].filter((id) => !knownIds.has(String(id)));
  onLog(`X candidate status ids before hydration: ${foundIds.size} (${freshCandidateIds.length} new, ${foundIds.size - freshCandidateIds.length} already stored)`);

  if (signal?.aborted) return [];
  const idList = freshCandidateIds.slice(0, previewMode ? 48 : 320);
  const hydrationErrors = new Map();
  let hydrationAttempts = 0;
  for (let i = 0; i < idList.length; i += 8) {
    if (signal?.aborted || Date.now() > deadline) break;
    const batch = idList.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (id) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        hydrationAttempts++;
        try {
          const data = await httpJson(`https://api.fxtwitter.com/status/${id}`, { proxy: true, timeoutMs: 12000, signal });
          return data?.tweet ? tweetToPost(data.tweet, id, "") : null;
        } catch (e) {
          if (isAbortError(e, signal)) throw makeAbortError();
          const kind = errorKind(e);
          hydrationErrors.set(kind, (hydrationErrors.get(kind) || 0) + 1);
          if (attempt === 0) await sleepOrAbort(500, signal);
        }
      }
      return null;
    }));
    for (const r of results) if (r) postsMap.set(r.id, r);
    await sleepOrAbort(200, signal);
  }
  const hydSummary = [...hydrationErrors.entries()].map(([k, n]) => `${k}:${n}`).join(", ");
  onLog(`X hydrated ${postsMap.size} tweets via FxTwitter${hydSummary ? ` (failed attempts by kind: ${hydSummary})` : ""}`);
  if (idList.length > 0 && postsMap.size === 0 && hydrationAttempts > 0 && !hydrationErrors.size) {
    onLog("X FxTwitter returned empty payloads for all candidates");
  }

  if (!previewMode && !signal?.aborted && Date.now() - (deadline - 250000) < 160000) {
    try {
      const profilePosts = await crawlXViaProfiles(signal, onLog, rankXProfiles(srcCtx.topAuthors || []), 40000);
      let keptFromProfiles = 0;
      for (const p of profilePosts) {
        if (postsMap.has(p.id) || knownIds.has(p.id.replace(/^x:/, ""))) continue;
        const ageMs = p.created_at ? Date.now() - Date.parse(p.created_at) : 0;
        if (ageMs > 30 * 86400_000) continue;
        if (!/skill\.md|skills\s+add|agent\s+skills?|claude\s+skills?|codex\s+skills?|\bskills?\b|技能|github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(`${p.title}\n${p.content}`)) continue;
        postsMap.set(p.id, p);
        keptFromProfiles++;
      }
      onLog(`X profile timelines added ${keptFromProfiles} fresh skill-related tweets`);
    } catch (e) {
      if (isAbortError(e, signal)) throw makeAbortError();
      onLog(`X profile timeline error [${errorKind(e)}]: ${e.message}`);
    }
  }

  // Resolve remaining bare t.co links on fresh posts when they do not already carry a github URL.
  const needTco = [...postsMap.values()].filter((p) => p.content.includes("t.co/") && !p.content.includes("github.com")).slice(0, 30);
  if (needTco.length && !signal?.aborted) {
    let resolved = 0;
    await Promise.all(needTco.map(async (p) => {
      const extra = await expandShortLinksHttp(p.content);
      if (extra) {
        p.content = (p.content + "\n" + extra).slice(0, 24000);
        resolved++;
      }
    }));
    if (resolved) onLog(`X resolved t.co links for ${resolved} tweets`);
  }

  const posts = [...postsMap.values()];
  return { posts, cursor: { lastRunAt: new Date().toISOString() }, parsedTotal: foundIds.size };
}
