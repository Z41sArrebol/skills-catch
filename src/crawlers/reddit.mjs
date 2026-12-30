import { chromium } from "playwright-core";
import { config, findChromeExecutable, sleep } from "../env.mjs";

const SUBREDDIT_FEEDS = [
  { path: "/r/claudeskills/top?t=all", label: "r/claudeskills top all" },
  { path: "/r/claudeskills/top?t=month", label: "r/claudeskills top month" },
  { path: "/r/ClaudeAI/search?q=skill+github&restrict_sr=on&sort=new&t=month", label: "r/ClaudeAI skill github" },
  { path: "/r/ClaudeAI/search?q=claude+skill&restrict_sr=on&sort=top&t=month", label: "r/ClaudeAI skill top" },
  { path: "/r/ClaudeCode/search?q=skill+github&restrict_sr=on&sort=new&t=month", label: "r/ClaudeCode skill github" },
  { path: "/r/ClaudeAI/search?q=SKILL.md&restrict_sr=on&sort=new&t=year", label: "r/ClaudeAI SKILL.md" },
  { path: "/r/ClaudeCode/search?q=SKILL.md&restrict_sr=on&sort=top&t=year", label: "r/ClaudeCode SKILL.md top" },
  { path: "/r/ClaudeCode/search?q=best+skills&restrict_sr=on&sort=top&t=year", label: "r/ClaudeCode best skills" },
  { path: "/search?q=SKILL.md+github&type=posts&sort=new", label: "Reddit global SKILL.md github new" },
  { path: "/search?q=claude+skills+github&type=posts&sort=relevance&t=year", label: "Reddit global claude skills github" },
  { path: "/search?q=SKILL.md&type=posts&sort=top&t=year", label: "Reddit global SKILL.md top year" },
  { path: "/search?q=best+claude+skills&type=posts&sort=relevance&t=year", label: "Reddit global best claude skills" },
  { path: "/search?q=agent+skills+SKILL.md&type=posts&sort=new", label: "Reddit global agent skills SKILL.md" },
  { path: "/search?q=codex+skills+github&type=posts&sort=relevance&t=year", label: "Reddit global codex skills github" },
];

async function passGandalfIfNeeded(page, maxMs = 20000) {
  const t0 = Date.now();
  let confirmClicked = false;
  while (Date.now() - t0 < maxMs) {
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
      if (st.posts > 0 || (!st.isGandalf && st.bodyLen > 300 && Date.now() - t0 > 2500)) return true;
      if (st.isGandalf && st.hasForm && st.confirmVisible && !confirmClicked) {
        confirmClicked = true;
        await page.click('form[action="/.gandalf/confirm"] button[type="submit"]').catch(() => {});
        await page.waitForTimeout(1500);
      }
    } catch {}
    await page.waitForTimeout(800);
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

export async function crawlReddit(signal, onLog = () => {}) {
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error("Chrome/Chromium not found; set CHROME_PATH");

  const base = config.redlibBaseUrl;
  const proxy = config.proxyUrl || undefined;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    proxy: proxy ? { server: proxy } : undefined,
    args: ["--disable-blink-features=AutomationControlled"],
  });

  const onAbort = () => { browser.close().catch(() => {}); };
  if (signal?.aborted) { await browser.close().catch(() => {}); return []; }
  signal?.addEventListener("abort", onAbort, { once: true });
  const postsMap = new Map();
  const detailQueue = [];
  const feedDeadline = Date.now() + 165000;
  const detailDeadline = Date.now() + 265000;

  try {
    const context = await browser.newContext({
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      locale: "en-US",
    });
    const page = await context.newPage();

    for (const feed of SUBREDDIT_FEEDS) {
      if (signal?.aborted || Date.now() > feedDeadline) break;
      try {
        await page.goto(base + feed.path, { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
        const ok = await passGandalfIfNeeded(page, 20000);
        if (!ok) {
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
              createdTitle: el.querySelector(".created")?.getAttribute("title") || "",
              author: el.querySelector(".post_author")?.innerText?.trim() || "",
              ghLinks: [...el.querySelectorAll('a[href*="github.com"]')].map((a) => a.href),
            });
          }
          return out;
        });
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
        onLog(`Reddit feed error (${feed.label}): ${e.message}`);
      }
      await sleep(500, signal);
    }

    const queue = detailQueue.slice(0, 60);
    let cursor = 0;
    const workers = Array.from({ length: 3 }, async () => {
      const tab = await context.newPage();
      try {
        while (cursor < queue.length) {
          if (signal?.aborted || Date.now() > detailDeadline) break;
          const c = queue[cursor++];
          try {
            await tab.goto(base + c.href, { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
            const ok = await passGandalfIfNeeded(tab, 10000);
            if (!ok) continue;
            const detail = await tab.evaluate(() => {
              const postBody = document.querySelector(".post_body")?.innerText?.trim() || "";
              const seen = new Set();
              const comments = [];
              for (const el of document.querySelectorAll(".comment .comment_body, .comment > .md, .comment_body")) {
                const t = (el.innerText || el.textContent || "").trim();
                if (!t || seen.has(t)) continue;
                seen.add(t);
                if (!t.includes("github") && !/skill/i.test(t)) continue;
                comments.push(t);
                if (comments.length >= 20) break;
              }
              const links = [...document.querySelectorAll("a[href]")]
                .map((a) => a.getAttribute("href") || "")
                .filter((h) => h.includes("github.com/") && !h.includes("archive.is"));
              return { postBody, comments: comments.join("\n").slice(0, 10000), links: [...new Set(links)] };
            });
            const p = postsMap.get(c.id);
            if (p) {
              p.content = [detail.postBody, detail.links.join(" "), detail.comments].filter(Boolean).join("\n\n").slice(0, 24000);
            }
            await sleep(400, signal);
          } catch (e) {
            onLog(`Reddit detail error ${c.href}: ${e.message}`);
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
  const posts = [...postsMap.values()];
  onLog(`Reddit finished: ${posts.length} posts collected`);
  return posts;
}
