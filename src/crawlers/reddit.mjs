import { chromium } from "playwright-core";
import { config, findChromeExecutable, sleep } from "../env.mjs";
import { isAbortError, makeAbortError, sleepOrAbort, throwIfAborted } from "./common.mjs";

const SUBREDDIT_FEEDS = [
  { path: "/r/claudeskills/top?t=all", label: "r/claudeskills top all" },
  { path: "/r/claudeskills/top?t=month", label: "r/claudeskills top month" },
  { path: "/r/claudeskills/new", label: "r/claudeskills new" },
  { path: "/r/ClaudeCode/search?q=skill+github&restrict_sr=on&sort=new&t=month", label: "r/ClaudeCode skill github" },
  { path: "/r/ClaudeAI/search?q=SKILL.md&restrict_sr=on&sort=new&t=month", label: "r/ClaudeAI SKILL.md" },
  { path: "/r/ClaudeCode/search?q=SKILL.md&restrict_sr=on&sort=top&t=year", label: "r/ClaudeCode SKILL.md top" },
  { path: "/search?q=%22SKILL.md%22+OR+%22agent+skills%22&type=posts&sort=new&t=month", label: "Reddit recent SKILL.md new" },
];

async function passGandalfIfNeeded(page, maxMs = 20000, signal) {
  const t0 = Date.now();
  let confirmClicked = false;
  while (Date.now() - t0 < maxMs) {
    throwIfAborted(signal);
    try {
      const st = await page.evaluate(() => {
        const posts = document.querySelectorAll(".post, .comment").length;
        const isGandalf = document.title === "Gandalf" || location.pathname.startsWith("/.gandalf") || document.title.startsWith("Loading ");
        const bodyLen = (document.body && document.body.innerText ? document.body.innerText.length : 0);
        const form = document.querySelector('form[action="/.gandalf/confirm"]');
        const confirmBox = document.querySelector("#g-confirm");
        const confirmVisible = confirmBox && getComputedStyle(confirmBox).display !== "none" && confirmBox.getAttribute("aria-hidden") !== "true";
        return { posts, isGandalf, hasForm: !!form, confirmVisible, bodyLen };
      });
      throwIfAborted(signal);
      if (st.posts > 0 || (!st.isGandalf && st.bodyLen > 300 && Date.now() - t0 > 2500)) return true;
      if (st.isGandalf && st.hasForm && st.confirmVisible && !confirmClicked) {
        confirmClicked = true;
        try {
          await page.click('form[action="/.gandalf/confirm"] button[type="submit"]', { timeout: 5000 });
        } catch (e) {
          if (signal?.aborted) throw makeAbortError();
        }
        await sleepOrAbort(1500, signal);
      }
    } catch (e) {
      if (isAbortError(e, signal)) throw makeAbortError();
    }
    await sleepOrAbort(800, signal);
  }
  return false;
}

function parseScore(s) {
  const txt = String(s || "").trim().toLowerCase().replace(/,/g, "");
  const m = txt.match(/([\d.]+)\s*(k|m)?/);
  if (!m) return 0;
  const mult = m[2] === "k" ? 1000 : m[2] === "m" ? 1000000 : 1;
  return Math.round(parseFloat(m[1]) * mult);
}

