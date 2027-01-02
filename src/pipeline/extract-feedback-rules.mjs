import { sanitizeFeedbackEntries } from "../db/feedback.mjs";

export const FEEDBACK_EXTRACT_RULES = `7. 同时提取帖子正文或评论区中针对候选仓库/技能的真实使用评价 feedback 数组：
   - stance 只能是 "recommend"（明确推荐/好用）、"caveat"（踩坑/批评/报错/不好用，或褒贬参半但指出具体缺点）或 "neutral"（客观描述使用场景/限制，无明确褒贬）；纯提问（"求链接""怎么用"）不要放进 feedback。
   - relation 只能填 "self_promo"（发帖人自己就是作者：如"我开源了/我做了/I built"）或 "third_party"（其他人评价或使用体验）。
   - quote 必须是从「帖子标题/正文」或「评论区」逐字复制的一段连续原文（8~200 字），严禁改写、翻译或编造，不要包含"评论 #1"这类前缀标记。
   - skill_hint：若明确点名了候选仓库的某个具体技能名则填该名称，否则填空字符串。
   - scenario（不超过 30 字中文：好评点/使用场景）与 caveat（不超过 30 字中文：具体坑点/限制），没有则留空。`;

export function buildReplyPromptLines(replies = []) {
  if (!replies.length) return "";
  return "\n\n单独抓取的评论列表：\n" + replies.slice(0, 20).map((r, i) => `[评论 #${i + 1} | 作者 ${r.author || "未知"} | 赞 ${Number(r.likes || 0)}] ${String(r.content || "").slice(0, 800)}`).join("\n");
}

export function normalizeExtractedFeedback(rawList, post, replies, allowedRepos, skillHintLookup = null) {
  const byPair = new Map();
  const mapped = [];
  for (const it of Array.isArray(rawList) ? rawList : []) {
    if (!it || typeof it !== "object") continue;
    let repo = String(it.repo || "").toLowerCase().trim();
    if (!allowedRepos.has(repo) && !repo.includes("/")) {
      const hits = [...allowedRepos].filter((r) => r.split("/")[1] === repo);
      if (hits.length === 1) repo = hits[0];
    }
    if (!allowedRepos.has(repo)) continue;
    mapped.push({ ...it, repo });
    byPair.set(`${repo}|${String(it.quote || "").replace(/\s+/g, " ").trim()}`, it.skill_hint ? String(it.skill_hint).trim().slice(0, 80) : "");
  }
  const cleaned = sanitizeFeedbackEntries(mapped, post, replies);
  return cleaned
    .map((e) => {
      let hint = e.skill_hint || byPair.get(`${e.repo}|${e.quote}`) || "";
      if (hint && skillHintLookup) hint = skillHintLookup(e.repo, hint) || "";
      return { ...e, skill_hint: hint };
    })
    .slice(0, 20);
}
