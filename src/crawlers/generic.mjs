import crypto from "node:crypto";
import { httpRequest } from "../env.mjs";
import { throwIfAborted, isAbortError, SourceRequestTracker } from "./common.mjs";

export function discoursePostLikes(op, data) {
  const summary = Array.isArray(op?.actions_summary) ? op.actions_summary.find((a) => Number(a.id) === 2) : null;
  if (summary && summary.count != null) return Number(summary.count);
  if (op?.like_count != null) return Number(op.like_count);
  if (Array.isArray(op?.reactions) && op.reactions.length) {
    return op.reactions.reduce((sum, r) => sum + Number(r.count || 0), 0);
  }
  return Number(data?.like_count || 0);
}

export function decodeXmlEntities(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

export function htmlToReadableText(html) {
  return decodeXmlEntities(String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|pre|blockquote|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function discourseReplyItems(stream, { max = 25, baseUrl = "" } = {}) {
  const out = [];
  const origin = (() => { try { return new URL(baseUrl).origin; } catch { return ""; } })();
  for (const p of (stream || []).slice(1, max)) {
    const text = htmlToReadableText(String(p?.cooked || "").replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => `${inner} (${href})`));
    if (text.length < 10) continue;
    out.push({
      id: String(p.id || ""),
      author: String(p.username || p.name || ""),
      content: text,
      likes: Number(p.like_count ?? p.reactions?.reduce?.((s, r) => s + (r?.count || 0), 0) ?? 0) || 0,
      created_at: p.created_at || null,
      url: origin && p.topic_id ? `${origin}/t/${p.topic_id}${p.post_number ? "/" + p.post_number : ""}` : "",
    });
  }
  return out;
}

function tagValue(block, names) {
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i");
    const m = block.match(re);
    if (m) {
      const v = decodeXmlEntities(m[1]).trim();
      if (v) return v;
    }
  }
  return "";
}

function atomLink(block) {
  const links = [...String(block).matchAll(/<link\b([^>]*)>(?:<\/link>)?/gi)];
  for (const m of links) {
    const attrs = m[1] || "";
    const rel = attrs.match(/\brel=["']([^"']+)["']/i)?.[1] || "alternate";
    const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (href && rel === "alternate") return decodeXmlEntities(href);
  }
  const firstHref = links[0]?.[1]?.match(/\bhref=["']([^"']+)["']/i)?.[1];
  return firstHref ? decodeXmlEntities(firstHref) : "";
}

export function parseRssItems(xml) {
  const out = [];
  const seen = new Set();
  for (const m of String(xml || "").matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const url = tagValue(b, ["link"]);
    const title = tagValue(b, ["title"]);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const html = tagValue(b, ["content:encoded", "description"]);
    const pubRaw = tagValue(b, ["pubDate", "published", "updated", "dc:date"]);
    const ts = Date.parse(pubRaw);
    const cats = [...b.matchAll(/<category(?:\s[^>]*)?>([\s\S]*?)<\/category>/gi)].map((c) => decodeXmlEntities(c[1]).trim()).filter(Boolean);
    out.push({
      id: tagValue(b, ["guid"]) || url,
      url,
      title,
      author: tagValue(b, ["dc:creator", "author"]),
      html,
      categories: cats,
      createdAt: Number.isFinite(ts) && Math.abs(ts - Date.now()) < 20 * 365 * 86400_000 ? new Date(ts).toISOString() : null,
    });
  }
  if (out.length) return out;
  for (const m of String(xml || "").matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const b = m[1];
    const url = atomLink(b) || tagValue(b, ["id"]);
    const title = tagValue(b, ["title"]);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const html = tagValue(b, ["content", "summary"]);
    const ts = Date.parse(tagValue(b, ["published", "updated"]));
    out.push({
      id: tagValue(b, ["id"]) || url,
      url,
      title,
      author: tagValue(b, ["author", "name"]),
      html,
      categories: [],
      createdAt: Number.isFinite(ts) && Math.abs(ts - Date.now()) < 20 * 365 * 86400_000 ? new Date(ts).toISOString() : null,
    });
  }
  return out;
}

export function normalizePostUrl(rawUrl, baseUrl) {
  try {
    const u = new URL(String(rawUrl || ""), baseUrl || undefined);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    const topicIdOnly = u.pathname.match(/^\/t\/(?:topic\/)?(\d+)(?:\/\d+)?\/?$/);
    if (topicIdOnly && u.hostname === "linux.do") u.pathname = `/t/topic/${topicIdOnly[1]}`;
    return u.toString();
  } catch {
    return null;
  }
}

function topicSlugId(url) {
  const m = String(url || "").match(/\/t\/(?:[^/]+\/)?(\d+)(?:\/\d+)?(?:[?#].*)?$/);
  return m ? m[1] : null;
}

function topicJsonUrl(topicUrl, fallbackUrl) {
  const id = topicSlugId(topicUrl) || topicSlugId(fallbackUrl);
  if (!id) return null;
  try {
    const u = new URL(topicUrl || fallbackUrl);
    const seg = u.hostname === "linux.do" ? "topic" : (u.pathname.split("/")[2] || "topic");
    return `${u.origin}/t/${seg}/${id}.json`;
  } catch {
    return null;
  }
}

function extractGithubUrlsFromHtml(html) {
  const links = new Set();
  for (const m of String(html || "").matchAll(/href=["'](https?:\/\/(?:www\.)?github\.com\/[^"'#\s]+)["']/gi)) {
    links.add(m[1].replace(/&amp;.*/g, "").replace(/[.,;!?]+$/, ""));
  }
  for (const m of String(html || "").matchAll(/https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/(?:tree|blob)\/[^\s"'<>)\]]+)?/gi)) {
    links.add(m[0].replace(/&amp;.*/g, "").replace(/[.,;!?]+$/, ""));
  }
  return [...links].slice(0, 24);
}

export function isLowSignalNoise(title, text) {
  const hay = `${title || ""}\n${text || ""}`;
  if (/SKILL\.md|skills\s+add|npx\s+skills/i.test(hay)) return false;
  if (/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(hay)) return false;
  return /富可敌国|抽奖|免费领|白嫖|代充|合租|拼车|中转站|福利羊毛|API\s*低价|低价.*额度/i.test(hay);
}

function passesKeywordRules(text, config) {
  const hay = text.toLowerCase();
  const include = config.includeKeywords || [];
  if (include.length && !include.some((k) => hay.includes(k))) return false;
  const exclude = config.excludeKeywords || [];
  if (exclude.some((k) => hay.includes(k))) return false;
  return true;
}

function applyCommonAdmission(c, config, now, firstImport) {
  if (!c.url || !c.title) return false;
  if (config.urlPrefix && !c.url.startsWith(config.urlPrefix)) return false;
  const hay = `${c.title}\n${c.text}`;
  if (!passesKeywordRules(hay, config)) return false;
  if (isLowSignalNoise(c.title, c.text)) return false;
  const pubMs = c.createdAt ? Date.parse(c.createdAt) : NaN;
  if (config.publishedAfter) {
    const after = Date.parse(config.publishedAfter);
    if (!Number.isFinite(pubMs) || pubMs <= after) return false;
  }
  if (Number.isFinite(pubMs) && pubMs > now + 2 * 3600_000) c.createdAt = null;
  if (firstImport && !config.skipAgeCutoff && Number.isFinite(pubMs) && pubMs < now - 60 * 86400_000) return false;
  return true;
}

export async function fetchText(url, { proxy = false, timeoutMs = 15000, signal, headers = {}, deadlineMs = 0 } = {}) {
  const attempt = async (useProxy) => {
    const res = await httpRequest(url, { proxy: useProxy, timeoutMs, signal, headers, deadlineMs });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      err.status = res.status;
      throw err;
    }
    return text;
  };
  try {
    return await attempt(proxy);
  } catch (e) {
    if (e?.deadlineExceeded || isAbortError(e, signal) || signal?.aborted || proxy) throw e;
    return await attempt(true);
  }
}

const isDeadlineHit = (e, deadlineMs) => Boolean(e?.deadlineExceeded || (deadlineMs > 0 && Date.now() >= deadlineMs));

function extractArticleFromHtml(html, fallbackBody) {
  const s = String(html || "");
  const m = s.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) || s.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const chunk = m ? m[1] : s.slice(0, 400000);
  const body = htmlToReadableText(chunk);
  const hrefs = [...s.matchAll(/href=["'](https?:\/\/(?:www\.)?github\.com\/[^"'#\s]+)["']/gi)].map((x) => x[1]);
  return { body: body || fallbackBody, links: [...new Set(hrefs)].slice(0, 30) };
}

function rotateBudget(list, lastAfterKey, budget) {
  if (!budget || !list.length) return { items: [], lastAfter: lastAfterKey };
  const ordered = [...list];
  if (lastAfterKey) {
    const idx = ordered.findIndex((x) => x.key === lastAfterKey);
    if (idx >= 0) ordered.push(...ordered.splice(0, idx + 1));
  }
  const items = ordered.slice(0, budget);
  return { items, lastAfter: items[items.length - 1]?.key || lastAfterKey };
}

export async function crawlGenericSource(rec, ctx = {}) {
  const { signal, onLog = () => {}, state = {}, deadlineMs = 0 } = ctx;
  const config = rec.config || {};
  const proxy = rec.proxy === true;
  const tracker = new SourceRequestTracker(rec.label || rec.key);
  const now = Date.now();
  const prevSeen = new Set(Array.isArray(state.seenIds) ? state.seenIds : []);
  const currentSeen = new Set();
  const cursorOut = {
    initializedAt: state.initializedAt || new Date(now).toISOString(),
    seenIds: [],
    detailAfter: state.detailAfter || "",
  };
  const unreadDetails = new Set(Array.isArray(state.unreadDetails) ? state.unreadDetails : []);
  const firstImport = !state.initializedAt;
  const cutoffMs = state.initializedAt ? Date.parse(state.initializedAt) - 48 * 3600_000 : 0;
  const detailQueue = [];
  const itemsById = new Map();
  const needsDetailIds = new Set(Array.isArray(ctx.needsDetailIds) ? ctx.needsDetailIds : []);
  let parsedTotal = 0;
  const innerConfig = { ...config, skipAgeCutoff: rec.kind === "discourse_rss" || config.skipAgeCutoff === true };

  const recordCandidate = (c, platformKey) => {
    parsedTotal++;
    const url = normalizePostUrl(c.url, c.baseUrl);
    if (!url) return;
    const norm = { ...c, url };
    if (!applyCommonAdmission(norm, innerConfig, now, firstImport)) return;
    const key = `${rec.key}:${c.stableId || url}`;
    currentSeen.add(key);
    const pubMs = norm.createdAt ? Date.parse(norm.createdAt) : NaN;
    const isKnown = prevSeen.has(key);
    const hash = crypto.createHash("sha1").update(String(c.stableId || (norm.title + "\n" + norm.text))).digest("hex").slice(0, 16);
    const id = `${rec.key}:${hash}`;
    const isNewItem = !itemsById.has(id);
    if (!isNewItem) {
      const existing = itemsById.get(id);
      if (norm.text.length > existing.content.length) {
        existing.content = norm.text.slice(0, 12000);
        existing.likes = norm.likes ?? existing.likes;
        existing.comments = norm.comments ?? existing.comments;
      }
    } else {
      itemsById.set(id, {
        id,
        platform: platformKey,
        sourceKey: rec.key,
        title: String(norm.title).slice(0, 300),
        url,
        author: String(norm.author || "").slice(0, 64),
        content: norm.text.slice(0, 12000),
        score: Number(norm.score || 0),
        likes: norm.likes ?? null,
        comments: norm.comments ?? null,
        created_at: norm.createdAt || null,
      });
    }
    if (!firstImport && Number.isFinite(pubMs) && pubMs < cutoffMs && isKnown && !needsDetailIds.has(id)) return;
    if (unreadDetails.has(id) && !needsDetailIds.has(id) && !isNewItem) {
      if (norm.likes != null && itemsById.get(id).likes != null) unreadDetails.delete(id);
    } else {
      unreadDetails.add(id);
    }
    if (detailQueue.some((d) => d.id === id)) return;
    detailQueue.push({ key, id, url: norm.detailUrl || url, post: itemsById.get(id) });
  };

  const backfillIds = new Set();
  if (Array.isArray(ctx.backfillDetails)) {
    for (const b of ctx.backfillDetails) {
      if (!b?.id || !b?.url) continue;
      backfillIds.add(b.id);
      if (itemsById.has(b.id)) continue;
      const p = {
        id: b.id, platform: b.platform || rec.platform, sourceKey: rec.key,
        title: b.title || "", url: b.url, author: b.author || "",
        content: b.content || "", score: 0, likes: b.likes ?? null, comments: b.comments ?? null, created_at: b.created_at || null,
      };
      itemsById.set(b.id, p);
      unreadDetails.add(b.id);
      detailQueue.push({ key: b.id, id: b.id, url: topicJsonUrl(b.url, b.url) || b.url, post: p });
    }
  }

  if (rec.kind === "discourse_rss") {
    for (const feedUrl of config.urls || []) {
      throwIfAborted(signal);
      try {
        const xml = await fetchText(feedUrl, { proxy: true, timeoutMs: 18000, signal });
        tracker.ok();
        const feedItems = parseRssItems(xml).slice(0, config.maxItems || 40);
        onLog(`${rec.label} RSS ${feedUrl}: ${feedItems.length} items`);
        for (const it of feedItems) {
          const body = htmlToReadableText(it.html);
          const links = extractGithubUrlsFromHtml(it.html);
          const tid = topicSlugId(it.url);
          const canonicalUrl = normalizePostUrl(it.url, feedUrl) || it.url;
          recordCandidate({
            stableId: tid ? `topic-${tid}` : it.id,
            url: canonicalUrl,
            title: it.title,
            author: it.author,
            text: [body, [...new Set(links)].slice(0, 20).join(" ")].filter(Boolean).join("\n"),
            likes: null,
            comments: Number(it.html.match(/(\d+)\s+posts\s*-/)?.[1] || 0) - 1 || null,
            createdAt: it.createdAt,
            detailUrl: topicJsonUrl(it.url, feedUrl) || canonicalUrl.replace(/\/+$/, "") + ".rss",
          }, rec.platform);
        }
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} RSS failed: ${String(e.message).slice(0, 120)}`);
      }
    }
    const backfillQueue = detailQueue
      .filter((d) => backfillIds.has(d.id))
      .sort((a, b) => (unreadDetails.has(b.id) ? 1 : 0) - (unreadDetails.has(a.id) ? 1 : 0));
    const restQueue = detailQueue.filter((d) => !backfillIds.has(d.id));
    const unread = restQueue.filter((d) => unreadDetails.has(d.id)).sort((a, b) => Date.parse(b.post.created_at || 0) - Date.parse(a.post.created_at || 0));
    const alreadyRead = restQueue.filter((d) => !unreadDetails.has(d.id)).sort((a, b) => Date.parse(b.post.created_at || 0) - Date.parse(a.post.created_at || 0));
    const rot = rotateBudget(alreadyRead, cursorOut.detailAfter, Math.max(4, Math.floor((config.detailBudget ?? 34) * 0.4)));
    cursorOut.detailAfter = rot.lastAfter || cursorOut.detailAfter;
    const detailTargets = [...backfillQueue.slice(0, 16), ...unread, ...rot.items].slice(0, config.detailBudget ?? 34);
    for (const d of detailTargets) {
      throwIfAborted(signal);
      if (isDeadlineHit(null, deadlineMs)) break;
      try {
        const raw = await fetchText(d.url, { proxy: true, timeoutMs: 12000, signal, deadlineMs, headers: d.url.endsWith(".json") ? { accept: "application/json" } : {} });
        tracker.ok();
        if (d.url.endsWith(".json") && raw.trim().startsWith("{")) {
          const data = JSON.parse(raw);
          const stream = data.post_stream?.posts || [];
          const op = stream.find((p) => p.post_number === 1) || stream[0];
          if (!op) { unreadDetails.delete(d.id); continue; }
          const chunks = [htmlToReadableText(op.cooked)];
          for (const r of stream.slice(1, 25)) {
            const t = htmlToReadableText(r.cooked);
            if (/github\.com|SKILL\.md|skills\s+add/i.test(t)) chunks.push(t);
          }
          d.post.replies = discourseReplyItems(stream, { max: 25, baseUrl: d.post.url });
          const hrefs = extractGithubUrlsFromHtml(stream.slice(0, 25).map((p) => p.cooked || "").join("\n"));
          d.post.content = [chunks.join("\n\n"), [...new Set(hrefs)].slice(0, 30).join(" ")].filter(Boolean).join("\n\n").slice(0, 20000);
          d.post.author = op.username || d.post.author;
          d.post.likes = discoursePostLikes(op, data);
          d.post.score = d.post.likes || 0;
          d.post.comments = Math.max(0, Number(data.posts_count || stream.length) - 1);
          const ts = Date.parse(data.created_at || op.created_at || "");
          if (Number.isFinite(ts)) d.post.created_at = new Date(ts).toISOString();
          unreadDetails.delete(d.id);
        } else {
          const items = parseRssItems(raw);
          if (!items.length) { unreadDetails.delete(d.id); continue; }
          const op = items.find((x) => x.id && String(x.id).endsWith(`-${topicSlugId(d.post.url)}`)) || items[items.length - 1];
          const body = htmlToReadableText(op.html);
          const allHtml = items.map((x) => x.html).join("\n");
          const hrefs = extractGithubUrlsFromHtml(allHtml);
          d.post.content = [body, hrefs.join(" ")].filter(Boolean).join("\n\n").slice(0, 24000);
          unreadDetails.delete(d.id);
        }
      } catch (e) {
        if (isDeadlineHit(e, deadlineMs)) { onLog(`${rec.label} detail budget reached deadline, keeping ${[...itemsById.values()].filter((p) => !unreadDetails.has(p.id)).length} resolved details`); break; }
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} detail RSS failed ${d.url}: ${String(e.message).slice(0, 100)}`);
      }
      await sleepSmall(250, signal);
    }
  } else if (rec.kind === "discourse_json") {
    const bases = config.urls || [];
    for (const base of bases) {
      for (const q of config.queries || []) {
        throwIfAborted(signal);
        try {
          const u = `${base}/search.json?q=${encodeURIComponent(q)}&order=latest`;
          const raw = await fetchText(u, { proxy, timeoutMs: 18000, signal, headers: { accept: "application/json" } });
          tracker.ok();
          const data = JSON.parse(raw);
          const postsByTopic = new Map();
          for (const p of data.posts || []) {
            if (p.topic_id && (p.post_number === 1 || !postsByTopic.has(p.topic_id))) postsByTopic.set(p.topic_id, p);
          }
          const topics = (data.topics || []).slice(0, config.maxItems || 40);
          onLog(`${rec.label} search "${q}" on ${new URL(base).hostname}: ${topics.length} topics`);
          for (const t of topics) {
            const slug = String(t.slug || "topic").replace(/[^A-Za-z0-9_-]/g, "") || "topic";
            const url = `${base}/t/${slug}/${t.id}`;
            const p = postsByTopic.get(t.id) || {};
            const blurbRaw = String(p.blurb || t.excerpt || "").replace(/<[^>]+>/g, " ");
            const ts = Date.parse(t.created_at || p.created_at || "");
            const topicLinks = extractGithubUrlsFromHtml(t.excerpt || "");
            const text = topicLinks.length ? `${blurbRaw}\n${topicLinks.join(" ")}` : blurbRaw;
            recordCandidate({
              stableId: String(t.id),
              url,
              title: t.title || t.fancy_title || "",
              author: p.username || "",
              text,
              score: Number(p.like_count || 0),
              likes: p.like_count != null ? Number(p.like_count) : null,
              comments: Number(t.reply_count ?? p.reply_count ?? 0),
              createdAt: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
              detailUrl: `${base}/t/${t.id}.json`,
            }, rec.platform);
          }
        } catch (e) {
          tracker.fail(e);
          if (isAbortError(e, signal)) throw e;
          onLog(`${rec.label} search failed "${q}": ${String(e.message).slice(0, 120)}`);
        }
        await sleepSmall(2200, signal);
      }
    }
    const orderedDetails = [...detailQueue].sort((a, b) => {
      const score = (d) => (backfillIds.has(d.id) ? 2 : 0) + (unreadDetails.has(d.id) ? 1 : 0);
      return score(b) - score(a);
    });
    const rot = { items: orderedDetails.slice(0, config.detailBudget ?? 12), lastAfter: "" };
    for (const d of rot.items) {
      throwIfAborted(signal);
      if (isDeadlineHit(null, deadlineMs)) break;
      try {
        const raw = await fetchText(d.url, { proxy, timeoutMs: 12000, signal, deadlineMs, headers: { accept: "application/json" } });
        tracker.ok();
        const data = JSON.parse(raw);
        const stream = data.post_stream?.posts || [];
        const first = stream.find((p) => p.post_number === 1) || stream[0] || {};
        const chunks = [];
        const hrefs = [];
        const replyItems = [];
        for (const p of stream.slice(0, 20)) {
          const cooked = p.cooked || "";
          for (const m of cooked.matchAll(/href=["']([^"']+)["']/gi)) {
            const abs = normalizePostUrl(m[1], bases[0]);
            if (abs) hrefs.push(abs);
          }
          const t = htmlToReadableText(cooked);
          if (p.post_number === 1 || /github\.com|skill/i.test(t)) chunks.push(t);
          if (p.post_number !== 1) {
            const withLinks = htmlToReadableText(cooked.replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => `${inner} (${href})`));
            if (withLinks.length >= 10) replyItems.push({ id: String(p.id || ""), author: p.username || "", content: withLinks, likes: Number(p.like_count || 0) || 0, created_at: p.created_at || null });
          }
          if (chunks.join("\n").length > 18000) break;
        }
        if (replyItems.length) d.post.replies = replyItems.slice(0, 25);
        d.post.content = [...chunks, [...new Set(hrefs)].slice(0, 40).join(" ")].filter(Boolean).join("\n\n").slice(0, 24000);
        d.post.author = first.username || d.post.author;
        d.post.likes = first && discoursePostLikes(first, data) != null ? discoursePostLikes(first, data) : d.post.likes;
        d.post.score = d.post.likes || 0;
        const ts = Date.parse(data.created_at || first.created_at || "");
        if (Number.isFinite(ts)) d.post.created_at = new Date(ts).toISOString();
        if (Array.isArray(stream)) d.post.comments = Math.max(0, Number(data.posts_count || stream.length) - 1);
        unreadDetails.delete(d.id);
      } catch (e) {
        if (isDeadlineHit(e, deadlineMs)) { onLog(`${rec.label} detail budget reached deadline, partial details kept`); break; }
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} topic detail failed ${d.url}: ${String(e.message).slice(0, 100)}`);
      }
      await sleepSmall(250, signal);
    }
  } else if (rec.kind === "rss") {
    for (const feedUrl of config.urls || []) {
      throwIfAborted(signal);
      try {
        const xml = await fetchText(feedUrl, { proxy, timeoutMs: 18000, signal });
        tracker.ok();
        const items = parseRssItems(xml).slice(0, config.maxItems || 40);
        onLog(`${rec.label} feed ${feedUrl}: ${items.length} items`);
        for (const it of items) {
          const body = htmlToReadableText(it.html);
          const links = extractGithubUrlsFromHtml(it.html);
          recordCandidate({
            stableId: it.id || it.url,
            url: it.url,
            title: it.title,
            author: it.author,
            text: [body, [...new Set(links)].slice(0, 20).join(" ")].filter(Boolean).join("\n"),
            createdAt: it.createdAt,
          }, rec.platform);
        }
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} feed failed ${feedUrl}: ${String(e.message).slice(0, 120)}`);
      }
    }
    const rot = rotateBudget(detailQueue.filter((d) => !/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/i.test(d.post.content) || d.post.content.length < 900), cursorOut.detailAfter, config.detailBudget ?? 10);
    cursorOut.detailAfter = rot.lastAfter || cursorOut.detailAfter;
    for (const d of rot.items) {
      throwIfAborted(signal);
      try {
        const html = await fetchText(d.url, { proxy, timeoutMs: 15000, signal });
        tracker.ok();
        const art = extractArticleFromHtml(html, d.post.content);
        d.post.content = [art.body, art.links.join(" ")].filter(Boolean).join("\n\n").slice(0, 24000);
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} article fetch failed ${d.url}: ${String(e.message).slice(0, 100)}`);
      }
      await sleepSmall(300, signal);
    }
  } else if (rec.kind === "sitemap") {
    const pattern = new RegExp(config.urlPattern || "skill|agent", "i");
    for (const smUrl of config.urls || []) {
      throwIfAborted(signal);
      try {
        const xml = await fetchText(smUrl, { proxy, timeoutMs: 20000, signal });
        tracker.ok();
        const entries = [];
        for (const m of xml.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
          const loc = normalizePostUrl(tagValue(m[1], ["loc"]), smUrl);
          if (!loc || loc.length > 2048 || !pattern.test(loc)) continue;
          const lm = tagValue(m[1], ["lastmod"]);
          const ts = Date.parse(lm);
          entries.push({ loc, lastmod: Number.isFinite(ts) ? ts : 0 });
        }
        entries.sort((a, b) => b.lastmod - a.lastmod);
        onLog(`${rec.label} sitemap ${smUrl}: ${entries.length} matching URLs`);
        for (const e of entries.slice(0, config.maxItems || 30)) {
          recordCandidate({
            stableId: e.loc,
            url: e.loc,
            title: new URL(e.loc).pathname.split("/").filter(Boolean).pop()?.replace(/[-_]+/g, " ") || e.loc,
            author: new URL(e.loc).hostname,
            text: "",
            createdAt: e.lastmod ? new Date(e.lastmod).toISOString() : null,
          }, rec.platform);
        }
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} sitemap failed ${smUrl}: ${String(e.message).slice(0, 120)}`);
      }
    }
    const rot = rotateBudget(detailQueue, cursorOut.detailAfter, config.detailBudget ?? 10);
    cursorOut.detailAfter = rot.lastAfter || cursorOut.detailAfter;
    for (const d of rot.items) {
      throwIfAborted(signal);
      try {
        const html = await fetchText(d.url, { proxy, timeoutMs: 15000, signal });
        tracker.ok();
        const title = decodeXmlEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim();
        const art = extractArticleFromHtml(html, "");
        if (title) d.post.title = title.slice(0, 300);
        d.post.content = [d.post.title, art.body, art.links.join(" ")].filter(Boolean).join("\n\n").slice(0, 24000);
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`${rec.label} page failed ${d.url}: ${String(e.message).slice(0, 100)}`);
      }
      await sleepSmall(350, signal);
    }
  }

  tracker.throwIfAllFailed();
  const posts = [...itemsById.values()];
  if (unreadDetails.size) cursorOut.unreadDetails = [...unreadDetails].slice(-800);
  else delete cursorOut.unreadDetails;
  const mergedSeen = [...new Set([...prevSeen, ...currentSeen])];
  cursorOut.seenIds = mergedSeen.length > 3000 ? mergedSeen.slice(-3000) : mergedSeen;
  return { posts, cursor: cursorOut, parsedTotal };
}

async function sleepSmall(ms, signal) {
  if (signal?.aborted) throwIfAborted(signal);
  await new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done() { signal?.removeEventListener("abort", done); clearTimeout(t); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
  throwIfAborted(signal);
}
