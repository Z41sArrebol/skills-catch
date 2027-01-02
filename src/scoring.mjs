const STOP_WORDS = new Set([
  "的", "了", "和", "与", "或", "我", "想", "要", "一个", "一些", "帮我", "能够", "可以", "有没有", "什么", "怎么", "请", "能不能",
  "把", "用", "进行", "给我", "一下", "这个", "那个", "有没有",
  "the", "a", "an", "to", "for", "and", "or", "of", "in", "on", "with", "my", "i", "want", "need", "help", "me", "find", "how", "can",
  "from", "into", "that", "this", "your", "out", "use", "using", "make", "create", "extract", "convert", "的表", "里的", "的", "里面",
]);

const WEAK_TERMS = new Set([
  "提取", "制作", "处理", "生成", "帮我", "一个", "自动", "进行", "需要", "文件", "文档", "内容", "信息", "工具", "使用", "实现", "支持", "相关",
  "转换", "识别", "里的", "里面", "出成", "变成", "导出", "导入", "取成", "转成", "做成", "换为",
]);

const STOP_CHARS_CJK = /[的了和与或是把被在里内从让叫请能不能要怎么有我想要用做帮成]/;

export const SYNONYM_GROUPS = [
  ["视频", "video", "视频生成", "视频剪辑", "motion"],
  ["剪辑", "剪辑视频", "cut", "editing", "video"],
  ["字幕", "caption", "captions", "subtitle", "subtitles"],
  ["配音", "语音", "tts", "voiceover", "audio"],
  ["音频", "audio", "音乐", "music"],
  ["pdf", "pdfplumber", "pypdf"],
  ["表格", "table", "spreadsheet", "xlsx", "excel"],
  ["excel", "xlsx", "spreadsheet"],
  ["ppt", "pptx", "幻灯片", "演示文稿", "slides", "presentation"],
  ["幻灯片", "ppt", "pptx", "slides"],
  ["word", "docx"],
  ["翻译", "translate", "translation"],
  ["代码", "code", "编程", "coding"],
  ["审查", "review", "audit"],
  ["安全", "security", "漏洞", "vulnerability"],
  ["测试", "test", "testing", "qa", "tdd"],
  ["网页", "web", "网站", "webpage"],
  ["浏览器", "browser", "playwright", "puppeteer"],
  ["前端", "frontend", "ui", "css", "react"],
  ["设计", "design", "ui"],
  ["图片", "图像", "image", "photo"],
  ["绘图", "绘画", "插画", "illustration", "drawing", "art"],
  ["海报", "poster"],
  ["封面", "thumbnail", "cover"],
  ["动效", "动画", "motion", "animation"],
  ["论文", "paper", "academic", "文献"],
  ["研究", "research", "调研"],
  ["搜索", "search", "检索", "查找"],
  ["爬虫", "scrape", "scraper", "crawl", "抓取"],
  ["数据", "data", "分析", "analysis", "analytics"],
  ["图表", "chart", "visualization", "可视化"],
  ["文案", "copywriting", "写作", "writing"],
  ["邮件", "email", "mail"],
  ["git", "commit", "分支"],
  ["面试", "interview", "简历"],
  ["数学", "math", "公式"],
  ["笔记", "note", "obsidian", "markdown"],
  ["总结", "摘要", "summarize", "summary"],
  ["润色", "改写", "校对", "polish"],
  ["部署", "deploy", "docker", "容器"],
  ["数据库", "sql", "database"],
  ["接口", "api", "rest"],
  ["调试", "debug", "日志", "bug"],
  ["性能", "performance", "优化"],
  ["提示词", "prompt"],
  ["智能体", "agent", "agents"],
];

const DOMAIN_LEXICON = [...new Set(SYNONYM_GROUPS.flat())]
  .filter((w) => /[一-龥]/.test(w) && w.length >= 2)
  .sort((a, b) => b.length - a.length);

