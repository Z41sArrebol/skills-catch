import crypto from "node:crypto";
import "./schema.mjs";
import { db, inTransaction } from "./connection.mjs";
import { isBotAuthor } from "../crawlers/common.mjs";
import { extractGithubUrls } from "../github.mjs";

export const STANCES = new Set(["recommend", "caveat", "neutral"]);
export const RELATIONS = new Set(["self_promo", "third_party"]);

export function normalizeForQuote(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

export function hashFeedbackContent(post) {
  return crypto.createHash("sha1").update(String(post?.title || "") + "\n" + String(post?.content || "")).digest("hex").slice(0, 16);
}

export function hashPostText(title, content) {
  return crypto.createHash("sha1").update(String(title || "") + "\n" + String(content || "")).digest("hex").slice(0, 16);
}

// Staged replies are not visible in posts until publish. During an active run we
// merge both so feedback quotes can be verified against the current crawl too.
export function getPostRepliesForRun(postId, runId = null) {
  const base = getPostReplies(postId);
  if (!runId) return base;
  const staged = db.prepare("SELECT * FROM post_replies_stage WHERE post_id = ? AND run_id = ? ORDER BY likes DESC, created_at DESC LIMIT 40").all(postId, runId);
  if (!staged.length) return base;
  const seen = new Set(base.map((r) => r.reply_key));
  const out = [...base];
  for (const r of staged) {
    if (seen.has(r.reply_key)) continue;
    seen.add(r.reply_key);
    out.push(r);
  }
  return out.sort((a, b) => (b.likes - a.likes) || String(b.created_at || "").localeCompare(String(a.created_at || ""))).slice(0, 40);
}

export function normalizeReplyKey(reply, index = 0) {
  const raw = String(reply?.id || reply?.reply_key || "").trim();
  if (raw) return raw.slice(0, 80);
  const h = crypto.createHash("sha1").update(`${reply?.author || ""}|${reply?.content || reply?.body || ""}|${index}`).digest("hex").slice(0, 14);
  return `r:${h}`;
}

export function sanitizeReplies(replies, postId = "") {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < (Array.isArray(replies) ? replies.length : 0) && out.length < 40; i++) {
    const r = replies[i];
    const content = String(r?.content || r?.body || "").replace(/\u0000/g, "").trim().slice(0, 2000);
    if (content.length < 8) continue;
    const author = String(r?.author || r?.username || r?.user?.login || "").slice(0, 64);
    if (isBotAuthor(author)) continue;
    const key = normalizeReplyKey(r, i);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      post_id: postId,
      reply_key: key,
      author,
      content,
      likes: Math.max(0, Number(r?.likes ?? r?.score ?? r?.upvoteCount ?? 0) || 0),
      created_at: r?.created_at || r?.createdAt || null,
      url: String(r?.url || r?.html_url || "").slice(0, 500),
    });
  }
  return out;
}

export function upsertPostReplies(postId, replies, { replace = true } = {}) {
  const pid = String(postId || "");
  const list = sanitizeReplies(replies, pid);
  if (!pid) return 0;
  inTransaction(() => {
    if (replace) db.prepare("DELETE FROM post_replies WHERE post_id = ?").run(pid);
    const ins = db.prepare(`
      INSERT INTO post_replies (post_id, reply_key, author, content, likes, created_at, url)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(post_id, reply_key) DO UPDATE SET
        author = excluded.author, content = excluded.content, likes = excluded.likes,
        created_at = COALESCE(excluded.created_at, post_replies.created_at), url = excluded.url
    `);
    for (const r of list) ins.run(pid, r.reply_key, r.author, r.content, r.likes, r.created_at, r.url);
  });
  return list.length;
}

export function stagePostReplies(runId, postId, replies) {
  const pid = String(postId || "");
  const list = sanitizeReplies(replies, pid);
  if (!pid || !list.length) return 0;
  const ins = db.prepare(`
    INSERT INTO post_replies_stage (run_id, post_id, reply_key, author, content, likes, created_at, url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, post_id, reply_key) DO UPDATE SET
      author = excluded.author, content = excluded.content, likes = excluded.likes,
      created_at = COALESCE(excluded.created_at, post_replies_stage.created_at), url = excluded.url
  `);
  for (const r of list) ins.run(runId, pid, r.reply_key, r.author, r.content, r.likes, r.created_at, r.url);
  return list.length;
}

