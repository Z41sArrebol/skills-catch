import db, { rowToSkill } from "./db.mjs";
import { CATEGORIES, CATEGORY_MAP, CATEGORY_KEYS } from "./categories.mjs";
import { chatJson } from "./kimi.mjs";

const STOP_WORDS = new Set([
  "的", "了", "和", "与", "或", "我", "想", "要", "一个", "一些", "帮我", "能够", "可以", "有没有", "什么", "怎么",
  "the", "a", "an", "to", "for", "and", "or", "of", "in", "on", "with", "my", "i", "want", "need", "help", "me", "find",
]);

function tokenize(text) {
  const tokens = new Set();
  const lower = (text || "").toLowerCase();
  for (const m of lower.matchAll(/[a-z][a-z0-9+_.-]{1,}/g)) {
    if (!STOP_WORDS.has(m[0])) tokens.add(m[0]);
  }
  for (const seg of lower.split(/[^一-龥]+/)) {
    if (!seg) continue;
    if (seg.length <= 4 && !STOP_WORDS.has(seg)) tokens.add(seg);
    for (let i = 0; i < seg.length - 1; i++) {
      const gram = seg.slice(i, i + 2);
      if (!STOP_WORDS.has(gram)) tokens.add(gram);
    }
    for (let i = 0; i < seg.length - 2; i++) tokens.add(seg.slice(i, i + 3));
  }
  return [...tokens].filter((t) => !/[的了和与或是把被在]/.test(t) && !STOP_WORDS.has(t)).slice(0, 40);
}

function expandTokens(query, keywords) {
  const dict = [
    ["pdf", "pdf", "pypdf", "pdfplumber", "fitz"], ["表格", "table", "spreadsheet", "xlsx", "excel"], ["excel", "xlsx", "spreadsheet"],
    ["ppt", "pptx", "幻灯片", "演示文稿", "slides"], ["幻灯片", "ppt", "pptx", "slides"], ["演示", "ppt", "slides"],
    ["word", "docx", "文档"], ["翻译", "translate", "translation", "本地化"], ["代码", "code", "编程"], ["审查", "review", "audit"],
    ["安全", "security", "漏洞", "vulnerability"], ["测试", "test", "testing", "qa"], ["网页", "web", "浏览器", "browser"],
    ["前端", "frontend", "react", "ui", "css"], ["设计", "design", "ui"], ["图片", "image", "绘图", "绘画"], ["图像", "image"],
    ["视频", "video", "ffmpeg"], ["音频", "audio", "语音", "tts"], ["论文", "paper", "academic", "文献"], ["研究", "research", "调研"],
    ["搜索", "search", "检索"], ["爬虫", "scrape", "scraper", "crawl", "抓取"], ["数据", "data", "分析", "analysis"],
    ["图表", "chart", "visualization", "可视化"], ["文案", "copywriting", "写作"], ["邮件", "email", "mail"],
    ["git", "commit", "分支"], ["面试", "interview"], ["数学", "math"], ["写作", "writing"],
    ["obsidian", "笔记", "note"], ["笔记", "note", "markdown", "obsidian"], ["seo", "搜索排名"],
  ];
  const set = new Set([...tokenize(query), ...keywords.flatMap((k) => tokenize(k))]);
  const all = [...set];
  for (const [trigger, ...syns] of dict) {
    if (all.some((t) => t.includes(trigger) || trigger.includes(t))) {
      for (const s of syns) set.add(s.toLowerCase());
    }
  }
  return [...set].filter((t) => t.length >= 2 && !/[的了和与或是把被在]/.test(t)).slice(0, 60);
}

function keywordScoreSkill(row, tokens, categoryHint) {
  const name = row.name.toLowerCase();
  const summary = row.summary.toLowerCase();
  const tags = JSON.parse(row.tags || "[]").join(" ").toLowerCase();
  const needs = JSON.parse(row.needs || "[]").join(" ").toLowerCase();
  const md = (row.skill_md || "").slice(0, 6000).toLowerCase();
  let score = 0;
  const matchedTokens = [];
  for (const t of tokens) {
    let hit = 0;
    if (name.includes(t)) hit += 12;
    if (tags.includes(t)) hit += 8;
    if (needs.includes(t)) hit += 7;
    if (summary.includes(t)) hit += 6;
    if (!hit && md.includes(t)) hit += 1.5;
    if (hit) {
      score += hit;
      matchedTokens.push(t);
    }
  }
  if (categoryHint && row.category === categoryHint) score += 18;
  score += Math.min(15, Math.log10((row.stars || 0) + 1) * 6);
  return { score, matchedTokens };
}

