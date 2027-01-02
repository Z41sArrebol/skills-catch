import { spawnSync } from "node:child_process";
import { config, httpRequest, sleep } from "./env.mjs";
import { getRepoCache, setRepoCache } from "./db.mjs";

let cachedToken = null;
let lastCodeSearchAt = 0;
let githubApiCallsTotal = 0;
let githubRateLimitedTotal = 0;
const githubRateBuckets = { core: null, search: null };

export function getGithubUsageStats() {
  return {
    apiCalls: githubApiCallsTotal,
    rateLimited: githubRateLimitedTotal,
    rateLimit: {
      core: githubRateBuckets.core ? { ...githubRateBuckets.core } : null,
      search: githubRateBuckets.search ? { ...githubRateBuckets.search } : null,
    },
  };
}

export function getGithubToken() {
  if (config.githubToken) return config.githubToken;
  if (!config.allowGitCredential) return "";
  if (cachedToken !== null) return cachedToken;
  try {
    const r = spawnSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      timeout: 5000,
    });
    const m = (r.stdout || "").match(/password=(.+)/);
    cachedToken = m ? m[1].trim() : "";
  } catch {
    cachedToken = "";
  }
  return cachedToken;
}

export function parseGithubRepoUrl(rawUrl) {
  try {
    const trimmed = String(rawUrl || "").trim();
    const withProto = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed.replace(/^github\.com\//i, "github.com/")}`;
    const u = new URL(withProto);
    if (!/(^|\.)github\.com$/i.test(u.hostname)) return null;
    const parts = u.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
    if (parts.length < 2) return null;
    const reserved = new Set(["topics", "search", "features", "marketplace", "explore", "trending", "settings", "login", "orgs", "collections", "sponsors"]);
    if (reserved.has(parts[0].toLowerCase())) return null;
    const phOwner = /^(owner|user|username|your[-_]?user(name)?|your[-_]?org|your[-_]?account|author|me)$/i;
    const phRepo = /^(repo|repository|repo[-_]?name|your[-_]?repo|project)$/i;
    const cleanRepoName = parts[1].replace(/\.git$/i, "");
    if (phOwner.test(parts[0]) && phRepo.test(cleanRepoName)) return null;
    if (!/^[A-Za-z0-9_.-]+$/.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/.test(parts[1].replace(/\.git$/i, ""))) return null;
    const repo = `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`;
    let subPath = null;
    if (parts[2] === "tree" || parts[2] === "blob") {
      const after = parts.slice(3);
      const skillIdx = after.findIndex((p) => /^skill\.md$/i.test(p));
      if (skillIdx >= 1) {
        subPath = after.slice(1, skillIdx + 1).join("/");
      } else if (skillIdx === 0) {
        subPath = "SKILL.md";
      } else if (parts[2] === "tree" && after.length > 1) {
        const dirSegs = after.slice(1);
        const last = dirSegs[dirSegs.length - 1];
        if (/\.[A-Za-z0-9]{1,6}$/.test(last)) dirSegs.pop();
        if (dirSegs.length && dirSegs.every((seg) => /^[A-Za-z0-9_.-]+$/.test(seg))) {
          subPath = dirSegs.join("/") + "/SKILL.md";
        }
      }
    }
    return { repo, subPath, cleanUrl: `https://github.com/${repo}${parts.length > 2 ? "/" + parts.slice(2).join("/") : ""}` };
  } catch {
    return null;
  }
}

export function extractGithubUrls(text) {
  if (!text) return [];
  const found = new Map();
  const rawText = String(text);
  const patterns = [
    /(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/(?:tree|blob)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)?/gi,
  ];
  for (const re of patterns) {
    for (const m of rawText.matchAll(re)) {
      const after = rawText.slice(m.index + m[0].length, m.index + m[0].length + 3);
      if (after.startsWith("…") || after.startsWith("...")) continue;
      if (/^\/(?:issues|pull|pulls|discussions|commit|commits|releases|actions|wiki|projects|milestones)(?:\/|$|[?#])/i.test(rawText.slice(m.index + m[0].length))) continue;
      const raw = m[0].replace(/&amp;/g, "&").replace(/[.,;:!?]+$/, "").replace(/\/+$/, "");
      const parsed = parseGithubRepoUrl(raw);
      if (!parsed) continue;
      const key = parsed.repo.toLowerCase() + "|" + (parsed.subPath || "");
      if (!found.has(key)) {
        found.set(key, parsed);
      } else if (parsed.subPath) {
        found.set(key, parsed);
      }
    }
  }
  for (const m of rawText.matchAll(/\b(?:npx|pnpm\s+dlx|bunx)\s+(?:@?[a-z0-9@/_-]*\/)?skills\s+add\s+(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)([^\n`"']{0,120})/gi)) {
    const candidate = m[1].replace(/\.git$/, "");
    const tail = m[2] || "";
    const flag = tail.match(/(?:--skill(?:\s+|=)|-s\s+)([A-Za-z0-9_-]{2,80})/i)?.[1];
    const cleanFlag = flag && !/^(?:skill|skills)$/i.test(flag) ? flag : null;
    const subPath = cleanFlag ? `${cleanFlag}/SKILL.md` : null;
    const parsed = parseGithubRepoUrl(`https://github.com/${candidate}`);
    if (parsed) found.set(parsed.repo.toLowerCase() + "|" + (subPath || ""), { ...parsed, subPath });
  }
  return [...found.values()].filter((p) => !/\/(?:issues|pull|pulls|discussions|commit|commits|releases|actions|wiki|projects|milestones)\b/i.test(p.cleanUrl || ""));
}

export function referencesRepo(text, repoLow) {
  const target = String(repoLow || "").toLowerCase();
  return extractGithubUrls(text).some((r) => r.repo.toLowerCase() === target);
}

export async function ghFetch(endpoint, raw = false, signal) {
  githubApiCallsTotal++;
  const token = getGithubToken();
  const headers = {
    accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (signal?.aborted) throw Object.assign(new Error("GitHub request aborted"), { code: "ABORTED" });
  let res;
  try {
    res = await httpRequest(`https://api.github.com${endpoint}`, { proxy: false, headers, timeoutMs: 14000, signal });
  } catch (e) {
    if (signal?.aborted || e.code === "ABORTED" || e.name === "AbortError") throw Object.assign(e, { code: "ABORTED" });
    res = await httpRequest(`https://api.github.com${endpoint}`, { proxy: true, headers, timeoutMs: 18000, signal });
  }
  const text = await res.text();
  if (res.status === 429 || (res.status === 403 && /rate limit/i.test(text.slice(0, 500)))) githubRateLimitedTotal++;
  const remaining = Number(res.headers.get("x-ratelimit-remaining"));
  if (Number.isFinite(remaining) && res.headers.get("x-ratelimit-remaining") !== null) {
    const resource = String(res.headers.get("x-ratelimit-resource") || (endpoint.startsWith("/search/") ? "search" : "core")).toLowerCase();
    const bucket = resource === "core" ? "core" : "search";
    githubRateBuckets[bucket] = {
      remaining,
      limit: Number(res.headers.get("x-ratelimit-limit")) || 0,
      reset: Number(res.headers.get("x-ratelimit-reset")) || 0,
    };
  }
  return { status: res.status, text, headers: res.headers };
}

export async function fetchRawReadme(fullName, filePath, options = {}) {
  const signal = options.signal;
  const encoded = filePath.split("/").map(encodeURIComponent).join("/");
  const urls = [
    `https://raw.githubusercontent.com/${fullName}/HEAD/${encoded}`,
    `https://raw.githubusercontent.com/${fullName}/main/${encoded}`,
    `https://raw.githubusercontent.com/${fullName}/master/${encoded}`,
  ];
  for (const u of urls) {
    if (signal?.aborted) throw Object.assign(new Error("GitHub readme fetch aborted"), { code: "ABORTED" });
    for (const proxy of [false, true]) {
      if (signal?.aborted) throw Object.assign(new Error("GitHub readme fetch aborted"), { code: "ABORTED" });
      try {
        const r = await httpRequest(u, { proxy, timeoutMs: 9000, signal });
        if (r.ok) return await r.text();
      } catch (e) {
        if (signal?.aborted || e.code === "ABORTED" || e.name === "AbortError") {
          throw Object.assign(new Error("GitHub readme fetch aborted"), { code: "ABORTED" });
        }
        options.onError?.(e, { url: u, proxy });
      }
    }
  }
  return "";
}

const IGNORE_SKILL_DIRS = /(^|\/)(node_modules|\.git|\.repos|vendor|third[_-]?party|fixtures?|test-fixtures?|__tests__|test|tests)(\/|$)/i;

function isCandidateSkillPath(p) {
  if (!/(^|\/)SKILL\.md$/.test(p)) return false;
  if (IGNORE_SKILL_DIRS.test(p)) return false;
  if (p.split("/").some((seg) => seg.endsWith(".in") || seg.endsWith(".out"))) return false;
  if (/(^|\/)(templates?|boilerplate|examples?)(\/SKILL\.md$|\/[^/]+\/SKILL\.md$)/i.test(p)) return false;
  return true;
}

export async function fetchRepoBundle(repoFullName, subPathHint = null, options = {}) {
  const repo = repoFullName.toLowerCase();
  const force = !!options.force;
  const signal = options.signal;

  const orderByHint = (paths) => {
    if (!subPathHint) return paths;
    const lowerHint = subPathHint.toLowerCase().replace(/\/skill\.md$/, "");
    const matched = [];
    const rest = [];
    for (const p of paths) {
      const lp = p.toLowerCase();
      if (lp === lowerHint + "/skill.md" || lp.startsWith(lowerHint + "/") || lp.includes("/" + lowerHint + "/")) matched.push(p);
      else rest.push(p);
    }
    return matched.length ? [...matched, ...rest] : paths;
  };

  if (!force) {
    const cached = options.cache ? options.cache.get(repo) : getRepoCache(repo);
    if (cached) {
      return { ...cached, skillPaths: orderByHint(cached.skillPaths), cached: true };
    }
  }

  const metaRes = await ghFetch(`/repos/${repo}`, false, signal);
  if (metaRes.status === 404) return null;
  if (metaRes.status !== 200) throw new Error(`GitHub repo ${repo} HTTP ${metaRes.status}`);
  const rawMeta = JSON.parse(metaRes.text);
  const meta = {
    fullName: rawMeta.full_name,
    description: rawMeta.description || "",
    stars: rawMeta.stargazers_count || 0,
    defaultBranch: rawMeta.default_branch || "main",
    pushedAt: rawMeta.pushed_at || null,
    language: rawMeta.language || "",
    archived: !!rawMeta.archived,
  };

  let skillPaths = [];
  const treeRes = await ghFetch(`/repos/${repo}/git/trees/${encodeURIComponent(meta.defaultBranch)}?recursive=1`, false, signal);
  if (treeRes.status === 200) {
    const tree = JSON.parse(treeRes.text);
    skillPaths = (tree.tree || []).filter((t) => t.type === "blob" && isCandidateSkillPath(t.path)).map((t) => t.path);
  }
  skillPaths.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));

  let readmeLinks = [];
  if (skillPaths.length <= 2 || options.readReadme) {
    const readmeRes = await ghFetch(`/repos/${repo}/readme`, true, signal);
    if (readmeRes.status === 200) {
      const ownRepo = repo.toLowerCase();
      const links = extractGithubUrls(readmeRes.text)
        .map((x) => x.repo)
        .filter((r, i, arr) => r.toLowerCase() !== ownRepo && arr.indexOf(r) === i);
      readmeLinks = links.slice(0, 40);
    }
  }

  const finalPaths = orderByHint(skillPaths);

  if (options.cache) options.cache.set(repo, meta, skillPaths, readmeLinks);
  else setRepoCache(repo, meta, skillPaths, readmeLinks);
  return { meta, skillPaths: finalPaths, allSkillPaths: skillPaths, readmeLinks, cached: false };
}

export async function fetchSkillMd(repo, branch, filePath, options = {}) {
  const encodedPath = filePath.split("/").map(encodeURIComponent).join("/");
  const res = await ghFetch(`/repos/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`, true, options.signal);
  if (res.status !== 200) return "";
  return res.text.slice(0, 60000);
}

export async function fetchRepoBundleExtended(repoFullName, options = {}) {
  const signal = options.signal;
  const metaRes = await ghFetch(`/repos/${repoFullName}`, false, signal);
  if (metaRes.status === 404) return { status: 404, reachable: false };
  if (metaRes.status !== 200) return { status: metaRes.status, reachable: false, error: `HTTP ${metaRes.status}` };
  const raw = JSON.parse(metaRes.text);
  const defaultBranch = raw.default_branch || "main";

  const [branchRes, treeRes, licenseRes] = await Promise.all([
    ghFetch(`/repos/${repoFullName}/branches/${encodeURIComponent(defaultBranch)}`, false, signal),
    ghFetch(`/repos/${repoFullName}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`, false, signal),
    ghFetch(`/repos/${repoFullName}/license`, false, signal),
  ]);
  const commitSha = branchRes.status === 200 ? (JSON.parse(branchRes.text)?.commit?.sha || null) : null;
  const commitDate = branchRes.status === 200 ? (JSON.parse(branchRes.text)?.commit?.commit?.committer?.date || null) : null;

  let treePaths = [];
  let treeTruncated = false;
  if (treeRes.status === 200) {
    const t = JSON.parse(treeRes.text);
    treePaths = (t.tree || []).filter((x) => x.type === "blob").map((x) => ({ path: x.path, size: x.size || 0 }));
    treeTruncated = !!t.truncated;
  }
  const skillPaths = treePaths.filter((t) => isCandidateSkillPath(t.path)).map((t) => t.path);
  skillPaths.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));

  let licenseSpdx = raw.license?.spdx_id && raw.license.spdx_id !== "NOASSERTION" ? raw.license.spdx_id : "";
  let licenseUrl = raw.license?.url || null;
  let licensePath = "";
  if (!licenseSpdx && licenseRes.status === 200) {
    try {
      const lj = JSON.parse(licenseRes.text);
      // lj.name on GitHub's license endpoint is the filename (e.g. "LICENSE.md"), not an SPDX id.
      licenseSpdx = lj.license?.spdx_id && lj.license.spdx_id !== "NOASSERTION" ? lj.license.spdx_id : "";
      licensePath = lj.path || "";
      licenseUrl = lj.html_url || licenseUrl;
    } catch {}
  }
  if (!licensePath) {
    const cand = treePaths.find((t) => /^(?:LICENSE|LICENCE|COPYING)(?:\.(?:md|txt|rst))?$/i.test(t.path));
    if (cand) licensePath = cand.path;
  }

  const meta = {
    fullName: raw.full_name || repoFullName,
    description: raw.description || "",
    stars: raw.stargazers_count || 0,
    defaultBranch,
    pushedAt: raw.pushed_at || null,
    createdAt: raw.created_at || null,
    language: raw.language || "",
    archived: !!raw.archived,
    fork: !!raw.fork,
    owner: raw.owner?.login || String(repoFullName).split("/")[0],
    htmlUrl: raw.html_url || `https://github.com/${repoFullName}`,
    licenseSpdx,
    licensePath,
    licenseUrl,
    commitSha,
    commitDate,
    treeTruncated,
  };
  return {
    status: 200, reachable: true, meta, skillPaths, treePaths,
    fetchFileText: async (filePath) => {
      if (!filePath) return "";
      const encoded = filePath.split("/").map(encodeURIComponent).join("/");
      const r = await ghFetch(`/repos/${repoFullName}/contents/${encoded}?ref=${encodeURIComponent(commitSha || defaultBranch)}`, true, signal);
      return r.status === 200 ? r.text.slice(0, 120000) : "";
    },
  };
}

export async function searchSkillCode(filenameQuery = "filename:SKILL.md", perPage = 60, options = {}) {
  const since = Date.now() - lastCodeSearchAt;
  if (since < 2400) await sleep(2400 - since, options.signal);
  if (options.signal?.aborted) throw Object.assign(new Error("Code search aborted"), { code: "ABORTED" });
  lastCodeSearchAt = Date.now();
  const res = await ghFetch(`/search/code?q=${encodeURIComponent(filenameQuery)}&per_page=${perPage}`, false, options.signal);
  if (res.status !== 200) throw new Error(`Code search HTTP ${res.status}`);
  const data = JSON.parse(res.text);
  const repos = new Map();
  for (const item of data.items || []) {
    if (!isCandidateSkillPath(item.path)) continue;
    const full = item.repository.full_name;
    if (!repos.has(full)) repos.set(full, { repo: full, paths: [], stars: item.repository.stargazers_count || 0 });
    repos.get(full).paths.push(item.path);
  }
  return [...repos.values()];
}
