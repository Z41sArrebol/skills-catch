import { httpJson, sleep } from "../env.mjs";
import { getGithubToken } from "../github.mjs";

const QUERIES = [
  "topic:claude-skills",
  "topic:agent-skills",
  "claude skills SKILL.md in:readme",
  "SKILL.md in:name,description,readme",
];

export async function crawlGithubRepos(signal) {
  const posts = new Map();
  for (const q of QUERIES) {
    if (signal?.aborted) break;
    const headers = { accept: "application/vnd.github+json" };
    const token = getGithubToken();
    if (token) headers.authorization = `Bearer ${token}`;
    try {
      const data = await httpJson(
        `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=25`,
        { proxy: false, headers, timeoutMs: 20000, signal }
      );
      for (const r of data.items || []) {
        const id = `ghrepo:${r.full_name.toLowerCase()}`;
        posts.set(id, {
          id,
          platform: "github",
          title: `${r.full_name} (${r.stargazers_count} stars)`,
          url: r.html_url,
          author: r.owner?.login || "",
          content: `GitHub repo: ${r.html_url}\nTopics: ${(r.topics || []).join(", ")}\n${r.description || ""}`,
          score: r.stargazers_count || 0,
          created_at: r.created_at || null,
        });
      }
    } catch {}
    await sleep(1600, signal);
  }
  return [...posts.values()];
}
