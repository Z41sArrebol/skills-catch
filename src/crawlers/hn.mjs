import { httpJson } from "../env.mjs";

const QUERIES = ["claude skills github", "SKILL.md", "agent skills claude", "claude code skill"];

export async function crawlHN(signal) {
  const posts = new Map();
  for (const q of QUERIES) {
    if (signal?.aborted) break;
    try {
      const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=(story,comment)&hitsPerPage=40`;
      const data = await httpJson(url, { proxy: false, timeoutMs: 20000, signal });
      for (const hit of data.hits || []) {
        const text = hit.comment_text || hit.story_text || "";
        const title = hit.title || hit.story_title || "";
        const full = `${title}\n${text.replace(/<[^>]+>/g, " ").replace(/&#x2F;/g, "/")}`;
        if (!full.includes("github.com") && !/SKILL\.md/i.test(full)) continue;
        posts.set(`hn:${hit.objectID}`, {
          id: `hn:${hit.objectID}`,
          platform: "hackernews",
          title: title.slice(0, 250),
          url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
          author: hit.author || "",
          content: full.slice(0, 12000),
          score: hit.points || 0,
          created_at: hit.created_at || null,
        });
      }
    } catch {}
  }
  return [...posts.values()];
}
