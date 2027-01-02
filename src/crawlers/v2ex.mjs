import { httpJson, sleep } from "../env.mjs";
import { SourceRequestTracker, isAbortError } from "./common.mjs";

const SOV2EX_QUERIES = ["SKILL.md", "claude skill", "claude code skill", "agent skills", "skills 推荐"];
const V2EX_NODES = ["claude", "ai", "programmer", "opensource"];

export async function crawlV2ex(signal, onLog = () => {}) {
  const topics = new Map();
  const tracker = new SourceRequestTracker("v2ex");

  for (const q of SOV2EX_QUERIES) {
    if (signal?.aborted) break;
    try {
      const data = await httpJson(`https://www.sov2ex.com/api/search?q=${encodeURIComponent(q)}&size=40&sort=created`, { proxy: false, timeoutMs: 15000, signal });
      tracker.ok();
      const list = Array.isArray(data.hits) ? data.hits : (data.hits?.hits || []);
      for (const hit of list) {
        const s = hit._source || hit;
        if (!s || !s.id) continue;
        const content = String(s.content || "");
        if (!/skill/i.test(`${s.title || ""} ${content}`)) continue;
        if (!content.includes("github.com") && !/SKILL\.md/i.test(content)) continue;
        topics.set(Number(s.id), {
          id: `v2ex:${s.id}`,
          topicId: Number(s.id),
          platform: "v2ex",
          title: String(s.title || "").replace(/<[^>]+>/g, "").slice(0, 250),
          url: `https://www.v2ex.com/t/${s.id}`,
          author: s.member || "",
          content: `${s.title || ""}\n\n${content}`.slice(0, 16000),
          score: Number(s.replies || 0),
          comments: Number(s.replies || 0),
          created_at: s.created ? new Date(s.created + "Z").toISOString() : null,
        });
      }
      onLog(`V2EX search "${q}": cumulative ${topics.size} topics`);
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`V2EX search error "${q}": ${e.message}`);
    }
    await sleep(600, signal);
  }

  for (const node of V2EX_NODES) {
    if (signal?.aborted) break;
    try {
      const list = await httpJson(`https://www.v2ex.com/api/topics/show.json?node_name=${encodeURIComponent(node)}`, { proxy: true, timeoutMs: 15000, signal });
      tracker.ok();
      if (!Array.isArray(list)) continue;
      for (const t of list) {
        const content = t.content || "";
        if (!/skill/i.test(`${t.title} ${content}`)) continue;
        if (topics.has(Number(t.id))) continue;
        topics.set(Number(t.id), {
          id: `v2ex:${t.id}`,
          topicId: Number(t.id),
          platform: "v2ex",
          title: t.title || "",
          url: t.url || `https://www.v2ex.com/t/${t.id}`,
          author: t.member?.username || "",
          content: `${t.title || ""}\n\n${content}`.slice(0, 16000),
          score: Number(t.replies || 0),
          comments: Number(t.replies || 0),
          created_at: t.created ? new Date(Number(t.created) * 1000).toISOString() : null,
        });
      }
    } catch (e) {
      tracker.fail(e);
      if (isAbortError(e, signal)) throw e;
      onLog(`V2EX node "${node}" failed: ${String(e.message || e).slice(0, 120)}`);
    }
    await sleep(500, signal);
  }

  const list = [...topics.values()].slice(0, 70);
  let cursor = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (cursor < list.length && !signal?.aborted) {
      const item = list[cursor++];
      try {
        const replies = await httpJson(`https://www.v2ex.com/api/replies/show.json?topic_id=${item.topicId}&page=1`, { proxy: true, timeoutMs: 12000, signal });
        tracker.ok();
        if (Array.isArray(replies) && replies.length) {
          item.replies = replies.slice(0, 30).map((r, idx) => ({
            id: String(r.id || idx),
            author: r.member?.username || "",
            content: r.content || r.content_rendered || "",
            likes: Number(r.thanks || 0) || 0,
            created_at: r.created ? new Date(Number(r.created) * 1000).toISOString() : null,
          }));
        }
      } catch (e) {
        tracker.fail(e);
        if (isAbortError(e, signal)) throw e;
        onLog(`V2EX replies failed topic ${item.topicId}: ${String(e.message || e).slice(0, 100)}`);
      }
      delete item.topicId;
      await sleep(300, signal);
    }
  }));

  if (signal?.aborted) return [];
  tracker.throwIfAllFailed();
  onLog(`V2EX finished: ${list.length} relevant topics`);
  return list;
}
