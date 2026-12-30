import { chromium } from "playwright-core";
import { httpText, httpJson, httpRequest, sleep, findChromeExecutable, config } from "../env.mjs";
import { getGithubToken } from "../github.mjs";

const SEARCH_QUERIES = [
  'site:x.com "SKILL.md" github',
  'site:x.com "claude skills" github',
  'site:x.com "claude code skill"',
  'site:x.com "agent skills" "SKILL.md"',
];

const JINA_DDG_QUERIES = [
  'site:x.com "SKILL.md" github',
  'site:x.com "claude skill" github',
  'site:x.com "claude skills" github',
  'site:x.com "agent skills" github',
  'site:x.com "npx skills add"',
  'site:x.com "claude code skill"',
  'site:x.com "SKILL.md" "npx"',
  'site:x.com "skills" "github.com" "claude"',
  'site:x.com "skill" "SKILL.md" "安装"',
  'site:x.com "claude技能" github',
  'site:x.com "skills" "claude" "开源" github',
  'site:x.com "agent skills" "skill" repo',
  'site:twitter.com "SKILL.md" github',
  'site:twitter.com "claude skills" github',
  'site:x.com "best claude skills"',
  'site:x.com "awesome claude skills"',
  'site:x.com "claude code skills" 推荐',
  'site:x.com "SKILL.md" "PDF"',
  'site:x.com "SKILL.md" "PPT"',
  'site:x.com "SKILL.md" "爬虫" OR "抓取"',
  'site:x.com "SKILL.md" "自动" github',
  'site:x.com "skill-creator" "github.com"',
  'site:x.com "agent skills" 开源',
  'site:x.com "claude code" "skills" 推荐 github',
];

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

const FALLBACK_PROFILES = [
  "AnthropicAI", "claudeai", "kepano", "mattpocockuk", "steipete", "GitHub_Daily",
  "GithubProjects", "berryxia", "op7418", "vista8", "shao__meng",
  "dotey", "bcherny", "trq212", "karpathy", "aigclink", "goocarlos", "tualatrix",
];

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

async function discoverViaGithubReadmes(onLog) {
  const found = new Set();
  const token = getGithubToken();
  if (!token) {
    onLog("GitHub token unavailable, skipping README tweet-link discovery");
    return found;
  }
  for (const q of README_QUERIES) {
    try {
      const resp = await httpRequest(
        `https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=40`,
        { proxy: false, headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github.text-match+json" }, timeoutMs: 15000 }
      );
      if (!resp.ok) {
        onLog(`README discovery "${q}": HTTP ${resp.status}`);
        await sleep(2500);
        continue;
      }
      const j = await resp.json();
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
      await Promise.all(rawCandidates.map(async (it) => {
        const p = it.path.split("/").map(encodeURIComponent).join("/");
        const rawUrl = `https://raw.githubusercontent.com/${it.repository.full_name}/HEAD/${p}`;
        for (const proxy of [true, false]) {
          try {
            const rr = await httpRequest(rawUrl, { proxy, timeoutMs: 9000 });
            if (rr.ok) {
              const txt = await rr.text();
              for (const pair of extractStatusIds(txt)) {
                const id = pair.split("/")[1];
                if (!found.has(id)) { found.add(id); added++; }
              }
              break;
            }
          } catch {}
        }
      }));
      onLog(`X link discovery via GitHub README "${q}": +${added} (unique ${found.size})`);
    } catch (e) {
      onLog(`README discovery error: ${e.message}`);
    }
    await sleep(2300);
  }
  return found;
}

async function searchYahooJp(query, signal) {
  const ids = new Set();
  const u = `https://search.yahoo.co.jp/search?p=${encodeURIComponent(query)}&n=20&ei=UTF-8`;
  try {
    const html = await httpText(u, { proxy: true, timeoutMs: 14000, signal });
    for (const s of extractStatusIds(html)) ids.add(s.split("/")[1]);
    for (const m of html.matchAll(/(?:x\.com|twitter\.com)(?:%2F|\/)[A-Za-z0-9_]{1,20}(?:%2F|\/)status(?:es)?(?:%2F|\/)(\d{15,22})/gi)) {
      ids.add(m[1]);
    }
  } catch {}
  return [...ids];
}

const UA_CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function discoverViaJinaDdg(signal, onLog) {
  const ids = new Set();
  let cursor = 0;
  let okCount = 0;
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (cursor < JINA_DDG_QUERIES.length && !signal?.aborted) {
      const q = JINA_DDG_QUERIES[cursor++];
      try {
        const u = "https://r.jina.ai/https://duckduckgo.com/html/?q=" + encodeURIComponent(q);
        const txt = await httpText(u, { proxy: true, timeoutMs: 22000, signal });
        okCount++;
        const before = ids.size;
        for (const m of txt.matchAll(/(?:x\.com|twitter\.com)(?:%2F|\/)([A-Za-z0-9_]{1,20})(?:%2F|\/)status(?:es)?(?:%2F|\/)(\d{15,22})/gi)) {
          ids.add(m[2]);
        }
        for (const s of extractStatusIds(txt)) ids.add(s.split("/")[1]);
        onLog(`X discovery via Jina+DDG "${q}": +${ids.size - before} ids (unique ${ids.size})`);
      } catch (e) {
        onLog(`X Jina+DDG query failed "${q}": ${e.message}`);
      }
      await sleep(1400, signal);
    }
  }));
  onLog(`X Jina+DDG finished: ${okCount}/${JINA_DDG_QUERIES.length} queries ok, ${ids.size} unique status ids`);
  return ids;
}

