import { sleep } from "../env.mjs";
import { ghFetch, getGithubUsageStats, fetchRawReadme, parseGithubRepoUrl } from "../github.mjs";
import { SourceRequestTracker, isAbortError } from "./common.mjs";

const CURATED_TOTAL_CAP = 280;

const STAR_TOPICS = [
  "topic:claude-skills",
  "topic:agent-skills",
  "topic:claude-skill",
  "topic:codex-skills",
  "topic:agent-skill",
  "topic:claude-code-skills",
];

const RECENT_TOPICS = [
  "topic:claude-skills",
  "topic:agent-skills",
  "topic:claude-skill",
  "topic:agent-skill",
];

export const CURATED_SKILL_LIST_REPOS = [
  "anthropics/skills",
  "anthropics/claude-plugins-official",
  "anthropics/knowledge-work-plugins",
  "openai/skills",
  "openai/plugins",
  "obra/superpowers",
  "travisvn/awesome-claude-skills",
  "ComposioHQ/awesome-claude-skills",
  "hesreallyhim/awesome-claude-code",
  "VoltAgent/awesome-agent-skills",
];

const HARDENED_SEED_REPOS = [
  "anthropics/skills",
  "anthropics/claude-plugins-official",
  "anthropics/knowledge-work-plugins",
  "openai/skills",
  "openai/plugins",
  "openai/codex",
  "obra/superpowers",
  "vercel-labs/skills",
  "vercel-labs/agent-skills",
  "googleworkspace/cli",
];

function repoToPost(r) {
  const id = `ghrepo:${String(r.full_name).toLowerCase()}`;
  return {
    id,
    platform: "github",
    postType: "repo",
    title: `${r.full_name} (${r.stargazers_count} stars)`,
    url: r.html_url || `https://github.com/${r.full_name}`,
    author: r.owner?.login || "",
    content: `GitHub repo: ${r.html_url || `https://github.com/${r.full_name}`}\nTopics: ${(r.topics || []).join(", ")}\n${r.description || ""}\nSKILL.md repository topics: ${(r.topics || []).join(" ")}`,
    score: r.stargazers_count || 0,
    stars: r.stargazers_count || 0,
    created_at: r.created_at || null,
  };
}

