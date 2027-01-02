import { httpJson, httpRequest, sleep } from "./env.mjs";
import db, { upsertPostReplies, getPostReplies } from "./db.mjs";

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&#x2F;/gi, "/").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&nbsp;/gi, " ")
    .replace(/<\/p>\s*<p>/gi, "\n\n").replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

async function fetchHnComments(post, signal) {
  const id = String(post.id).split(":")[1] || String(post.url || "").match(/[?&]id=(\d+)/)?.[1];
  if (!id) return [];
  const data = await httpJson(`https://hn.algolia.com/api/v1/items/${id}`, { proxy: false, timeoutMs: 15000, signal });
  const flat = [];
  const walk = (nodes, depth) => {
    for (const n of nodes || []) {
      const text = decodeHtmlEntities(n.text || n.comment_text || "");
      if (text.length >= 12 && n.author && n.author !== post.author) {
        flat.push({
          id: String(n.id || n.objectID || ""),
          author: n.author,
          content: text.slice(0, 1800),
          likes: Math.max(0, Number(n.points || 0) || 0),
          created_at: n.created_at || null,
          url: `https://news.ycombinator.com/item?id=${n.id || n.objectID || id}`,
          _depth: depth,
        });
      }
      if (depth < 5) walk(n.children, depth + 1);
    }
  };
  walk(data?.children, 1);
  // Prefer top-level replies and points so noise deep in off-topic threads is lower.
  flat.sort((a, b) => (a._depth - b._depth) || (b.likes - a.likes));
  return flat.slice(0, 35).map(({ _depth, ...r }) => r);
}

async function fetchV2exComments(post, signal) {
  const topicId = String(post.id).split(":")[1] || String(post.url || "").match(/topics?\/(\d+)/i)?.[1];
  if (!topicId) return [];
  const list = await httpJson(`https://www.v2ex.com/api/replies/show.json?topic_id=${topicId}&page=1`, { proxy: true, timeoutMs: 15000, signal });
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r?.member?.username && r.member.username !== post.author).slice(0, 30).map((r, i) => ({
    id: String(r.id || i),
    author: r.member.username,
    content: decodeHtmlEntities(r.content || "").slice(0, 1800),
    likes: Math.max(0, Number(r.thanks || 0) || 0),
    created_at: r.created ? new Date(Number(r.created) * 1000).toISOString() : null,
    url: `${String(post.url || `https://www.v2ex.com/t/${topicId}`).replace(/#.*$/, "")}#reply${i + 1}`,
  }));
}

async function fetchGithubIssueComments(post, signal) {
  const m = String(post.url || "").match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/i);
  if (!m) return [];
  const headers = { accept: "application/vnd.github+json", "user-agent": "skills-catch/1.0" };
  let token = "";
  try {
    const { getGithubToken } = await import("./github.mjs");
    token = getGithubToken();
  } catch {}
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await httpRequest(`https://api.github.com/repos/${m[1]}/issues/${m[2]}/comments?per_page=25`, {
    proxy: true, timeoutMs: 12000, signal, headers,
  });
  if (!res.ok) { res.body?.cancel?.(); throw new Error(`GitHub comments HTTP ${res.status}`); }
  const arr = await res.json();
  if (!Array.isArray(arr)) return [];
  return arr.filter((c) => c?.user?.login && c.user.login !== post.author).slice(0, 15).map((c) => ({
    id: String(c.id || ""),
    author: c.user.login,
    content: String(c.body || "").slice(0, 1800),
    likes: Math.max(0, Number(c.reactions?.total_count || 0) || 0),
    created_at: c.created_at || null,
    url: c.html_url || post.url,
  }));
}

const FETCHERS = { hackernews: fetchHnComments, v2ex: fetchV2exComments, github: fetchGithubIssueComments };

function getSyncState() {
  try { return JSON.parse(db.prepare("SELECT value FROM meta_kv WHERE key = 'comment_sync_state'").get()?.value || "{}"); } catch { return {}; }
}

function setSyncState(state) {
  db.prepare(`
    INSERT INTO meta_kv (key, value) VALUES ('comment_sync_state', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify(state).slice(0, 4000));
}

// Pull real comments for posts linked to skills that have no comments stored yet.
// Cooldown is recorded in meta_kv even when 0 comments exist, so posts without
// replies are never re-polled on every run.
export async function syncSkillPostComments({ limit = 25, signal = null, logger = () => {} } = {}) {
  const state = getSyncState();
  const now = new Date().toISOString();
  const cutoffMs = Date.now() - 12 * 3600_000;
  const candidates = db.prepare(`
    SELECT p.id, p.platform, p.url, p.title, p.author, p.comments
    FROM posts p
    WHERE p.processed = 1
      AND (p.platform IN ('hackernews', 'v2ex') OR (p.platform = 'github' AND p.id LIKE 'ghissue:%'))
      AND COALESCE(p.comments, 0) >= 1
      AND (
        EXISTS (SELECT 1 FROM mentions m WHERE m.post_id = p.id)
        OR EXISTS (SELECT 1 FROM repo_mentions rm WHERE rm.post_id = p.id)
      )
      AND NOT EXISTS (SELECT 1 FROM post_replies r WHERE r.post_id = p.id)
    ORDER BY COALESCE(p.comments, 0) DESC, COALESCE(p.likes, p.score, 0) DESC
    LIMIT ?
  `).all(Math.max(limit * 4, limit));
  const picked = candidates.filter((p) => {
    const ts = Date.parse(state[p.id] || "");
    return !Number.isFinite(ts) || ts < cutoffMs;
  }).slice(0, limit);

  let fetched = 0;
  let commentsAdded = 0;
  let postsWithComments = 0;
  const nextState = { ...state };
  for (const p of picked) {
    if (signal?.aborted) break;
    nextState[p.id] = now;
    const fetcher = FETCHERS[p.platform];
    if (!fetcher) continue;
    try {
      const list = await fetcher(p, signal);
      fetched++;
      if (list?.length) {
        const n = upsertPostReplies(p.id, list, { replace: true });
        if (n > 0) { commentsAdded += n; postsWithComments++; }
      }
    } catch (e) {
      if (signal?.aborted || e?.code === "ABORT_ERR") break;
      logger(`Comment sync failed for ${p.id}: ${String(e.message || e).slice(0, 100)}`);
    }
    await sleep(250, signal);
  }
  const entries = Object.entries(nextState).sort((a, b) => b[1].localeCompare(a[1])).slice(0, 1500);
  setSyncState(Object.fromEntries(entries));
  return { checked: picked.length, fetched, postsWithComments, commentsAdded };
}

export { getPostReplies };
