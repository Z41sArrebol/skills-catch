import { httpText, httpJson, sleep } from "../env.mjs";

export async function crawlDevto(signal) {
  if (signal?.aborted) return [];
  const posts = new Map();
  for (const tag of ["claudecode", "claude", "aiagents"]) {
    if (signal?.aborted) break;
    try {
      const list = await httpJson(`https://dev.to/api/articles?tag=${tag}&per_page=20`, { proxy: false, timeoutMs: 15000, signal });
      for (const item of Array.isArray(list) ? list : []) {
        if (posts.has(`devto:${item.id}`)) continue;
        const title = item.title || "";
        if (!/skill/i.test(title) && tag !== "claudecode") continue;
        await sleep(350, signal);
        if (signal?.aborted) break;
        let body = item.description || "";
        try {
          const detail = await httpJson(`https://dev.to/api/articles/${item.id}`, { proxy: false, timeoutMs: 15000, signal });
          if (detail && typeof detail.body_markdown === "string") body = detail.body_markdown;
        } catch {}
        if (!body.includes("github.com") && !/SKILL\.md/i.test(body)) continue;
        posts.set(`devto:${item.id}`, {
          id: `devto:${item.id}`,
          platform: "devto",
          title,
          url: item.url,
          author: item.user?.username || "",
          content: `${title}\n\n${body.slice(0, 20000)}`,
          score: item.positive_reactions_count || 0,
          created_at: item.published_at || null,
        });
      }
    } catch {}
  }
  return [...posts.values()];
}
