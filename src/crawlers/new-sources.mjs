import crypto from "node:crypto";
import { crawlGenericSource, htmlToReadableText, fetchText } from "./generic.mjs";
import { throwIfAborted, isAbortError } from "./common.mjs";
import { extractGithubUrls } from "../github.mjs";

export function hasSkillRelevance(title, opText, fullText = "") {
  const t = String(title || "");
  const stripPromo = (s) => String(s || "")
    .replace(/本帖使用社区开源推广[\s\S]{0,450}?以上[^\n]{0,40}(?:是|符合)?/g, " ")
    .replace(/开源推广声明[\s\S]{0,500}?以上承诺[^\n]{0,60}/g, " ")
    .replace(/开源自荐声明[\s\S]{0,500}?以上承诺[^\n]{0,60}/g, " ");
  const body = stripPromo(fullText || opText);
  const head = `${t}\n${stripPromo(opText)}\n${body.slice(0, 1400)}`;
  if (/极客时间|新课首发|已完结.*课|二次搬运/.test(t)) return false;
  const strong = /SKILL\.md|skills\s+add|claude\s+skills?|codex\s+skills?|agent\s+skills?/i.test(head);
  const reverseOnly = /(?:js[- ]?reverse|reverse\s+skill|逆向|脱壳|破解|抓包|提权|jailbreak)/i.test(t)
    && !/(?:claude|codex|agent|SKILL\.md|skills\s+add)/i.test(t);
  if (reverseOnly && !strong && !/(?:claude|codex)\s+skills?/i.test(head)) {
    const aiSkill = /(?:claude\s+code|codex|agent|claude)\s*的?\s*(?:skill|技能)/i.test(head);
    if (!aiSkill) return false;
  }
  if (strong) return true;
  const hasSkillWord = /\bskills?\b|技能/i.test(head);
  if (!hasSkillWord) return false;
  const hasRepo = /(?:github\.com|42git|codeberg|gitlab\.com)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(body) || /\b[a-z0-9_.-]+\/skills?\b/i.test(t);
  const shareSignal = /开源|分享|推荐|自荐|配布|skill|技能/i.test(t);
  return shareSignal || hasRepo;
}

function firstChunk(post) {
  const cleaned = String(post.content || "").replace(/本帖使用社区开源推广[\s\S]{0,450}?以上[^\n]{0,40}(?:是|符合)?/g, "").trim();
  return cleaned.split("\n\n")[0] || cleaned.slice(0, 400);
}

export async function crawlLinuxDo(signal, onLog = () => {}, srcCtx = {}) {
  const rec = {
    key: "linuxdo",
    label: "Linux.do",
    platform: "linuxdo",
    kind: "discourse_rss",
    proxy: true,
    config: {
      urls: [
        "https://linux.do/tag/skill.rss",
        "https://linux.do/tag/skills.rss",
        "https://linux.do/tag/claude-code.rss",
      ],
      maxItems: 30,
      detailBudget: 34,
    },
  };
  const backfillDetails = [];
  if (!srcCtx.previewMode && srcCtx.cursor?.initializedAt) {
    try {
      const { db } = await import("../db/connection.mjs");
      const rows = db.prepare("SELECT id, title, url, author, content, created_at FROM posts WHERE platform = 'linuxdo' AND likes IS NULL ORDER BY created_at DESC LIMIT 28").all();
      backfillDetails.push(...rows);
    } catch {}
  }
  const res = await crawlGenericSource(rec, { signal, onLog, state: srcCtx.cursor || {}, backfillDetails, deadlineMs: srcCtx.deadlineMs || 0 });
  const posts = res.posts.filter((p) => hasSkillRelevance(p.title, firstChunk(p), p.content));
  onLog(`Linux.do filtered to ${posts.length} skill-related topics (from ${res.parsedTotal} parsed, backfill queued ${backfillDetails.length})`);
  return { posts, cursor: res.cursor, parsedTotal: res.parsedTotal };
}

const COMMUNITY_PRESETS = {
  cursor_forum: {
    label: "Cursor 社区",
    platform: "cursor_forum",
    urls: ["https://forum.cursor.com"],
    queries: ["agent skills in:title", "skill sharing", "SKILL.md", "claude skills in:title"],
  },
  openai_forum: {
    label: "OpenAI 社区",
    platform: "openai_forum",
    urls: ["https://community.openai.com"],
    queries: ["codex skills in:title", "agent skills in:title", "\"codex skill\"", "SKILL.md"],
  },
};