async function discoverViaYahooJpBrowser(queries, signal, onLog) {
  const ids = new Set();
  const executablePath = findChromeExecutable();
  if (!executablePath) return ids;
  if (signal?.aborted) return ids;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: config.proxyUrl ? { server: config.proxyUrl } : undefined,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const page = await (await browser.newContext({ userAgent: UA_CHROME, locale: "ja-JP" })).newPage();
    for (const q of queries) {
      if (signal?.aborted) break;
      try {
        await page.goto(`https://search.yahoo.co.jp/search?p=${encodeURIComponent(q)}&n=20&ei=UTF-8`, { waitUntil: "domcontentloaded", timeout: 20000 });
        await page.waitForTimeout(1500);
        const html = await page.content();
        const before = ids.size;
        for (const m of html.matchAll(/(?:x\.com|twitter\.com)(?:%2F|\/)[A-Za-z0-9_]{1,20}(?:%2F|\/)status(?:es)?(?:%2F|\/)(\d{15,22})/gi)) {
          ids.add(m[1]);
        }
        onLog(`X discovery via Yahoo JP "${q}": +${ids.size - before} ids (unique ${ids.size})`);
      } catch (e) {
        onLog(`X Yahoo JP error "${q}": ${e.message}`);
      }
      await sleep(4200, signal);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }
  return ids;
}

function tweetToPost(t, fallbackId, fallbackUser) {
  const id = String(t.id || fallbackId);
  const user = t.author?.screen_name || fallbackUser || "i";
  const parts = [t.text || t.raw_text?.text || ""];
  const facetUrls = (t.raw_text?.facets || []).filter((f) => f.type === "url" && f.replacement).map((f) => f.replacement);
  if (facetUrls.length) parts.push(facetUrls.join("\n"));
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
    parts.push(`[Quoted @${t.quote.author?.screen_name || ""}]: ${t.quote.text || ""}`);
    for (const f of t.quote.raw_text?.facets || []) if (f.replacement) parts.push(f.replacement);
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
    created_at: t.created_at ? new Date(t.created_at).toISOString() : null,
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
      const articleResult = node.article?.article_results?.result;
      let content = fullText;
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
          created_at: legacy.created_at ? new Date(legacy.created_at).toISOString() : null,
        });
      }
    } catch {}
  }
  for (const v of Object.values(node)) {
    if (v && typeof v === "object") parseGqlTweets(v, out);
  }
}