export function extractCuratedRepoSeeds(markdown) {
  const out = new Set();
  for (const m of String(markdown || "").matchAll(/https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/tree\/[^\s)"'<>]+)?/gi)) {
    const parsed = parseGithubRepoUrl(m[0]);
    if (!parsed) continue;
    const repo = parsed.repo.toLowerCase();
    if (/^(?:github|topics|search|features|marketplace|explore|collections|sponsors)\//.test(repo)) continue;
    if (/awesome|\.github$|github\.com\/github/i.test(repo)) continue;
    out.add(repo);
    if (out.size >= 150) break;
  }
  return [...out];
}

function isGithubSearchLowBudget(stats) {
  const bucket = stats?.rateLimit?.search;
  if (!bucket || bucket.remaining === null || !Number.isFinite(bucket.remaining)) return false;
  if (bucket.remaining >= 5) return false;
  return Number(bucket.reset || 0) * 1000 > Date.now();
}

export async function crawlGithubRepoDiscovery(signal, onLog = () => {}, srcCtx = {}, deps = {}) {
  const gh = deps.ghFetch || ghFetch;
  const fetchReadme = deps.fetchRawReadme || fetchRawReadme;
  const getStats = deps.getGithubUsageStats || getGithubUsageStats;
  const sleepFn = deps.sleep || sleep;
  const posts = new Map();
  const tracker = new SourceRequestTracker("github-repos");
  const prevCursor = srcCtx?.cursor && typeof srcCtx.cursor === "object" ? srcCtx.cursor : {};
  const prevPages = prevCursor.pages && typeof prevCursor.pages === "object" ? prevCursor.pages : {};
  const nextPages = { ...prevPages };
  const cursorOffset = Math.max(0, Number(prevCursor.cursorIndex || 0) % STAR_TOPICS.length);
  const rotatedStars = STAR_TOPICS.map((_, i) => STAR_TOPICS[(i + cursorOffset) % STAR_TOPICS.length]);
  const rotatedRecent = RECENT_TOPICS.map((_, i) => RECENT_TOPICS[(i + cursorOffset) % RECENT_TOPICS.length]);
  const recentSince = new Date(Date.now() - 14 * 86400_000).toISOString().slice(0, 10);

  const plan = [];
  for (const q of rotatedStars.slice(0, 4)) {
    const key = `stars|${q}`;
    const page = Math.max(1, Number(prevPages[key] || 1));
    plan.push({ q, sort: "stars", key, page });
  }
  for (const q of rotatedRecent.slice(0, 4)) {
    const key = `updated|${q}`;
    const page = Math.max(1, Number(prevPages[key] || 1));
    plan.push({ q: `${q} pushed:>=${recentSince}`, sort: "updated", key, page });
  }
  for (const q of ["SKILL.md claude in:name,description,readme", "SKILL.md codex in:name,description,readme"]) {
    const key = `stars|${q}`;
    const page = Math.max(1, Number(prevPages[key] || 1));
    plan.push({ q, sort: "stars", key, page });
  }

  let requests = 0;
  const maxRequests = 12;
  let starDoneCount = 0;
  let stopOffset = cursorOffset;
  for (const item of plan) {
    if (signal?.aborted || requests >= maxRequests) {
      break;
    }
    if (isGithubSearchLowBudget(getStats())) {
      onLog(`GitHub search rate budget low (<5 remaining before reset), pausing discovery early`);
      break;
    }
    if (requests > 0 && !signal?.aborted) await sleepFn(2200, signal);
    requests++;
    try {
      const endpoint = `/search/repositories?q=${encodeURIComponent(item.q)}&sort=${item.sort}&order=desc&per_page=50&page=${item.page}`;
      const res = await gh(endpoint, false, signal);
      if (res.status !== 200) throw new Error(`GitHub repo search HTTP ${res.status}`);
      const data = JSON.parse(res.text);
      tracker.ok();
      for (const r of data.items || []) {
        if (r.private || r.archived || r.fork) continue;
        const post = repoToPost(r);
        posts.set(post.id, post);
      }
      const itemsLen = (data.items || []).length;
      nextPages[item.key] = itemsLen < 50 || item.page >= 20 ? 1 : item.page + 1;
      if (item.key.startsWith("stars|topic:")) starDoneCount++;
    } catch (e) {
      tracker.fail(e);
      nextPages[item.key] = item.page;
      if (isAbortError(e, signal)) throw e;
      onLog(`GitHub repo search failed (${item.q}): ${String(e.message || e).slice(0, 120)}`);
    }
    stopOffset = (cursorOffset + Math.max(1, starDoneCount)) % STAR_TOPICS.length;
  }

  const curatedRepos = new Set(HARDENED_SEED_REPOS.map((r) => r.toLowerCase()));
  for (const listRepo of CURATED_SKILL_LIST_REPOS) {
    if (signal?.aborted) break;
    if (curatedRepos.size >= CURATED_TOTAL_CAP) break;
    try {
      const md = await fetchReadme(listRepo, "README.md", { signal });
      if (!md) continue;
      for (const repo of extractCuratedRepoSeeds(md)) {
        if (curatedRepos.size >= CURATED_TOTAL_CAP) break;
        curatedRepos.add(repo);
      }
    } catch (e) {
      if (isAbortError(e, signal)) throw e;
    }
    await sleepFn(500, signal);
  }
  for (const repo of curatedRepos) {
    const id = `ghrepo:${repo}`;
    if (!posts.has(id)) {
      posts.set(id, {
        id,
        platform: "github",
        postType: "repo",
        title: `${repo} (curated skill collection)`,
        url: `https://github.com/${repo}`,
        author: repo.split("/")[0],
        content: `GitHub repo: https://github.com/${repo}\nCurated skill collection seed`,
        score: 0,
        stars: 0,
        created_at: null,
      });
    }
  }

  const result = [...posts.values()];
  onLog(`GitHub repo discovery: ${result.length} repos (${curatedRepos.size} curated/seed)`);
  return {
    posts: result,
    cursor: { pages: nextPages, cursorIndex: stopOffset, lastRunAt: new Date().toISOString() },
    parsedTotal: result.length,
  };
}

export async function crawlGithubRepos(signal, onLog = () => {}, srcCtx = {}, deps = {}) {
  return crawlGithubRepoDiscovery(signal, onLog, srcCtx, deps);
}