export async function naturalSearch(query, options = {}) {
  const q = String(query || "").trim().slice(0, 300);
  if (!q) return { items: [], queryInfo: {}, mode: "empty" };

  let queryInfo = { keywords: [], category: null };
  let mode = "ai";
  try {
    const parsed = await Promise.race([
      chatJson(
        `用户想找 SKILL.md 技能包。解析用户的需求，输出 JSON：
{"category":"分类key或null","keywords":["用于检索的核心关键词，中英文都要有，3-8个"]}
分类只能是：${CATEGORIES.map((c) => `${c.key}(${c.label})`).join("、")}。如果没有明确对应分类则 category 为 null。`,
        `用户需求：${q}`,
        { maxTokens: 300, temperature: 0.1, timeoutMs: 18000 }
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error("query parse timeout")), 19000)),
    ]);
    if (Array.isArray(parsed.keywords)) queryInfo.keywords = parsed.keywords.map(String).slice(0, 8);
    if (CATEGORY_KEYS.includes(parsed.category)) queryInfo.category = parsed.category;
  } catch {
    mode = "keyword";
  }

  const tokens = expandTokens(q, queryInfo.keywords);
  const rows = db.prepare("SELECT * FROM skills WHERE duplicate_of IS NULL").all();
  const WEAK_TOKENS = new Set(["提取", "制作", "处理", "生成", "帮我", "一个", "自动", "进行", "需要", "文件", "文档", "内容", "信息"]);
  const strongTokens = new Set(tokens.filter((t) => !WEAK_TOKENS.has(t) && (t.length >= 3 || /^[a-z]+$/.test(t) || /^[一-龥]{2,}$/.test(t))));
  const scored = rows.map((row) => ({ row, ...keywordScoreSkill(row, tokens, queryInfo.category) }))
    .filter((x) => {
      if (x.matchedTokens.some((t) => strongTokens.has(t))) return true;
      return false;
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 20);

  const mentionsStmt = db.prepare("SELECT COUNT(*) AS c FROM mentions WHERE skill_id = ?");
  const platformStmt = db.prepare("SELECT DISTINCT p.platform FROM mentions m JOIN posts p ON p.id = m.post_id WHERE m.skill_id = ?");

  if (!scored.length) return { items: [], queryInfo, mode };

  if (mode === "keyword" && !options.forceRerank) {
    return {
      mode: "keyword",
      queryInfo,
      items: scored.slice(0, 18).map((s) => formatResult(s.row, `命中关键词：${s.matchedTokens.slice(0, 3).join("、")}`, s.score, mentionsStmt, platformStmt)),
    };
  }

  let rerankErr = null;
  try {
    const candidates = scored.map((s, i) => ({
      id: s.row.id,
      name: s.row.name,
      summary: s.row.summary,
      needs: JSON.parse(s.row.needs || "[]").slice(0, 2),
    }));
    const res = await Promise.race([
      chatJson(
        `根据用户需求，从候选 SKILL.md 技能里挑选最匹配的（最多 12 个），按匹配度从高到低排序。
要求：
1. 确实能解决问题才选，绝不硬塞不相关技能。
2. reason 用一句具体的中文（20-40 字）说明该技能哪个能力满足用户需求。
3. 输出 {"picks":[{"id":"技能id","reason":"..."}]}。`,
        `用户需求：${q}\n\n候选技能：\n${JSON.stringify(candidates)}`,
        { maxTokens: 1800, timeoutMs: 22000 }
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error("rerank timeout")), 23000)),
    ]);
    const byId = new Map(scored.map((s) => [s.row.id, s]));
    const picked = [];
    const repoCounts = new Map();
    for (const p of Array.isArray(res.picks) ? res.picks : []) {
      const found = byId.get(p.id);
      if (!found) continue;
      const cnt = repoCounts.get(found.row.repo) || 0;
      if (cnt >= 2 && picked.length >= 3) continue;
      repoCounts.set(found.row.repo, cnt + 1);
      picked.push(formatResult(found.row, String(p.reason || "").slice(0, 90), found.score, mentionsStmt, platformStmt));
    }
    return { items: picked, queryInfo, mode: "ai" };
  } catch (e) {
    rerankErr = e.message;
    return {
      mode: "keyword",
      queryInfo,
      error: rerankErr,
      items: scored.slice(0, 12).map((s) => formatResult(s.row, `命中关键词：${s.matchedTokens.slice(0, 3).join("、")}`, s.score, mentionsStmt, platformStmt)),
    };
  }
}

function formatResult(row, reason, score, mentionsStmt, platformStmt) {
  return {
    ...rowToSkill(row, {
      mentionsCount: mentionsStmt.get(row.id)?.c || 0,
      platforms: platformStmt.all(row.id).map((r) => r.platform),
      reason,
      matchScore: Math.round(score),
    }),
  };
}