export function tokenizeWithMeta(text) {
  const lower = String(text || "").toLowerCase();
  const terms = new Map();
  const add = (t, weight, isLatin) => {
    t = t.toLowerCase().trim();
    if (!t || STOP_WORDS.has(t) || WEAK_TERMS.has(t) || t.length < 2) return;
    if (!/[a-z0-9一-龥]/i.test(t)) return;
    const prev = terms.get(t);
    if (!prev || prev.weight < weight) terms.set(t, { term: t, weight, isLatin });
  };

  for (const m of lower.matchAll(/[a-z][a-z0-9+#]*(?:[._-][a-z0-9+#]+)*/g)) {
    const w = m[0].replace(/^[._-]+|[._-]+$/g, "");
    add(w, w.length >= 4 ? 1.2 : 1, true);
  }
  for (const m of lower.matchAll(/[一-龥]{2,}/g)) {
    const seg = m[0];
    const cleanSeg = seg.replace(/[的了和与或是把被在里内从让叫请]+|成(?=excel|pdf|word|ppt|图片|文本|文字)/gi, " ");
    for (const sub of cleanSeg.split(/\s+/).filter(Boolean)) {
      if (sub.length >= 2 && sub.length <= 4) add(sub, 1, false);
      for (let i = 0; i < sub.length - 1; i++) add(sub.slice(i, i + 2), 0.8, false);
      if (sub.length >= 4) {
        for (let i = 0; i <= sub.length - 3; i++) {
          const tri = sub.slice(i, i + 3);
          if (!STOP_CHARS_CJK.test(tri)) add(tri, 0.95, false);
        }
      }
    }
  }
  return [...terms.values()];
}

export function expandQueryTerms(query, aiKeywords = [], maxTerms = 70) {
  const base = tokenizeWithMeta(query);
  const terms = new Map();
  for (const t of base) terms.set(t.term, { ...t, isAiKw: false });
  for (const k of aiKeywords) {
    for (const t of tokenizeWithMeta(String(k || ""))) {
      if (!terms.has(t.term)) terms.set(t.term, { ...t, weight: t.weight * 0.95, isAiKw: true });
    }
  }
  const seeds = [...terms.keys()];
  for (const [trigger, ...syns] of SYNONYM_GROUPS) {
    const hit = seeds.some((t) => t.includes(trigger) || (trigger.length >= 2 && trigger.includes(t) && trigger.length - t.length <= 1));
    if (hit) {
      for (const s of syns) {
        if (!terms.has(s)) terms.set(s, { term: s, weight: 0.55, isLatin: /^[a-z0-9+#.-]+$/.test(s), isSyn: true });
      }
    }
  }
  return [...terms.values()].slice(0, maxTerms);
}

function findTermIntervals(text, term) {
  const out = [];
  let idx = 0;
  while (out.length < 40) {
    const pos = text.indexOf(term, idx);
    if (pos === -1) break;
    const isLatin = /^[a-z0-9+#._-]+$/.test(term);
    let valid = true;
    if (isLatin) {
      const before = pos > 0 ? text[pos - 1] : " ";
      const after = pos + term.length < text.length ? text[pos + term.length] : " ";
      if (/[a-z0-9]/i.test(before) || /[a-z0-9]/i.test(after)) valid = false;
    }
    if (valid) out.push({ start: pos, end: pos + term.length, len: term.length });
    idx = pos + term.length;
  }
  return out;
}

function mergeIntervals(intervals) {
  intervals.sort((a, b) => a.start - b.start || b.len - a.len);
  const merged = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv.start < last.end) {
      last.end = Math.max(last.end, iv.end);
      last.len = Math.max(last.len, iv.end - iv.start);
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

export function scoreFieldText(text, termWeights, idfMap) {
  const intervals = [];
  let rawTerms = 0;
  for (const [term, w] of termWeights) {
    const idf = idfMap.get(term) || 1.5;
    const unit = w * idf * (term.length >= 3 && /[一-龥]/.test(term) ? 1.35 : 1);
    rawTerms += unit;
    for (const iv of findTermIntervals(text, term)) {
      intervals.push({ ...iv, unit });
    }
  }
  if (!intervals.length) return { score: 0, matched: [] };

  intervals.sort((a, b) => a.unit - b.unit || a.len - b.len);
  const chosen = [];
  for (const iv of intervals) {
    if (chosen.some((c) => iv.start < c.end && iv.end > c.start)) continue;
    chosen.push(iv);
  }
  let total = 0;
  for (const c of chosen) {
    const density = Math.min(1.6, 0.85 + (c.end - c.start - 2) * 0.22);
    const bm25Like = c.unit * density * (2.2 / (2.2 + (c.end - c.start) * 0.2));
    total += bm25Like;
  }
  const coverage = rawTerms > 0 ? Math.min(1, total / rawTerms) : 0;
  const saturated = Math.min(1, (total / (total + 16)) * 0.72 + coverage * 0.38);
  return { score: Math.min(1, saturated), matched: chosen };
}

export function buildIdfMap(rows, termWeights) {
  const N = Math.max(1, rows.length);
  const df = new Map([...termWeights.keys()].map((t) => [t, 0]));
  for (const r of rows) {
    const hay = `${r.name} ${r.summary} ${r.tags} ${r.needs}`.toLowerCase();
    for (const t of termWeights.keys()) {
      if (hay.includes(t)) df.set(t, (df.get(t) || 0) + 1);
    }
  }
  const idf = new Map();
  for (const [t, d] of df) {
    idf.set(t, Math.max(0.7, Math.log(1 + (N - d + 0.5) / (d + 0.5))));
  }
  return idf;
}

export function computeLocalRelevance(row, queryTerms, categoryHint, excludeTerms = [], idfMap = null) {
  const name = row.name.toLowerCase();
  const summary = (row.summary || "").toLowerCase();
  const tags = JSON.parse(row.tags || "[]").map((t) => String(t).toLowerCase()).join(" ");
  const needs = JSON.parse(row.needs || "[]").map((t) => String(t).toLowerCase()).join(" ");
  const repo = row.repo.toLowerCase();
  const mdHead = (row.skill_md || "").slice(0, 2600).toLowerCase();

  const tw = new Map(queryTerms.map((t) => [t.term, t.weight]));
  const idf = idfMap || new Map(queryTerms.map((t) => [t.term, 1 + Math.min(2.5, t.weight * (t.isSyn ? 0.9 : 1.8))]));

  const fields = [
    [name, 3.2],
    [tags, 2.6],
    [needs, 2.1],
    [summary, 1.7],
    [repo, 1.1],
    [mdHead, 0.45],
  ];
  const fieldScores = [];
  const matchedSet = new Set();
  for (const [text, w] of fields) {
    const res = scoreFieldText(text, tw, idf);
    fieldScores.push({ score: res.score, w });
    for (const iv of res.matched || []) {
      for (const t of queryTerms) {
        if (text.slice(iv.start, iv.end).includes(t.term)) matchedSet.add(t.term);
      }
    }
  }
  fieldScores.sort((a, b) => b.score * b.w - a.score * a.w);
  let rel = (fieldScores[0]?.score || 0) * 0.62;
  for (let i = 1; i < fieldScores.length; i++) {
    rel += (fieldScores[i].score * fieldScores[i].w / 3.2) * 0.1;
  }
  const strongNonSyn = [...matchedSet].filter((t) => {
    const meta = queryTerms.find((q) => q.term === t);
    return meta && !meta.isSyn;
  });
  const anchorTerms = [...new Set(queryTerms.filter((t) => !t.isSyn && t.weight >= 1).map((t) => t.term))];
  const anchorHits = anchorTerms.filter((a) => strongNonSyn.includes(a)).length;
  const multiAnchorBonus = anchorTerms.length >= 2 && anchorHits >= 2 ? 0.26 : (anchorHits >= 1 ? 0.06 : 0);
  rel = Math.min(1, rel + multiAnchorBonus);

  const strongMatched = [...matchedSet].filter((t) => {
    const meta = queryTerms.find((q) => q.term === t);
    if (meta?.isSyn && t.length < 4) return false;
    return true;
  });
  if (!strongMatched.length) rel *= 0.35;
  if (categoryHint && row.category === categoryHint) rel = Math.min(1, rel + 0.08);

  const excludeLower = excludeTerms.map((t) => String(t).toLowerCase()).filter((t) => t.length >= 2);
  let excluded = false;
  if (excludeLower.length) {
    const hay = `${name} ${summary} ${tags}`.toLowerCase();
    excluded = excludeLower.some((t) => hay.includes(t));
  }

  return { rel: Math.max(0, Math.min(1, rel)), matchedTerms: strongMatched.slice(0, 5), excluded };
}

export function computeTrustScore(stars, repoPath = "") {
  const s = Math.max(0, Number(stars) || 0);
  const starsScore = Math.min(100, (Math.log10(s + 1) / 5) * 100);
  const isTranslatedOrBench = /(^|\/)(i18n|translations?|locales?|zh-cn|zh-tw|ko|ja|bench|benchmarks?)(\/|$)/i.test(repoPath);
  const isClientMirror = /(^|\/)(\.cursor|\.gemini|\.windsurf|\.opencode|\.openclaw|cli\/assets)(\/|$)/i.test(repoPath);
  const depthFactor = repoPath === "SKILL.md" ? 1.08 : (isTranslatedOrBench ? 0.74 : (isClientMirror ? 0.86 : 1));
  return Math.round(Math.max(0, Math.min(100, starsScore * depthFactor)));
}

export function computeSocialScore({
  socialAuthors = 0, socialPlatforms = 0, specificMentions = 0, weightedEngagement = 0, recencyWeight = 0, votesUp = 0, spreadBonus = 0,
  feedback = null,
} = {}) {
  const authorsPart = Math.min(100, Math.log2(Math.max(0, socialAuthors) + 1) * 32);
  const platsPart = Math.min(100, Math.max(0, socialPlatforms) * 34);
  const specPart = Math.min(100, Math.log2(Math.max(0, specificMentions) + 1) * 30);
  const engPart = Math.min(100, Math.log10(Math.max(0, weightedEngagement) + 1) * 28);
  const recencyPart = Math.min(100, Math.log2(Math.max(0, recencyWeight) + 1) * 26);
  const voteBonus = Math.min(8, votesUp * 2);
  const spreadPart = Math.min(5, Math.max(0, Number(spreadBonus) || 0));
  const raw = authorsPart * 0.38 + platsPart * 0.18 + specPart * 0.14 + engPart * 0.15 + recencyPart * 0.15 + voteBonus + spreadPart;
  // A single account on a single platform (or one viral post from one author)
  // cannot push social score past 45 by itself; cross-author corroboration is required.
  const concentrationCap = socialAuthors <= 1 && socialPlatforms <= 1
    ? 45
    : (socialAuthors <= 2 || socialPlatforms <= 1 ? 65 : 100);
  const base = Math.min(concentrationCap, 100, raw);
  // Only independent third-party voices with verbatim evidence adjust the score.
  // Self-promotion never boosts; a single negative report never lowers ranking.
  const fbRec = Math.max(0, Number(feedback?.thirdPartyRecommend || 0));
  const fbCav = Math.max(0, Number(feedback?.thirdPartyCaveat || 0));
  const posAdjust = Math.min(10, Math.log2(fbRec + 1) * 5);
  const negAdjust = fbCav >= 2 ? -Math.min(10, (fbCav - 1) * 3) : 0;
  const feedbackAdjust = Math.max(-10, Math.min(10, posAdjust + negAdjust));
  return Math.round(Math.max(0, Math.min(100, base + feedbackAdjust)));
}

export function computeMaintainScore(pushedAt, now = Date.now()) {
  if (!pushedAt) return 35;
  const t = new Date(pushedAt).getTime();
  if (!Number.isFinite(t)) return 35;
  const days = Math.max(0, (now - t) / 86400000);
  return Math.round(Math.max(5, Math.min(100, 100 * Math.exp(-days / 150))));
}

export function computeQualityScore(row) {
  let q = 0;
  const summary = String(row.summary || "").trim();
  if (!/可在仓库 .* 查看完整/.test(summary) && summary.length >= 12) {
    q += Math.min(28, 14 + Math.min(14, (summary.length - 12) / 3));
  } else if (summary.length >= 8) {
    q += 8;
  }
  const md = String(row.skill_md || "");
  if (md) {
    const headings = (md.match(/^#{1,3}\s+\S/gm) || []).length;
    const codeBlocks = (md.match(/```/g) || []).length / 2;
    const mdScore = Math.min(30, Math.min(14, headings * 2.8) + Math.min(8, codeBlocks * 2) + Math.min(8, Math.log2(md.length / 600 + 1) * 3));
    q += mdScore;
  }
  const needs = JSON.parse(row.needs || "[]").map((n) => String(n).trim()).filter((n) => n.length >= 6);
  if (needs.length) q += Math.min(22, needs.length * 4.5 + Math.min(4, needs.filter((n) => n.length >= 12).length * 1.2));
  const deps = JSON.parse(row.deps || "[]");
  if (row.install_cmd && deps.length) q += 12;
  else if (row.install_cmd || deps.length) q += 6;
  return Math.round(Math.min(100, q));
}

export function computeBaseScore(parts) {
  return Math.round(parts.trust * 0.25 + parts.social * 0.35 + parts.maintain * 0.2 + parts.quality * 0.2);
}

export function diversifyRepoWindow(items, { windowSize = 24, maxPerRepo = 4 } = {}) {
  const out = [];
  const rest = [];
  const counts = new Map();
  for (const item of items) {
    if (out.length < windowSize && (counts.get(item.repo) || 0) >= maxPerRepo) {
      rest.push(item);
      continue;
    }
    counts.set(item.repo, (counts.get(item.repo) || 0) + 1);
    out.push(item);
  }
  return [...out, ...rest];
}

export const DEFAULT_WEIGHTS = { rel: 0.65, trust: 0.14, social: 0.1, maintain: 0.06, quality: 0.05 };

export const SCORING_VERSION = "score-v10-io-direction-clean";

export function computeCompositeScore(parts, weights = DEFAULT_WEIGHTS) {
  return Math.round(
    parts.relevance * weights.rel +
    parts.trust * weights.trust +
    parts.social * weights.social +
    parts.maintain * weights.maintain +
    parts.quality * weights.quality
  );
}

// Additive cold-start calibration layered on top of computeCompositeScore.
// Pure function of row fields so online DB search, offline snapshots and SkillBench agree.
export function computeColdStartAdjustment(row = {}, now = Date.now()) {
  let adj = 0;
  const state = row.verification_state || row.verification?.state || "";
  if ((row.install_verified_at && row.install_last_status !== "failed") || state === "install_verified") adj += 5;
  else if (state === "install_checked") adj += 1.5;
  else if (state === "stale") adj -= 6;
  else if (state === "needs_review") adj -= 12;
  else if (state === "deleted") adj -= 20;
  else adj -= 1.5;

  const risk = row.risk_level || row.riskLevel || "";
  if (risk === "high") adj -= 14;
  else if (risk === "caution") adj -= 3;
  else if (risk === "unaudited") adj -= 2;
  else if (risk === "low") adj += 1;

  const lv = Date.parse(row.last_verified_at || "");
  if (Number.isFinite(lv) && now - lv <= 21 * 86400000) adj += 0.8;
  if (row.io_example_json || row.has_io_example) adj += 0.6;
  if (row.repo_archived) adj -= 2;
  return Math.round(Math.max(-34, Math.min(6, adj)) * 10) / 10;
}

export function trustRankTier(item = {}) {
  const risk = item.riskLevel || item.risk_level || "";
  const state = item.verification?.state || item.verification_state || "";
  if (risk === "high" || state === "needs_review" || state === "deleted") return 1;
  return 0;
}

export function sortScoredSkills(items, sort = "composite") {
  const arr = [...items];
  const byTrustTier = (a, b) => trustRankTier(a) - trustRankTier(b);
  if (sort === "semantic") return arr.sort((a, b) => byTrustTier(a, b) || b.scores.relevance - a.scores.relevance || b.scores.total - a.scores.total);
  if (sort === "stars") return arr.sort((a, b) => byTrustTier(a, b) || (b.stars || 0) - (a.stars || 0) || b.scores.total - a.scores.total);
  if (sort === "social" || sort === "mentions") return arr.sort((a, b) => byTrustTier(a, b) || (b.mentionsCount || 0) - (a.mentionsCount || 0) || b.scores.social - a.scores.social || (b.stars || 0) - (a.stars || 0));
  if (sort === "recent") return arr.sort((a, b) => byTrustTier(a, b) || String(b.pushedAt || b.pushed_at || "").localeCompare(String(a.pushedAt || a.pushed_at || "")));
  return arr.sort((a, b) => {
    if (byTrustTier(a, b) !== 0) return byTrustTier(a, b);
    return b.scores.total - a.scores.total || b.scores.relevance - a.scores.relevance || (b.stars || 0) - (a.stars || 0);
  });
}

export function diversifyByRepo(items, { topN = 12, maxPerRepo = 2 } = {}) {
  const picked = [];
  const deferred = [];
  const repoCount = new Map();
  for (const item of items) {
    if (picked.length < topN && (repoCount.get(item.repo) || 0) >= maxPerRepo) {
      deferred.push(item);
      continue;
    }
    repoCount.set(item.repo, (repoCount.get(item.repo) || 0) + 1);
    picked.push(item);
  }
  return [...picked, ...deferred];
}

export function classifyMatchTier(item = {}) {
  const rel = item.scores?.relevance ?? item._rel100 ?? 0;
  const unmet = item.unmetConstraints || [];
  const vState = item.verification?.state || item.verification_state || "";
  const rLevel = item.riskLevel || item.risk_level || "";
  const hardFail = vState === "needs_review" || vState === "deleted" || rLevel === "high";
  if (hardFail) return { key: "reference", label: "相关参考" };
  // Conversion-direction tasks: only candidates that genuinely convert src->dst
  // (no unmet constraints and full direction match) are allowed to say "直接解决".
  if (item.directionMismatch) return { key: "reference", label: "相关参考" };
  if (item.directionPartial) {
    if (rel >= 36) return { key: "partial", label: "部分满足" };
    return { key: "reference", label: "相关参考" };
  }
  if (item.recognizeGap) return { key: "reference", label: "相关参考" };
  // Vector-only similarity without any concrete keyword/format/concept evidence is
  // never promoted straight to "direct" on weak resemblance (e.g. 歌曲识别 -> 扒谱).
  const weakVectorOnly = (!item.matchedTerms?.length && !item.bodyMatch?.excerpt && !item.fromHistory) || item.weakLexicalOnly;
  if (weakVectorOnly) {
    if (!item.weakLexicalOnly && rel >= 46) return { key: "partial", label: "部分满足" };
    return { key: "reference", label: "相关参考" };
  }
  const semOk = !!(item.semanticMatch || item.fromHistory);
  if (unmet.length === 0 && (rel >= 68 || (semOk && rel >= 62))) return { key: "direct", label: "直接解决当前任务" };
  if (rel >= 42 || (unmet.length <= 1 && rel >= 34)) return { key: "partial", label: "部分满足" };
  return { key: "reference", label: "相关参考" };
}
