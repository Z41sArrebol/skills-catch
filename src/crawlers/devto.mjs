import { httpJson, sleep } from "../env.mjs";
import { SourceRequestTracker, isAbortError } from "./common.mjs";

export async function crawlDevto(signal, onLog = () => {}) {
  if (signal?.aborted) return [];
  const posts = new Map();
  const tracker = new SourceRequestTracker("devto");
  for (const tag of ["claudecode", "claude", "aiagents"]) {
    if (signal?.aborted) break;
    try {
      const list = await httpJson(`https://dev.to/api/articles?tag=${tag}&per_page=20`, { proxy: false, timeoutMs: 15000, signal });
      tracker.ok();
      let detailReads = 0;
      for (const item of Array.isArray(list) ? list : []) {
        if (signal?.aborted) break;
        if (posts.has(`devto:${item.id}`)) continue;
        const title = item.title || "";
        const desc = item.description || "";
        const pubMs = Date.parse(item.published_at || "");
        if (Number.isFinite(pubMs) && pubMs < Date.now() - 90 * 86400_000) continue;
        if (!/skill|SKILL\.md/i.test(`${title} ${desc}`)) continue;
        await sleep(350, signal);
        if (signal?.aborted) break;
        let body = item.description || "";
        if (detailReads >= 14) continue;
        detailReads++;
        try {
          const detail = await httpJson(`https://dev.to/api/articles/${item.id}`, { proxy: false, timeoutMs: 15000, signal });
          tracker.ok();
          if (detail && typeof detail.body_markdown === "string") body = detail.body_markdown;
        } catch (e) {
          tracker.fail(e);
          if (isAbortError(e, signal)) throw e;
          onLog(`dev.to detail skipped [article ${item.id}] ${String(e.message || e).slice(0, 100)}`);
        }
        if (!body.includes("github.com") && !/SKILL\.md/i.test(body) && !/skills\s+add/i.test(body)) continue;
        posts.set(`devto:${item.id}`, {
          id: `devto:${item.id}`,
          platform: "devto",
          title,
          url: item.url,
          author: item.user?.username || "",
          content: `${title}\n\n${body.slice(0, 20000)}`,
          score: item.positive_reactions_count || 0,
          likes: item.positive_reactions_count || 0,
          comments: item.comments_count ?? null,
          created_at: item.published_at || null,
        });
      }
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`dev.to tag "${tag}" failed: ${String(e.message || e).slice(0, 140)}`);
    }
  }
  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  return [...posts.values()];
}