export function getPostReplies(postId) {
  return db.prepare("SELECT * FROM post_replies WHERE post_id = ? ORDER BY likes DESC, created_at DESC LIMIT 40").all(postId);
}

const cleanField = (v, max) => String(v || "").replace(/\s+/g, " ").trim().slice(0, max);

function mapStance(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (s === "recommend" || s === "positive" || s === "positive_recommend" || s === "推荐") return "recommend";
  if (s === "caveat" || s === "negative" || s === "踩坑" || s === "mixed") return "caveat";
  return "neutral";
}

// Validates every model-returned quote against the real post/reply text.
// Quotes not present verbatim (whitespace-normalized) are dropped, never stored.
export function sanitizeFeedbackEntries(rawList, post, replies = []) {
  const out = [];
  const seen = new Set();
  const allowedHints = new Set((post._skillHints || []).map((h) => String(h).toLowerCase()));
  const hasHintList = allowedHints.size > 0;
  const cleanQuote = (raw) => {
    let q = normalizeForQuote(raw);
    // Reject bare links, repo slugs, list headers and generic non-opinion sentences.
    const withoutUrls = q.replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ").trim();
    if (withoutUrls.length < 8) return "";
    if (/^(?:github|https?|repo|repository)[:：\s-]*[\w.-]+\/[\w.-]+$/i.test(withoutUrls)) return "";
    if (/^[\w.-]+\/[\w.-]+$/.test(withoutUrls)) return "";
    if (/^(?:excellent work|looks great|thanks for sharing|thank you|nice work|great job|love this|amazing|awesome)[!.,\s]*$/i.test(withoutUrls)) return "";
    q = q.slice(0, 320);
    return q;
  };
  const sources = [
    ...replies.map((r) => ({ kind: "reply", key: r.reply_key || "", author: r.author || "", raw: r.content || "" })),
    { kind: "post", key: "", author: post.author || "", raw: `${post.title || ""}\n${post.content || ""}` },
  ];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item || typeof item !== "object") continue;
    const quoteRaw = cleanField(item.quote, 320);
    if (quoteRaw.length < 8) continue;
    const nq = cleanQuote(quoteRaw);
    if (!nq) continue;
    const matched = sources.find((s) => normalizeForQuote(s.raw).includes(nq));
    if (!matched) continue;
    const stance = mapStance(item.stance);
    const repo = String(item.repo || "").trim().toLowerCase();
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo)) continue;
    const relation = String(item.relation || "").toLowerCase().trim() === "self_promo" ? "self_promo" : "third_party";
    const scenario = cleanField(item.scenario, 120);
    const caveat = cleanField(item.caveat, 120);
    const hintRaw = cleanField(item.skill_hint, 80);
    const skillHint = hasHintList ? (allowedHints.has(hintRaw.toLowerCase()) ? hintRaw : "") : hintRaw;
    if (stance === "neutral" && !scenario && !caveat) continue;
    const textLc = normalizeForQuote(matched.raw).toLowerCase();
    // Short praise/caveat phrases lifted from inside a larger paragraph of a DIFFERENT topic
    // (e.g. quoting "build scripts failed" from a benchmark methodology paragraph) must mention
    // the skill/repo or be from a dedicated reply.
    const repoName = repo.split("/")[1].toLowerCase();
    const quoteLc = nq.toLowerCase();
    const hintMentioned = hintRaw && textLc.includes(hintRaw.toLowerCase());
    if (matched.kind === "post" && !hintMentioned && !quoteLc.includes(repoName) && !/\bskill(s)?\b/i.test(nq)) {
      // Allow clear experiential sentences ("I tried it...", "Works well for...") but reject pure link/meta descriptions.
      const experiential = /\b(i|we)\s+(?:tried|tested|used|ran|installed|built|made)\b|\bworks?\s+(?:well|great|fine)\b|\bi'?ve\s+(?:been\s+)?(?:using|tested|tried)\b|\bbroke\b|\bcrashed\b|\bfailed\s+to\s+(?:generate|convert|extract)\b|我开源|我做了|我写|我用了|实测|亲测|使用下来|踩坑/i.test(nq);
      if (!experiential) continue;
    }
    const dedupe = `${repo}|${nq}|${stance}|${relation}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({
      post_id: post.id,
      repo,
      skill_hint: skillHint,
      quote: nq,
      stance,
      relation,
      scenario,
      caveat,
      source_kind: matched.kind,
      feedback_key: matched.key,
    });
    if (out.length >= 20) break;
  }
  return out;
}

function writeFeedbackForPost(postId, entries, contentHash, source = "llm") {
  db.prepare("DELETE FROM mention_feedback WHERE post_id = ?").run(postId);
  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO mention_feedback (post_id, repo, skill_hint, quote, stance, relation, scenario, caveat, source_kind, feedback_key, content_hash, analyzed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(post_id, repo, quote) DO UPDATE SET
      skill_hint = excluded.skill_hint, stance = excluded.stance, relation = excluded.relation, scenario = excluded.scenario,
      caveat = excluded.caveat, source_kind = excluded.source_kind, feedback_key = excluded.feedback_key,
      content_hash = excluded.content_hash, analyzed_at = excluded.analyzed_at
  `);
  const merged = [];
  const byKey = new Map();
  for (const e of entries) byKey.set(`${e.repo}|${e.quote}`, e);
  for (const e of byKey.values()) merged.push(e);
  for (const e of merged.slice(0, 30)) {
    ins.run(postId, e.repo, e.skill_hint || "", e.quote, e.stance, e.relation, e.scenario, e.caveat, e.source_kind, e.feedback_key || "", contentHash, now);
  }
  db.prepare(`
    INSERT INTO post_feedback_meta (post_id, content_hash, analyzed_at, opinion_count, source)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(post_id) DO UPDATE SET content_hash = excluded.content_hash, analyzed_at = excluded.analyzed_at,
      opinion_count = excluded.opinion_count, source = excluded.source
  `).run(postId, contentHash, now, Math.min(30, merged.length), source);
}