export function isCommunitySkillShare({ title = "", content = "" } = {}) {
  const t = String(title || "");
  const body = String(content || "");
  const bugOrFeature = /(?:Where does the bug appear|Describe the Bug|Feature request for product|Describe the request)/i.test(body.slice(0, 450));
  if (bugOrFeature) return false;
  if (/(?:never sync|never fire|badge shows|stuck|regression vs|not loading skills|is created when creating)/i.test(t)) return false;
  const hasInstall = /(?:npx|pnpm\s+dlx|bunx)\s+(?:@?[a-z0-9@/_-]*\/)?skills\s+add/i.test(body);
  const links = extractGithubUrls(body);
  const nonMetaRepo = links.some((l) => !/^(?:openai|microsoft|google|cursor|anthropics\/claude-code)(?:\/|$)/i.test(l.repo) || /skills?\//i.test(l.subPath || "") || /skills?$/i.test(l.repo));
  const titleNamesSkill = /\b(?:skill|skills|SKILL\.md)\b/i.test(t) && /[:：—-]|\b(?:for|built|share|built a|skill)\b/i.test(t);
  if (hasInstall || nonMetaRepo) return true;
  if (/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(body)) return true;
  const selfBuilt = /\b(?:i (?:built|made|created|wrote)|my (?:own )?(?:codex |claude |agent )?skill|open[- ]source skill|sharing .*skill|i'?m sharing)\b/i.test(body.slice(0, 900));
  return titleNamesSkill && selfBuilt;
}

export async function crawlDiscourseCommunity(platformKey, signal, onLog = () => {}, srcCtx = {}) {
  const preset = COMMUNITY_PRESETS[platformKey];
  const rec = {
    key: platformKey,
    label: preset.label,
    platform: preset.platform,
    kind: "discourse_json",
    proxy: true,
    config: {
      urls: preset.urls,
      queries: preset.queries,
      maxItems: 25,
      detailBudget: 30,
    },
  };
  const backfillDetails = [];
  if (!srcCtx.previewMode && srcCtx.cursor?.initializedAt) {
    try {
      const { db } = await import("../db/connection.mjs");
      const rows = db.prepare("SELECT id, title, url, author, content, created_at FROM posts WHERE platform = ? AND (likes IS NULL OR length(content) < 600) ORDER BY fetched_at DESC LIMIT 10").all(platformKey);
      backfillDetails.push(...rows);
    } catch {}
  }
  const res = await crawlGenericSource(rec, { signal, onLog, state: srcCtx.cursor || {}, backfillDetails, deadlineMs: srcCtx.deadlineMs || 0 });
  const posts = res.posts.filter((p) => isCommunitySkillShare(p));
  onLog(`${preset.label} kept ${posts.length} skill discussions (from ${res.parsedTotal} parsed)`);
  return { posts, cursor: res.cursor, parsedTotal: res.parsedTotal };
}

function extractArticleLinksAndMeta(html, baseOrigin) {
  const hrefs = [];
  for (const m of String(html || "").matchAll(/href=["']([^"']+)["']/gi)) {
    const raw = m[1].replace(/&amp;/g, "&").trim();
    if (/^https?:\/\/(?:www\.)?github\.com\//i.test(raw)) hrefs.push(raw);
    else if (raw.startsWith("/") && baseOrigin) hrefs.push(baseOrigin + raw);
  }
  const ghText = hrefs.filter((h) => /github\.com/i.test(h)).join(" ");
  const ghLinks = extractGithubUrls(ghText).map((l) => {
    if (!l.subPath) return `https://github.com/${l.repo}`;
    const sub = l.subPath.replace(/\/SKILL\.md$/i, "");
    return `https://github.com/${l.repo}/tree/main/${sub}`;
  });
  return [...new Set(ghLinks)];
}

function extractPublishedDate(html, fallbackIso = "") {
  const iso = html.match(/"datePublished"\s*:\s*"([^"]+)"/)?.[1]
    || html.match(/<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || fallbackIso;
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function extractCleanTitle(html, fallback = "") {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]?.replace(/<[^>]+>/g, " ").trim();
  const raw = h1 || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || fallback;
  return String(raw || "").replace(/\s*[\\|]\s*Anthropic.*$/i, "").trim().slice(0, 300);
}

const OFFICIAL_URLS = [
  "https://platform.claude.com/docs/en/agents-and-tools/agent-skills/overview.md",
  "https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices.md",
  "https://code.claude.com/docs/en/skills.md",
];

function extractArticleBodyText(html) {
  const s = String(html || "");
  const art = s.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] || s.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] || s;
  const cleaned = art
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<ul[^>]*sidebar[\s\S]*?<\/ul>/gi, " ")
    .split(/Keep exploring|Related articles|You may also like|Explore more product news/i)[0];
  return htmlToReadableText(cleaned);
}

