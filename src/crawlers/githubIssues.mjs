import { httpJson, sleep } from "../env.mjs";
import { getGithubToken } from "../github.mjs";
import { SourceRequestTracker, isAbortError } from "./common.mjs";

const QUERIES = [
  '"SKILL.md" in:body type:issue',
  '"claude skill" "github.com" in:body type:issue',
  '"agent skill" "SKILL.md" in:body type:issue',
  '"share my skill" claude in:title,body type:issue',
];

export async function crawlGithubIssues(signal, onLog = () => {}) {
  const posts = new Map();
  const tracker = new SourceRequestTracker("github-issues");
  for (const q of QUERIES) {
    if (signal?.aborted) break;
    const headers = { accept: "application/vnd.github+json" };
    const token = getGithubToken();
    if (token) headers.authorization = `Bearer ${token}`;
    const url = `https://api.github.com/search/issues?q=${encodeURIComponent(q)}&sort=updated&per_page=30`;
    try {
      const data = await httpJson(url, { proxy: false, headers, timeoutMs: 20000, signal });
      tracker.ok();
      for (const item of data.items || []) {
        if (item.pull_request) continue;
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
      await sleep(1500, signal);
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`GitHub issues query failed: ${String(e.message || e).slice(0, 140)}`);
    }
  }
  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  return [...posts.values()];
}