export function savePostFeedback(postId, entries, { contentHash = "", source = "llm", bumpEpoch = true } = {}) {
  const postRow = db.prepare("SELECT id, title, content, author FROM posts WHERE id = ?").get(postId);
  const replies = getPostReplies(postId);
  const cleanEntries = sanitizeFeedbackEntries(entries, { ...(postRow || { id: postId }), _skillHints: entries.map((e) => e.skill_hint || "") }, replies);
  inTransaction(() => {
    const ch = postRow ? (postRow.content_hash || hashPostText(postRow.title, postRow.content)) : contentHash;
    const prev = postRow ? db.prepare("SELECT * FROM mention_feedback WHERE post_id = ?").all(postId) : [];
    const stillValidPrev = prev.filter((p) => normalizeForQuote(`${postRow?.title || ""}\n${postRow?.content || ""}`).includes(normalizeForQuote(p.quote))
      || replies.some((r) => normalizeForQuote(r.content).includes(normalizeForQuote(p.quote))));
    const merged = [...stillValidPrev, ...cleanEntries];
    writeFeedbackForPost(postId, merged, ch, source);
  });
  if (bumpEpoch) notifyFeedbackChanged();
}

let feedbackDirty = false;
export function notifyFeedbackChanged({ structural = false } = {}) {
  feedbackDirty = true;
  // Dynamic import avoids a static cycle between feedback.mjs and skills.mjs.
  import("./skills.mjs").then((m) => {
    if (!feedbackDirty) return;
    feedbackDirty = false;
    m.invalidateSkillCaches();
    m.bumpDataEpoch();
    if (structural) m.bumpIndexEpoch();
  }).catch(() => {});
}

