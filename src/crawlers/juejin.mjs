import { httpJson, httpText, sleep } from "../env.mjs";
import { isAbortError, SourceRequestTracker } from "./common.mjs";

const KEYWORDS = ["claude skill", "SKILL.md", "claude code 技能", "agent skills"];

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function crawlJuejin(signal, onLog = () => {}) {
  const found = new Map();
  const tracker = new SourceRequestTracker("juejin");

  for (const kw of KEYWORDS) {
    if (signal?.aborted) break;
    try {
      const res = await httpJson("https://api.juejin.cn/search_api/v1/search?aid=2608&uuid=0", {
        proxy: false,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key_word: kw, id_type: 0, cursor: "0", limit: 20, search_type: 0 }),
        timeoutMs: 15000, signal,
      });
      tracker.ok();
      for (const item of res.data || []) {
        const info = item.result_model?.article_info || item.result_model || {};
        const id = String(info.article_id || "");
        if (!id || found.has(id)) continue;
        found.set(id, {
          id: `juejin:${id}`,
          platform: "juejin",
          title: String(info.title || "").slice(0, 250),
          url: `https://juejin.cn/post/${id}`,
          author: item.result_model?.author_user_info?.user_name || "",
          content: `${info.title || ""}\n${info.brief_content || ""}`,
          score: Number(info.digg_count || 0) + Number(info.comment_count || 0),
          likes: Number(info.digg_count || 0),
          comments: Number(info.comment_count || 0),
          created_at: info.ctime ? new Date(Number(info.ctime) * 1000).toISOString() : null,
        });
      }
      onLog(`Juejin search "${kw}": cumulative ${found.size} articles`);
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`Juejin search error "${kw}": ${e.message}`);
    }
    await sleep(700, signal);
  }

  const candidates = [...found.values()].filter((p) => /skill/i.test(p.title + p.content)).slice(0, 32);
  const out = [];
  for (const p of candidates) {
    if (signal?.aborted) break;
    try {
      const html = await httpText(p.url, { proxy: false, timeoutMs: 15000, signal });
      tracker.ok();
      const m = html.match(/<article[^>]*>([\s\S]*?)<\/article>/) || html.match(/id="article_root"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/);
      const body = m ? htmlToText(m[1]) : htmlToText(p.content);
      const hrefs = [...html.matchAll(/href="(https?:\/\/github\.com\/[^"]+)"/g)].map((x) => x[1].replace(/&amp;.*/g, ""));
      const full = `${p.title}\n\n${body}\n${[...new Set(hrefs)].slice(0, 30).join("\n")}`.slice(0, 22000);
      p.content = full;
      if (full.includes("github.com") || /SKILL\.md/i.test(full)) out.push(p);
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`Juejin detail error ${p.url}: ${e.message}`);
    }
    await sleep(450, signal);
  }

  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  onLog(`Juejin finished: ${out.length} articles with skill/GitHub content${tracker.summary() ? " (failures: " + tracker.summary() + ")" : ""}`);
  return out;
}