function sliceMarkdownWithRepoRefs(md, maxLen = 19000) {
  const clean = String(md || "").replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  if (clean.length <= maxLen) return clean;
  const headLen = 12000;
  const head = clean.slice(0, headLen);
  const extraBlocks = [];
  let extraLen = 0;
  const blocks = clean.slice(headLen).split(/\n{2,}/);
  for (const b of blocks) {
    if (!/github\.com\/|anthropics\/skills|anthropics\/claude-plugins/i.test(b)) continue;
    const chunk = b.slice(0, 2200);
    if (extraLen + chunk.length > maxLen - headLen - 40) break;
    extraBlocks.push(chunk);
    extraLen += chunk.length;
  }
  return extraBlocks.length ? `${head}\n\n[...]\n\n${extraBlocks.join("\n\n")}` : clean.slice(0, maxLen);
}

export async function crawlAnthropicOfficial(signal, onLog = () => {}, srcCtx = {}) {
  const state = { ...(srcCtx.cursor || {}) };
  const deadlineMs = srcCtx.deadlineMs || 0;
  const preview = Boolean(srcCtx.preview);
  const nearDeadline = (bufferMs = 1800) => Boolean(deadlineMs && Date.now() > deadlineMs - bufferMs);
  const seenUrls = new Set(Array.isArray(state.seenUrls) ? state.seenUrls : []);
  const failedUrls = new Map(Array.isArray(state.failedUrls) ? state.failedUrls : []);
  const posts = [];
  const pushArticle = ({ idSeed, title, url, content, createdAt = null }) => {
    const id = `anthropic:${crypto.createHash("sha1").update(idSeed).digest("hex").slice(0, 20)}`;
    posts.push({
      id, platform: "anthropic", sourceKey: "anthropic", title: title || url, url,
      author: "Anthropic", content: content.slice(0, 20000), score: 0, likes: null, comments: null, created_at: createdAt,
    });
  };

  await Promise.all(OFFICIAL_URLS.filter((u) => !seenUrls.has(u)).map(async (u) => {
    try {
      const md = await fetchText(u, { proxy: true, timeoutMs: preview ? 12000 : 22000, signal, deadlineMs, headers: { accept: "text/markdown,text/plain;q=0.9" } });
      if (md.length < 300 || /<html\b/i.test(md.slice(0, 400))) {
        failedUrls.set(u, Date.now());
        onLog(`Anthropic doc non-markdown response skipped: ${u}`);
        return;
      }
      seenUrls.add(u);
      failedUrls.delete(u);
      const title = u.includes("best-practices") ? "Agent Skills 最佳实践（Anthropic 官方文档）"
        : u.includes("code.claude.com") ? "Claude Code Skills 官方文档"
          : "Agent Skills 官方概览（Anthropic）";
      const text = sliceMarkdownWithRepoRefs(md, 19000);
      pushArticle({ idSeed: u, title, url: u.replace(/\.md$/, ""), content: `${title}\n\n${text}`, createdAt: null });
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
      failedUrls.set(u, Date.now());
      onLog(`Anthropic doc skipped ${u}: ${String(e.message).slice(0, 80)}`);
    }
  }));

  let claudeXml = "";
  try {
    if (!nearDeadline(4000)) claudeXml = await fetchText("https://claude.com/sitemap.xml", { proxy: true, timeoutMs: preview ? 9000 : 18000, signal, deadlineMs });
  } catch (e) {
    if (isAbortError(e, signal)) throw e;
    onLog(`Claude sitemap skipped: ${String(e.message).slice(0, 80)}`);
  }
  throwIfAborted(signal);
  const claudeCandidates = [];
  for (const m of claudeXml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const loc = m[1].match(/<loc>([\s\S]*?)<\/loc>/)?.[1]?.trim() || "";
    const lm = m[1].match(/<lastmod>([\s\S]*?)<\/lastmod>/)?.[1]?.trim() || "";
    if (!/^https:\/\/claude\.com\/(?:changelog|resources\/articles)\/[^/]+$/.test(loc)) continue;
    if (!/skill/i.test(loc)) continue;
    const prio = loc.includes("/resources/articles/") ? 100 : 50;
    claudeCandidates.push({ loc, lastmod: Date.parse(lm) || 0, prio });
  }
  claudeCandidates.sort((a, b) => (b.prio - a.prio) || (b.lastmod - a.lastmod));
  const dueRetry = [...failedUrls.entries()].filter(([u, ts]) => Date.now() - ts > 6 * 3600_000 && !/\.md$/.test(u)).map(([u]) => ({ loc: u, lastmod: 0, prio: 30 }));
  const fresh = [...claudeCandidates.filter((c) => !seenUrls.has(c.loc)), ...dueRetry];
  const toRead = fresh.slice(0, preview ? 6 : 22);
  let skippedNoSignal = 0;
  let cursorIdx = 0;
  const worker = async () => {
    while (cursorIdx < toRead.length) {
      if (signal?.aborted) throwIfAborted(signal);
      if (nearDeadline(2600)) break;
      const item = toRead[cursorIdx++];
    try {
      const html = await fetchText(item.loc, { proxy: true, timeoutMs: preview ? 8000 : 16000, signal, deadlineMs });
      const text = extractArticleBodyText(html);
      const ghLinks = extractArticleLinksAndMeta(html, "https://claude.com");
      if (!/SKILL\.md|Agent Skills|Claude Skills|agent skills|\bskills\b/i.test(text) && !ghLinks.length) { skippedNoSignal++; seenUrls.add(item.loc); return; }
      seenUrls.add(item.loc);
      failedUrls.delete(item.loc);
      const title = extractCleanTitle(html, item.loc.split("/").pop());
      const dateIso = extractPublishedDate(html, item.lastmod ? new Date(item.lastmod).toISOString() : "");
      const body = [title, text.slice(0, 12000), ghLinks.length ? `GitHub:\n${ghLinks.join("\n")}` : ""].filter(Boolean).join("\n\n");
      pushArticle({ idSeed: item.loc, title, url: item.loc, content: body, createdAt: dateIso });
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
      if (e?.deadlineExceeded) break;
      failedUrls.set(item.loc, Date.now());
      onLog(`Claude page skipped ${item.loc}: ${String(e.message).slice(0, 80)}`);
    }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  // Legacy anthropic.com sitemap (canonical skills overview) for completeness without URL-prefix ID collisions.
  let anthXml = "";
  try {
    anthXml = nearDeadline(3500) ? "" : await fetchText("https://www.anthropic.com/sitemap.xml", { proxy: true, timeoutMs: preview ? 8000 : 15000, signal, deadlineMs });
  } catch (e) {
    if (isAbortError(e, signal)) throw e;
  }
  const anthLocs = [...anthXml.matchAll(/<loc>(https:\/\/www\.anthropic\.com\/(?:research|news)\/[^<]+)<\/loc>/gi)]
    .map((m) => m[1])
    .filter((u) => /skill/i.test(u) && !seenUrls.has(u));
  for (const loc of anthLocs.slice(0, preview ? 1 : 6)) {
    throwIfAborted(signal);
    if (nearDeadline(2200)) break;
    try {
      const html = await fetchText(loc, { proxy: true, timeoutMs: preview ? 7000 : 14000, signal, deadlineMs });
      seenUrls.add(loc);
      const text = extractArticleBodyText(html);
      if (!/SKILL\.md|Agent Skills|agent skills/i.test(text)) continue;
      const ghLinks = extractArticleLinksAndMeta(html, "https://www.anthropic.com");
      const title = extractCleanTitle(html, loc.split("/").pop());
      const dateIso = extractPublishedDate(html);
      pushArticle({ idSeed: loc, title, url: loc, content: [title, text.slice(0, 12000), ghLinks.join(" ")].filter(Boolean).join("\n\n"), createdAt: dateIso });
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
      onLog(`Anthropic page skipped ${loc}: ${String(e.message).slice(0, 80)}`);
    }
  }

  onLog(`Anthropic/Claude official: ${posts.length} skill items (new claude candidates ${toRead.length}, skipped non-skill ${skippedNoSignal}, seen ${seenUrls.size})`);
  return {
    posts,
    cursor: { seenUrls: [...seenUrls].slice(-1500), failedUrls: [...failedUrls.entries()].slice(-80) },
    parsedTotal: claudeCandidates.length + OFFICIAL_URLS.length,
  };
}