export function stagePostFeedback(runId, postId, entries, contentHash = "") {
  db.prepare("DELETE FROM mention_feedback_stage WHERE run_id = ? AND post_id = ?").run(runId, postId);
  const now = new Date().toISOString();
  const ins = db.prepare(`
    INSERT INTO mention_feedback_stage (run_id, post_id, repo, skill_hint, quote, stance, relation, scenario, caveat, source_kind, feedback_key, content_hash, analyzed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  if (!entries || !entries.length) {
    ins.run(runId, postId, "", "", "", "neutral", "third_party", "", "", "post", "", contentHash, now);
    return;
  }
  for (const e of entries || []) {
    ins.run(runId, postId, e.repo, e.skill_hint || "", e.quote, e.stance, e.relation, e.scenario, e.caveat, e.source_kind || "post", e.feedback_key || "", contentHash, now);
  }
}

export function publishFeedbackStage(runId) {
  const stagedReplies = db.prepare("SELECT * FROM post_replies_stage WHERE run_id = ?").all(runId);
  const insR = db.prepare(`
    INSERT INTO post_replies (post_id, reply_key, author, content, likes, created_at, url)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(post_id, reply_key) DO UPDATE SET
      author = excluded.author, content = excluded.content, likes = excluded.likes,
      created_at = COALESCE(excluded.created_at, post_replies.created_at), url = excluded.url
  `);
  for (const r of stagedReplies) insR.run(r.post_id, r.reply_key, r.author, r.content, r.likes, r.created_at, r.url);

  const staged = db.prepare(`
    SELECT * FROM mention_feedback_stage WHERE run_id = ?
    ORDER BY post_id, rowid
  `).all(runId);
  const byPost = new Map();
  for (const r of staged) {
    if (!byPost.has(r.post_id)) byPost.set(r.post_id, []);
    if (r.quote) byPost.get(r.post_id).push(r);
  }
  for (const [postId, list] of byPost) {
    const cur = db.prepare("SELECT content_hash FROM posts WHERE id = ?").get(postId);
    if (!cur) continue;
    const post = db.prepare("SELECT id, title, content, author FROM posts WHERE id = ?").get(postId);
    const replies = getPostReplies(postId);
    const prev = db.prepare("SELECT * FROM mention_feedback WHERE post_id = ?").all(postId);
    // Keep previously verified opinions whose quotes still exist in the post;
    // add new ones. Never wipe prior valid evidence just because one call found nothing new.
    const stillValidPrev = prev.filter((p) => normalizeForQuote(`${post.title}\n${post.content}`).includes(normalizeForQuote(p.quote))
      || replies.some((r) => normalizeForQuote(r.content).includes(normalizeForQuote(p.quote))));
    const fresh = sanitizeFeedbackEntries(list, post, replies);
    const merged = [...stillValidPrev, ...fresh];
    writeFeedbackForPost(postId, merged, cur.content_hash || "", "llm");
  }
  if (staged.length) {
    linkReplyMentionEvidence();
    notifyFeedbackChanged({ structural: true });
  }
}

// GitHub Issues/Discussions (ghissue:/ghdisc:) carry genuine user feedback in
// comments. Only synthetic repo-discovery seeds (ghrepo:) are excluded.
export function getUnprocessedFeedbackPosts(limit = 12, { excludeSourceKeys = [] } = {}) {
  const placeholders = excludeSourceKeys.map(() => "?").join(",");
  return db.prepare(`
    SELECT p.id, p.platform, p.title, p.content, p.author, p.url, p.source_key, p.cluster_key, p.content_hash, p.fetched_at, p.created_at
    FROM posts p
    LEFT JOIN post_feedback_meta m ON m.post_id = p.id AND m.content_hash = p.content_hash
    WHERE p.processed = 1
      AND m.post_id IS NULL
      AND p.id NOT LIKE 'ghrepo:%'
      ${excludeSourceKeys.length ? `AND COALESCE(NULLIF(p.source_key, ''), p.platform) NOT IN (${placeholders})` : ""}
    ORDER BY
      CASE WHEN EXISTS (SELECT 1 FROM post_replies pr WHERE pr.post_id = p.id) THEN 1 ELSE 0 END DESC,
      CASE WHEN EXISTS (SELECT 1 FROM mentions mm WHERE mm.post_id = p.id)
             OR EXISTS (SELECT 1 FROM repo_mentions rm WHERE rm.post_id = p.id) THEN 1 ELSE 0 END DESC,
      COALESCE(p.comments, 0) DESC,
      (SELECT COUNT(*) FROM post_replies pr WHERE pr.post_id = p.id) DESC,
      COALESCE(p.created_at, p.fetched_at) DESC
    LIMIT ?
  `).all(...excludeSourceKeys, limit);
}

export function getFeedbackBacklogCount() {
  return db.prepare(`
    SELECT COUNT(*) AS c FROM posts p
    LEFT JOIN post_feedback_meta m ON m.post_id = p.id AND m.content_hash = p.content_hash
    WHERE p.processed = 1 AND m.post_id IS NULL AND p.id NOT LIKE 'ghrepo:%'
  `).get().c;
}

export function getPostRepliesMapForPosts(postIds) {
  const map = new Map();
  if (!postIds?.length) return map;
  const uniq = [...new Set(postIds)].slice(0, 200);
  const rows = db.prepare(`
    SELECT * FROM post_replies WHERE post_id IN (${uniq.map(() => "?").join(",")})
    ORDER BY likes DESC, created_at DESC
  `).all(...uniq);
  for (const r of rows) {
    if (!map.has(r.post_id)) map.set(r.post_id, []);
    map.get(r.post_id).push(r);
  }
  return map;
}

// Link comments that explicitly mention or install a known repo/skill to that
// skill's evidence graph (scope-limited so multi-skill threads don't fan out).
export function linkReplyMentionEvidence() {
  const knownRows = db.prepare("SELECT DISTINCT LOWER(repo) AS r FROM skills WHERE duplicate_of IS NULL").all().map((r) => r.r);
  if (!knownRows.length) return { linked: 0 };
  const knownSet = new Set(knownRows);
  const replyRows = db.prepare(`
    SELECT r.post_id, r.reply_key, r.content
    FROM post_replies r
    WHERE EXISTS (SELECT 1 FROM mention_feedback mf WHERE mf.post_id = r.post_id AND mf.feedback_key = r.reply_key)
       OR length(r.content) >= 20
    LIMIT 8000
  `).all();
  let linked = 0;
  const insRM = db.prepare("INSERT OR IGNORE INTO repo_mentions (repo, post_id, note) VALUES (?, ?, '评论区提及')");
  inTransaction(() => {
    for (const r of replyRows) {
      const text = String(r.content || "");
      const urls = extractGithubUrls(text).map((u) => u.repo.toLowerCase()).filter((repo) => knownSet.has(repo));
      const repos = [...new Set(urls)].slice(0, 3);
      for (const repo of repos) {
        insRM.run(repo, r.post_id);
        linked++;
      }
    }
  });
  return { linked };
}

// Per-skill opinion summary. Only opinions linked to a specific skill mention
// (or explicit repo-level mention when no specific mention exists) and with a
// verbatim quote verified against stored post/reply text are counted.
export function getSkillFeedbackMap() {
  const skills = db.prepare("SELECT id, name, LOWER(repo) AS repoLow, path FROM skills WHERE duplicate_of IS NULL").all();
  const skillsByRepo = new Map();
  for (const s of skills) {
    if (!skillsByRepo.has(s.repoLow)) skillsByRepo.set(s.repoLow, []);
    skillsByRepo.get(s.repoLow).push(s.id);
  }
  const skillById = new Map(skills.map((s) => [s.id, s]));
  const mentionPostsByRepo = new Map();
  const addMentionPost = (repoLow, pid) => {
    if (!mentionPostsByRepo.has(repoLow)) mentionPostsByRepo.set(repoLow, new Set());
    mentionPostsByRepo.get(repoLow).add(pid);
  };
  const specificMentionPairs = new Set();
  for (const r of db.prepare("SELECT m.skill_id, m.post_id, s.repo FROM mentions m JOIN skills s ON s.id = m.skill_id").all()) {
    specificMentionPairs.add(r.skill_id + "|" + r.post_id);
    addMentionPost(String(r.repo).toLowerCase(), r.post_id);
  }
  for (const r of db.prepare("SELECT repo, post_id FROM repo_mentions").all()) {
    addMentionPost(String(r.repo).toLowerCase(), r.post_id);
  }
  const postMeta = new Map();
  for (const p of db.prepare(`
      SELECT p.id, p.platform, p.title, p.url, p.author, p.score, p.likes, p.comments, p.created_at, p.content, p.source_key,
      p.content_hash AS contentHash, p.cluster_key AS clusterKey, COALESCE(sh.participation, 'editorial') AS participation
    FROM posts p
    JOIN post_feedback_meta fm ON fm.post_id = p.id AND fm.content_hash = p.content_hash
    LEFT JOIN source_health sh ON sh.source = COALESCE(NULLIF(p.source_key, ''), p.platform)
  `).all()) {
    postMeta.set(p.id, p);
  }
  const replyMeta = new Map();
  const repliesByPost = new Map();
  for (const r of db.prepare("SELECT post_id, reply_key, author, content, likes, created_at, url FROM post_replies").all()) {
    replyMeta.set(`${r.post_id}|${r.reply_key}`, r);
    if (!repliesByPost.has(r.post_id)) repliesByPost.set(r.post_id, []);
    repliesByPost.get(r.post_id).push(r);
  }
  const result = new Map();
  const accFor = (id) => {
    if (!result.has(id)) {
      result.set(id, { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, groupVotes: new Map(), groupSelf: new Set(), items: new Map() });
    }
    return result.get(id);
  };
  const rows = db.prepare("SELECT * FROM mention_feedback").all();
  for (const f of rows) {
    const post = postMeta.get(f.post_id);
    if (!post || (f.content_hash && f.content_hash !== post.contentHash)) continue;
    const part = post.participation || "editorial";
    if (f.stance !== "neutral" && part !== "editorial") continue;
    const repoLow = String(f.repo).toLowerCase();
    const skillIds = skillsByRepo.get(repoLow) || [];
    const isSpecific = (sid) => specificMentionPairs.has(sid + "|" + f.post_id);
    const mentionedThisPost = mentionPostsByRepo.get(repoLow)?.has(f.post_id) || false;
    if (!mentionedThisPost) continue;
    let matchedIds = [];
    const hint = String(f.skill_hint || "").toLowerCase();
    if (hint) {
      const hintLeaf = hint.split("/").pop();
      const byHint = skillIds.filter((id) => {
        const sk = skillById.get(id);
        const leaf = sk.path.replace(/\/SKILL\.md$/i, "").split("/").pop().toLowerCase();
        return sk.name.toLowerCase() === hint || leaf === hint || (hint.includes("/") && leaf === hintLeaf);
      });
      if (byHint.length) matchedIds = byHint;
    }
    if (!matchedIds.length) {
      const specificIds = skillIds.filter(isSpecific);
      if (specificIds.length === 1) matchedIds = specificIds;
      else if (!specificIds.length && skillIds.length === 1) matchedIds = skillIds;
    }
    if (!matchedIds.length) continue;
    const reply = f.source_kind === "reply" ? replyMeta.get(`${f.post_id}|${f.feedback_key}`) : null;
    if (f.source_kind === "reply" && !reply) continue;
    let relation = f.source_kind === "reply" ? "third_party" : f.relation;
    // HN comments surfaced directly as posts by Algolia have their own author,
    // never the story author's self-promotion.
    if (post.platform === "hackernews" && /^HN 评论（所属故事：/.test(String(post.content || ""))) relation = "third_party";
    const linkUrl = (reply?.url || "").startsWith("http") ? reply.url : post.url;
    if (!/^https?:\/\//i.test(String(linkUrl || ""))) continue;
    const text = reply ? reply.content : `${post.title || ""}\n${post.content || ""}`;
    if (!normalizeForQuote(text).includes(normalizeForQuote(f.quote))) continue;
    const author = String(reply?.author || post.author || "").trim();
    if (isBotAuthor(author)) continue;
    const postAuthorNorm = String(post.author || "").replace(/^u\//i, "").trim().toLowerCase();
    const speakerNorm = String(author || "").replace(/^u\//i, "").trim().toLowerCase();
    // Reply written by the OP themselves promoting their own work is self-promo;
    // body quotes are trusted per relation after verbatim & experiential checks.
    if (f.source_kind === "reply" && postAuthorNorm && speakerNorm === postAuthorNorm && /(?:my|mine|i built|i made|开源|我做了|我的)/i.test(text)) {
      relation = "self_promo";
    }
    // Legacy Reddit rows concatenated unverified comments into post content;
    // opinions claiming third-party stance from `source_kind === 'post'` on Reddit
    // without matching stored reply text cannot prove independent authorship.
    if (f.source_kind === "post" && relation === "third_party" && post.platform === "reddit") {
      const nq = normalizeForQuote(f.quote);
      const verifiedInReplies = (repliesByPost.get(f.post_id) || []).some((r) => normalizeForQuote(r.content).includes(nq));
      if (!verifiedInReplies) continue;
    }
    if (post.platform === "hackernews" && /^HN 评论（所属故事：/.test(String(post.content || ""))) relation = "third_party";
    const clusterGroup = post.clusterKey ? `c:${post.clusterKey}` : `a:${speakerNorm || f.post_id}`;
    for (const sid of matchedIds) {
      const acc = accFor(sid);
      const itemKey = `${clusterGroup}|${f.stance}|${relation}|${f.source_kind}`;
      const prev = acc.items.get(itemKey);
      const itemId = `${f.post_id}:${f.repo}:${f.feedback_key || "post"}:${f.stance}`;
      const candidate = {
        id: itemId,
        postId: f.post_id,
        platform: post.platform,
        title: post.title || "",
        url: linkUrl,
        author: author || "匿名",
        likes: reply ? Number(reply.likes || 0) : Number(post.likes ?? post.score ?? 0),
        comments: Number(post.comments || 0),
        createdAt: reply?.created_at || post.created_at,
        quote: f.quote,
        stance: f.stance,
        relation,
        scenario: f.scenario,
        caveat: f.caveat,
        sourceKind: reply ? "reply" : "post",
      };
      if (!prev || candidate.likes > prev.likes) acc.items.set(itemKey, candidate);
      if (relation === "self_promo") {
        if (f.stance === "recommend") acc.groupSelf.add(clusterGroup);
      } else if (f.stance === "recommend" || f.stance === "caveat") {
        if (!acc.groupVotes.has(clusterGroup)) acc.groupVotes.set(clusterGroup, { rec: 0, cav: 0 });
        const v = acc.groupVotes.get(clusterGroup);
        if (f.stance === "recommend") v.rec = 1;
        else v.cav = 1;
      }
    }
  }
  const out = new Map();
  for (const [sid, acc] of result) {
    for (const v of acc.groupVotes.values()) {
      if (v.cav > 0 && v.rec > 0) continue; // mixed review from one person: shown verbatim, not double-counted
      if (v.cav > 0) acc.thirdPartyCaveat++;
      else if (v.rec > 0) acc.thirdPartyRecommend++;
    }
    acc.selfPromo = acc.groupSelf.size > 0 ? 1 : 0;
    const items = [...acc.items.values()];
    const rank = { recommend: 0, caveat: 1, neutral: 2 };
    items.sort((a, b) => {
      const ra = (a.relation === "third_party" ? 0 : 2) + rank[a.stance];
      const rb = (b.relation === "third_party" ? 0 : 2) + rank[b.stance];
      return ra - rb || (b.likes - a.likes);
    });
    out.set(sid, {
      thirdPartyRecommend: acc.thirdPartyRecommend,
      thirdPartyCaveat: acc.thirdPartyCaveat,
      selfPromo: (acc.selfPromo || items.some((i) => i.relation === "self_promo" && i.stance === "recommend")) ? 1 : 0,
      items: items.slice(0, 30),
    });
  }
  return out;
}
