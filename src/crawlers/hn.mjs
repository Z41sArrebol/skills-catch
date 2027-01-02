import { httpJson } from "../env.mjs";
import { SourceRequestTracker, isAbortError } from "./common.mjs";

const QUERIES = [
  { q: '"SKILL.md"', tags: "story" },
  { q: "claude skills", tags: "story" },
  { q: "agent skills SKILL.md", tags: "(story,comment)" },
  { q: "claude code skill", tags: "(story,comment)" },
];

export async function crawlHN(signal, onLog = () => {}) {
  const posts = new Map();
  const tracker = new SourceRequestTracker("hackernews");
  // Rolling 120-day window keeps discussion fresh instead of resurfacing 2024/2025 archives on every run.
  const minCreatedSec = Math.floor((Date.now() - 120 * 86400_000) / 1000);
  for (const item of QUERIES) {
    if (signal?.aborted) break;
    const { q } = item;
    try {
      const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=${encodeURIComponent(item.tags)}&numericFilters=${encodeURIComponent(`created_at_i>${minCreatedSec}`)}&hitsPerPage=50`;
      const data = await httpJson(url, { proxy: false, timeoutMs: 20000, signal });
      tracker.ok();
      for (const hit of data.hits || []) {
        const isStory = (hit._tags || []).includes("story") || !!hit.title;
        const externalUrl = typeof hit.url === "string" ? hit.url : "";
        const text = hit.comment_text || hit.story_text || "";
        const title = hit.title || hit.story_title || "";
        const decodedText = text.replace(/<[^>]+>/g, " ").replace(/&#x2F;/g, "/").replace(/&amp;/g, "&").replace(/&quot;/g, '"');
        const full = `${title}\n${isStory && externalUrl ? externalUrl + "\n" : ""}${decodedText}`;
        if (!full.includes("github.com") && !/SKILL\.md/i.test(full)) continue;
        if (isStory && externalUrl && !/github\.com|skill/i.test(externalUrl) && !/SKILL\.md|skill/i.test(full)) continue;
        posts.set(`hn:${hit.objectID}`, {
          id: `hn:${hit.objectID}`,
          platform: "hackernews",
          title: title.slice(0, 250),
          url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
          author: hit.author || "",
          content: (isStory ? full : `HN 评论（所属故事：${hit.story_title || ""}）\n${full}`).slice(0, 12000),
          score: hit.points || 0,
          likes: hit.points || 0,
          comments: hit.num_comments ?? null,
          created_at: hit.created_at || null,
          postType: isStory ? "story" : "comment",
        });
      }
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`HN query "${q}" failed: ${String(e.message || e).slice(0, 140)}`);
    }
  }
  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  return [...posts.values()];
}
