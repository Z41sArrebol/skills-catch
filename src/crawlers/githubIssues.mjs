import { httpJson, sleep } from "../env.mjs";
import { getGithubToken, ghFetch, extractGithubUrls } from "../github.mjs";
import { SourceRequestTracker, isAbortError, isBotAuthor } from "./common.mjs";

const QUERIES = [
  '"SKILL.md" in:title,body type:issue',
  '"claude skills" "SKILL.md" type:issue',
  '"agent skills" "SKILL.md" type:issue',
  '"skills add" in:body type:issue',
];

function looksLikeDevTaskTitle(title) {
  const t = String(title || "").trim();
  return /^(?:feat|fix|chore|refactor|test|tests|docs|style|perf|build|ci|revert|wip|bugfix|deps|ci\(.*\))(?:\([^)]*\))?\s*[!:]/.test(t)
    || /^\[?\s*(?:bug|fix|feature|feature\s+request|fr|enhancement|tracking|chore|rfc|proposal)\s*\]?\s*[:\-]/i.test(t);
}

function isSkillPromotionPost(title, body, selfRepo) {
  if (looksLikeDevTaskTitle(title)) return false;
  if (/^(?:let\s+the\s+owner|show\s+the\s+|six\s+rules|the\s+housekeeping)\b/i.test(String(title || "").trim()) && !/skill/i.test(title)) return false;
  const ghLinks = extractGithubUrls(`${title}\n${body}`).filter((l) => l.repo.toLowerCase() !== String(selfRepo || "").toLowerCase());
  if (!ghLinks.length && !/skills\s+add/i.test(body)) return false;
  const titleHasSkill = /skill/i.test(title || "");
  const bodyHasInstallOrSub = /skills\s+add|github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:tree|blob)\//i.test(body || "");
  return titleHasSkill || bodyHasInstallOrSub;
}

export async function crawlGithubIssues(signal, onLog = () => {}, _srcCtx = {}, deps = {}) {
  const gh = deps.ghFetch || ghFetch;
  const sleepFn = deps.sleep || sleep;
  const httpJsonFn = deps.httpJson || httpJson;
  const posts = new Map();
  const tracker = new SourceRequestTracker("github-issues");
  let botSkipped = 0;
  const minCreated = new Date(Date.now() - 150 * 86400_000).toISOString().slice(0, 10);
  for (const q of QUERIES) {
    if (signal?.aborted) break;
    const headers = { accept: "application/vnd.github+json" };
    const token = getGithubToken();
    if (token) headers.authorization = `Bearer ${token}`;
    const url = `https://api.github.com/search/issues?q=${encodeURIComponent(`${q} created:>${minCreated}`)}&sort=updated&per_page=30`;
    try {
      const apiRes = await gh(`/search/issues?q=${encodeURIComponent(`${q} created:>${minCreated}`)}&sort=updated&per_page=30`, false, signal);
      if (apiRes.status !== 200) throw new Error(`GitHub issue search HTTP ${apiRes.status}`);
      const data = JSON.parse(apiRes.text);
      tracker.ok();
      for (const item of data.items || []) {
        if (item.pull_request) continue;
        if (isBotAuthor(item.user?.login)) { botSkipped++; continue; }
        const body = item.body || "";
        const selfRepo = String(item.html_url || "").match(/github\.com\/([^/]+\/[^/]+)\/issues\//i)?.[1]?.toLowerCase();
        if (!isSkillPromotionPost(item.title, body, selfRepo)) continue;
        const id = `ghissue:${item.id}`;
        if (!posts.has(id)) {
          posts.set(id, {
            id,
            platform: "github",
            title: item.title || "",
            url: item.html_url,
            author: item.user?.login || "",
            content: `${item.title || ""}\n\n${(item.body || "").slice(0, 6000)}`,
            score: item.reactions?.total_count || item.comments || 0,
            likes: item.reactions?.total_count || 0,
            comments: item.comments || 0,
            created_at: item.created_at || null,
          });
        }
      }
      await sleepFn(1500, signal);
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`GitHub issues query failed: ${String(e.message || e).slice(0, 140)}`);
    }
  }
  const token = getGithubToken();
  if (token && !signal?.aborted) {
    const discQueries = [
      "SKILL.md skills sort:created-desc",
      "\"agent skills\" sort:created-desc",
      "claude skills github sort:created-desc",
    ];
    for (const q of discQueries) {
      if (signal?.aborted) break;
      const query = `query($q: String!) {
        search(type: DISCUSSION, query: $q, first: 30) {
          nodes {
            ... on Discussion {
              id title body url createdAt
              upvoteCount
              comments { totalCount }
              author { login }
              repository { nameWithOwner stargazerCount }
            }
          }
        }
      }`;
      try {
        const res = await httpJsonFn("https://api.github.com/graphql", {
          proxy: false,
          method: "POST",
          headers: { accept: "application/json", authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ query, variables: { q } }),
          timeoutMs: 20000,
          signal,
        });
        tracker.ok();
        for (const n of res?.data?.search?.nodes || []) {
          if (!n?.url) continue;
          if (isBotAuthor(n.author?.login)) { botSkipped++; continue; }
          const createdMs = Date.parse(n.createdAt || "");
          if (Number.isFinite(createdMs) && createdMs < Date.now() - 150 * 86400_000) continue;
          const title = String(n.title || "");
          const body = String(n.body || "").slice(0, 9000);
          const hostRepo = String(n.repository?.nameWithOwner || "").trim();
          if (!isSkillPromotionPost(title, body, hostRepo)) continue;
          let text = `${title}\n\n${body}`;
          const id = `ghdisc:${n.id}`;
          if (!posts.has(id)) {
            posts.set(id, {
              id,
              platform: "github",
              postType: "discussion",
              title: String(n.title || "").slice(0, 250),
              url: n.url,
              author: n.author?.login || "",
              content: text.slice(0, 14000),
              score: Number(n.upvoteCount || 0) + Number(n.comments?.totalCount || 0),
              likes: Number(n.upvoteCount || 0),
              comments: Number(n.comments?.totalCount || 0),
              created_at: n.createdAt || null,
            });
          }
        }
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`GitHub discussions query failed: ${String(e.message || e).slice(0, 140)}`);
      }
      await sleepFn(1200, signal);
    }
  }
  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  if (botSkipped) onLog(`GitHub issues/discussions filtered ${botSkipped} bot entries`);
  return [...posts.values()];
}