async function crawlXViaProfiles(signal, onLog) {
  const executablePath = findChromeExecutable();
  if (!executablePath || signal?.aborted) return [];
  const out = new Map();
  const deadline = Date.now() + 60000;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: config.proxyUrl ? { server: config.proxyUrl } : undefined,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const onAbort = () => { browser.close().catch(() => {}); };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "en-US",
    });
    const page = await context.newPage();
    page.on("response", async (res) => {
      const u = res.url();
      if (u.includes("/graphql/") && (u.includes("UserOriginalsTimeline") || u.includes("UserTweets"))) {
        try {
          const text = await res.text();
          if (text.includes("Tweet")) parseGqlTweets(JSON.parse(text), out);
        } catch {}
      }
    });

    for (const profile of FALLBACK_PROFILES) {
      if (signal?.aborted || Date.now() > deadline) break;
      try {
        await page.goto(`https://x.com/${profile}`, { waitUntil: "domcontentloaded", timeout: 20000 }).catch(() => {});
        const start = Date.now();
        while (Date.now() - start < 5000 && Date.now() < deadline) {
          await page.waitForTimeout(500);
          const articleCount = await page.evaluate(() => document.querySelectorAll("article").length).catch(() => 0);
          if (articleCount >= 3 && Date.now() - start > 2500) break;
        }
      } catch {}
    }
    onLog(`X public profile timelines collected ${out.size} tweets`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }
  return [...out.values()];
}

export async function crawlX(signal, onLog = () => {}) {
  const postsMap = new Map();
  const foundIds = new Set();
  const deadline = Date.now() + 250000;

  const [fromReadmes, fromJina] = await Promise.all([
    discoverViaGithubReadmes(onLog),
    discoverViaJinaDdg(signal, onLog),
  ]);
  if (signal?.aborted) return [];
  for (const id of fromReadmes) foundIds.add(id);
  for (const id of fromJina) foundIds.add(id);

  const yahooQueries = [
    ...SEARCH_QUERIES,
    'site:x.com "npx skills add"',
    'site:x.com "claude skills" 推荐',
    'site:x.com "SKILL.md" 开源',
  ];
  if (!signal?.aborted) try {
    const yahooIds = await discoverViaYahooJpBrowser(yahooQueries, signal, onLog);
    for (const id of yahooIds) foundIds.add(id);
  } catch (e) {
    onLog(`X Yahoo JP browser fallback failed: ${e.message}`);
    for (const q of SEARCH_QUERIES) {
      for (const id of await searchYahooJp(q)) foundIds.add(id);
      await sleep(4500, signal);
    }
  }
  onLog(`X candidate status ids before hydration: ${foundIds.size}`);

  if (signal?.aborted) return [];
  const idList = [...foundIds].slice(0, 380);
  for (let i = 0; i < idList.length; i += 8) {
    if (signal?.aborted || Date.now() > deadline) break;
    const batch = idList.slice(i, i + 8);
    const results = await Promise.all(batch.map(async (id) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const data = await httpJson(`https://api.fxtwitter.com/status/${id}`, { proxy: true, timeoutMs: 12000, signal });
          return data?.tweet ? tweetToPost(data.tweet, id, "") : null;
        } catch {
          if (attempt === 0) await sleep(500);
        }
      }
      return null;
    }));
    for (const r of results) if (r) postsMap.set(r.id, r);
    await sleep(200, signal);
  }
  onLog(`X hydrated ${postsMap.size} tweets via FxTwitter`);

  if (!signal?.aborted) {
    try {
      const profilePosts = await crawlXViaProfiles(signal, onLog);
      for (const p of profilePosts) if (!postsMap.has(p.id)) postsMap.set(p.id, p);
    } catch (e) {
      onLog(`X profile timeline error: ${e.message}`);
    }
  }

  return [...postsMap.values()];
}