export async function crawlReddit(signal, onLog = () => {}, srcCtx = {}) {
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH");

  const base = config.redlibBaseUrl;
  const proxy = config.proxyUrl || undefined;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: proxy ? { server: proxy } : undefined,
    args: ["--disable-blink-features=AutomationControlled", ...(config.chromeNoSandbox ? ["--no-sandbox", "--disable-dev-shm-usage"] : [])],
  });

  const onAbort = () => { browser.close().catch(() => {}); };
  if (signal?.aborted) { await browser.close().catch(() => {}); return []; }
  signal?.addEventListener("abort", onAbort, { once: true });
  const postsMap = new Map();
  const detailQueue = [];
  const preview = Boolean(srcCtx.preview || srcCtx.previewMode);
  const ctxDeadline = Number(srcCtx.deadlineMs || 0);
  const budgetEnd = ctxDeadline > 0 ? ctxDeadline : Date.now() + 280000;
  const feedDeadline = Math.min(Date.now() + (preview ? 40000 : 165000), budgetEnd - 2500);
  const detailDeadline = Math.min(Date.now() + (preview ? 60000 : 265000), budgetEnd - 2000);
  let feedAttempts = 0;
  let feedFailures = 0;
  const failureKinds = new Map();
  const noteFailure = (scope, label, e) => {
    if (isAbortError(e, signal)) throw makeAbortError();
    const msg = String(e?.message || e);
    const kind = e?.name === "TimeoutError" || /timeout/i.test(msg) ? "timeout"
      : /ERR_|ECONN|net::|proxy/i.test(msg) ? "network" : "browser";
    failureKinds.set(kind, (failureKinds.get(kind) || 0) + 1);
    onLog(`${scope} error [${kind}] (${label}): ${msg.slice(0, 140)}`);
  };

  try {
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "en-US",
    });
    const page = await context.newPage();

    for (const feed of SUBREDDIT_FEEDS.slice(0, preview ? 3 : SUBREDDIT_FEEDS.length)) {
      if (signal?.aborted || Date.now() > feedDeadline) break;
      feedAttempts++;
      try {
        try {
          await page.goto(base + feed.path, { waitUntil: "domcontentloaded", timeout: preview ? 12000 : 30000 });
        } catch (e) {
          if (isAbortError(e, signal) || signal?.aborted) throw makeAbortError();
          onLog(`Reddit navigation warning (${feed.label}): ${String(e.message || e).slice(0, 100)}`);
        }
        const ok = await passGandalfIfNeeded(page, preview ? 9000 : 20000, signal);
        if (!ok) {
          feedFailures++;
          failureKinds.set("challenge_timeout", (failureKinds.get("challenge_timeout") || 0) + 1);
          onLog(`Reddit ${feed.label}: challenge timeout`);
          continue;
        }
        const items = await page.evaluate(() => {
          const out = [];
          for (const el of document.querySelectorAll(".post")) {
            const titleEl = [...el.querySelectorAll("h2.post_title a")].find((a) => /\/comments\/[a-z0-9]+\//i.test(a.getAttribute("href") || ""));
            if (!titleEl) continue;
            const body = el.querySelector(".post_body")?.innerText?.trim() || "";
            out.push({
              href: titleEl.getAttribute("href").replace(/^(https?:\/\/[^/]+)?(\/.*)$/, "$2"),
              title: (titleEl.innerText || titleEl.textContent || "").trim(),
              body,
              scoreText: el.querySelector(".post_score")?.innerText?.trim() || "0",
              commentsText: el.querySelector(".post_comments")?.getAttribute("title") || el.querySelector(".post_comments")?.innerText?.trim() || "",
              createdTitle: el.querySelector(".created")?.getAttribute("title") || "",
              author: el.querySelector(".post_author")?.innerText?.trim() || "",
              ghLinks: [...el.querySelectorAll('a[href*="github.com"]')].map((a) => a.href),
            });
          }
          return out;
        });
        throwIfAborted(signal);
        let count = 0;
        for (const it of items) {
          const idMatch = (it.href || "").match(/\/comments\/([a-z0-9]+)\//i);
          if (!idMatch) continue;
          const pid = `reddit:${idMatch[1]}`;
          if (!/skill/i.test(it.title + " " + it.body)) continue;
          let createdAt = null;
          if (it.createdTitle) {
            const d = new Date(it.createdTitle.replace(" UTC", " GMT"));
            if (!Number.isNaN(d.getTime())) createdAt = d.toISOString();
          }
          if (!postsMap.has(pid)) {
            postsMap.set(pid, {
              id: pid,
              platform: "reddit",
              title: it.title.slice(0, 300),
              url: "https://www.reddit.com" + it.href,
              author: it.author.replace(/^u\//, ""),
              content: [it.body, it.ghLinks.filter((h) => !h.includes("archive.is")).join(" ")].filter(Boolean).join("\n").slice(0, 12000),
              score: parseScore(it.scoreText),
              likes: parseScore(it.scoreText),
              comments: it.commentsText ? parseScore(it.commentsText) : null,
              created_at: createdAt,
            });
            count++;
          }
          const hasSkillSignal = /skill|SKILL\.md/i.test(it.title) || /skill/i.test(it.body);
          if (hasSkillSignal || it.ghLinks.length || it.body.includes("github.com")) {
            if (!detailQueue.some((d) => d.id === pid)) detailQueue.push({ id: pid, href: it.href });
          }
        }
        onLog(`Reddit ${feed.label}: ${items.length} posts (+${count} new, queue ${detailQueue.length})`);
      } catch (e) {
        feedFailures++;
        noteFailure("Reddit feed", feed.label, e);
      }
      if (Date.now() < feedDeadline) await sleep(500, signal);
    }

    const queue = detailQueue
      .sort((a, b) => (postsMap.get(b.id)?.score || 0) - (postsMap.get(a.id)?.score || 0))
      .slice(0, preview ? 8 : 36);
    let cursor = 0;
    const workers = Array.from({ length: 3 }, async () => {
      if (signal?.aborted) return;
      const tab = await context.newPage();
      try {
        while (cursor < queue.length) {
          if (signal?.aborted || Date.now() > detailDeadline) break;
          const c = queue[cursor++];
          try {
            try {
              await tab.goto(base + c.href, { waitUntil: "domcontentloaded", timeout: preview ? 9000 : 25000 });
            } catch (e) {
              if (isAbortError(e, signal) || signal?.aborted) throw makeAbortError();
            }
            const ok = await passGandalfIfNeeded(tab, preview ? 6000 : 10000, signal);
            if (!ok) continue;
            const detail = await tab.evaluate(() => {
              const postBody = document.querySelector(".post_body")?.innerText?.trim() || "";
              const scoreEl = document.querySelector(".post_score");
              const scoreText = scoreEl?.getAttribute("title") || [...(scoreEl?.childNodes || [])].find((n) => n.nodeType === 3)?.textContent?.trim() || "";
              const commentText = document.querySelector("#comment_count")?.textContent || "";
              const seen = new Set();
              const comments = [];
              const replyList = [];
              for (const el of document.querySelectorAll(".comment .comment_body, .comment > .md, .comment_body")) {
                const t = (el.innerText || el.textContent || "").trim();
                if (!t || seen.has(t)) continue;
                seen.add(t);
                const cWrap = el.closest(".comment") || el.parentElement;
                const author = cWrap?.querySelector(".author")?.textContent?.trim() || "";
                replyList.push({ author, content: t, likes: 0, url: "" });
                if (replyList.length >= 30) break;
                if (!t.includes("github") && !/skill/i.test(t)) continue;
                comments.push(t);
              }
              const links = [...document.querySelectorAll("a[href]")]
                .map((a) => a.getAttribute("href") || "")
                .filter((h) => h.includes("github.com/") && !h.includes("archive.is"));
              const bodyLinks = [...postBody.matchAll(/https?:\/\/(?:www\.)?github\.com\/[^\s)]+/gi)].map((m) => m[0]);
              return { postBody, scoreText, commentText, bodyLinks, replies: replyList.slice(0, 30), links: [...new Set(links)] };
            });
            const p = postsMap.get(c.id);
            if (p) {
              p.content = detail.postBody;
              p.replies = detail.replies;
              if (detail.scoreText) { p.likes = parseScore(detail.scoreText); p.score = p.likes; }
              if (detail.commentText) p.comments = parseScore(detail.commentText);
            }
            await sleep(400, signal);
          } catch (e) {
            noteFailure("Reddit detail", c.href, e);
          }
        }
      } finally {
        await tab.close().catch(() => {});
      }
    });
    await Promise.all(workers);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await browser.close().catch(() => {});
  }

  if (signal?.aborted) return [];
  if (feedAttempts > 0 && feedFailures === feedAttempts) {
    throw new Error(`Reddit feeds all failed (${[...failureKinds.entries()].map(([k, n]) => `${k}:${n}`).join(", ")})`);
  }
  const posts = [...postsMap.values()];
  onLog(`Reddit finished: ${posts.length} posts collected`);
  return posts;
}
