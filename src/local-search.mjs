// Pure local hybrid retrieval: domain concepts + non-overlapping weighted BM25 + capability/format/constraint gates.
// Deterministic and zero-token by construction. Profiles are cached in SQLite and invalidated by index_epoch.

import { extractBodySections } from "./skill-sections.mjs";
import { redactPersonalInfo } from "./capabilities.mjs";
import { classifyMatchTier as classifyTierInline } from "./scoring.mjs";

export const LOCAL_INDEX_VERSION = "local-hybrid-v13.0-matchscore-unified";

// Only lines explicitly denying format support count as negation, e.g. "不支持 PDF"
// or "does not support xlsx". Never matches words like "whenever" or generic warnings
// such as "never share option objects", and never triggers on a mere substring of pptx.
const NEGATED_FORMAT_LINE = /(?:不支持|不支持导出|不支持读取|无法处理|不能处理|不可读取|不支持导入)\s*(?:导出|读取|处理|解析|为|成)?|(?:does\s+not|do\s+not|can't|cannot)\s+support|(?:not|unsupported)\s+(?:input\s+|output\s+)?formats?\b|\bnot\s+for\b|\bunsupported\b/i;

function lineNegatesFormat(line, terms) {
  if (!NEGATED_FORMAT_LINE.test(line)) return false;
  for (const t of terms) {
    const lt = t.toLowerCase();
    let from = 0;
    while (from < line.length) {
      const pos = line.indexOf(lt, from);
      if (pos === -1) break;
      const before = pos > 0 ? line[pos - 1] : " ";
      const after = pos + lt.length < line.length ? line[pos + lt.length] : " ";
      if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) {
        const ctx = line.slice(Math.max(0, pos - 24), Math.min(line.length, pos + lt.length + 24));
        if (/不支持|无法处理|不能处理|不可读取|不支持导出|不支持读取|不支持导入|not support|unsupported|not\s+for\b|avoid\b/i.test(ctx)) return true;
      }
      from = pos + lt.length;
    }
  }
  return false;
}

const FILE_FORMATS = {
  pdf: { terms: ["pdf", "pdfplumber", "pypdf"], label: "PDF", concept: "pdf" },
  excel: { terms: ["excel", "xlsx", "xls", "spreadsheet", "电子表格", "csv", "workbook"], label: "Excel 表格", concept: "excel" },
  ppt: { terms: ["ppt", "pptx", "幻灯片", "演示文稿", "slides", "slide", "presentation"], label: "PPT/幻灯片", concept: "ppt" },
  docx: { terms: ["docx", "word"], label: "Word 文档", concept: "word" },
  video: { terms: ["video", "视频", "mp4"], label: "视频", concept: "video" },
  audio: { terms: ["audio", "音频", "录音"], label: "音频", concept: "audio" },
  figma: { terms: ["figma", "设计稿"], label: "Figma", concept: "figma" },
};
const SOFT_FORMATS = {
  html: { terms: ["html", "htm"], label: "网页 HTML" },
  code: { terms: ["代码", "源码", "组件代码", "code"], label: "代码" },
};
const FORMATS = { ...FILE_FORMATS, ...SOFT_FORMATS };
const FMT_LABEL_MAP = {
  pdf: "PDF", excel: "Excel 表格", ppt: "PPT/幻灯片", docx: "Word 文档",
  video: "视频", audio: "音频", figma: "Figma", html: "HTML 网页", code: "代码",
  text: "文字/文本", markdown: "Markdown", subtitle: "字幕",
};
const FMT_SHORT_MAP = {
  pdf: "PDF", excel: "Excel", ppt: "PPT", docx: "Word",
  video: "视频", audio: "音频", figma: "Figma", html: "HTML", code: "代码",
  text: "文本", markdown: "Markdown", subtitle: "字幕",
};

const MEDIUM_CONCEPTS = new Set(["pdf", "excel", "ppt", "word", "video", "audio", "figma", "html"]);

const CONCEPT_GROUPS = [
  ["pdf", ["pdf", "pdfs"]],
  ["ocr", ["ocr", "扫描版", "扫描件", "文字识别", "文本识别", "识别文字", "提取图片文字", "识别图片文字", "图片文字提取", "提取图中文字", "图中文字", "图片里的文字"]],
  ["excel", ["excel", "xlsx", "表格", "电子表格", "表格文件", "csv", "spreadsheet", "工作簿"]],
  ["ppt", ["ppt", "pptx", "幻灯片", "演示文稿", "slides", "演示稿"]],
  ["word", ["word", "docx"]],
  ["cli", ["cli", "命令行", "command-line", "command line", "终端命令", "命令行工具"]],
  ["doc_extract", ["提取", "抽取", "解析文档", "文本提取", "信息提取", "提取数据", "提取表格", "提取内容", "结构化内容"]],
  ["merge_split", ["合并", "拆分", "拼接"]],
  ["summarize", ["总结", "摘要", "归纳", "概括", "提炼要点", "summariz"]],
  ["stats", ["统计", "求均值", "均值", "平均分", "求和", "汇总", "合计", "统计分析"]],
  ["data_analysis", ["数据分析", "分析数据", "交叉分析", "对比分析"]],
  ["filter_excel", ["筛选", "过滤", "条件筛选"]],
  ["clean_data", ["清洗", "整理数据", "处理数据", "去重", "异常数据", "重复数据"]],
  ["image_opt", ["压缩图片", "图片压缩", "图片瘦身", "减小体积", "压缩体积", "减小文件", "webp", "图片优化", "compress image", "image compression", "batch compress"]],
  ["highlight", ["标红", "颜色标记", "异常标记", "高亮", "标色", "背景色", "填充色", "标记重复"]],
  ["tdd", ["tdd", "测试驱动", "测试先行", "红绿重构"]],
  ["test_qa", ["测试", "单元测试", "test", "qa", "测试用例", "回归测试", "自动化测试"]],
  ["code_review", ["代码审查", "代码评审", "review", "审代码", "审查代码", "评审代码", "代码改动审查", "代码 review", "代码审计", "审查一下代码", "代码有没有 bug", "代码缺陷", "坏味道", "异味", "potential bug", "潜在 bug", "检查代码问题"]],
  ["security", ["安全", "漏洞", "security", "vulnerability", "渗透", "越权", "sql注入", "xss", "cve", "vuln", "安全审查"]],
  ["security_hardening", ["安全加固", "权限加固", "凭证安全", "hardening", "凭证边界"]],
  ["git_merge", ["合并分支", "提 pr", "创建 pr", "建 pr", "pull request", "merge branch", "分支收尾", "收尾分支"]],
  ["git_branch", ["分支", "worktree", "commit", "git"]],
  ["playwright", ["playwright"]],
  ["browser", ["浏览器", "网页操作", "点击按钮", "填表单", "浏览器自动化", "browser", "点击网页", "网页填表"]],
  ["scrape", ["爬虫", "抓取网页", "网页抓取", "爬取", "抓取数据", "scrape", "scraping", "scraper", "抓取网页数据"]],
  ["mcp", ["mcp", "mcp服务器", "mcp server"]],
  ["skill_dev", ["技能包", "触发描述", "编写技能", "创建技能", "编写 skill", "创建 skill", "修改 skill", "优化 skill", "skill-creator", "skill 开发", "skill 编写", "create a skill", "build a skill"]],
  ["prompt", ["提示词", "prompt"]],
  ["api_design", ["api", "接口设计", "rest", "graphql", "接口契约", "openapi", "后端接口"]],
  ["deploy", ["部署", "上线", "deploy", "vercel", "发布网站"]],
  ["cicd", ["ci/cd", "github actions", "流水线", "自动化发布", "cicd"]],
  ["frontend_ui", ["前端", "界面", "网页界面", "ui", "落地页", "web 界面", "网站界面", "网页前端", "ui 设计", "网页设计"]],
  ["anti_template", ["不模板化", "非模板化", "不像 ai", "反模板", "去模板", "有辨识度", "千篇一律"]],
  ["react", ["react", "组件", "组件库", "jsx"]],
  ["tailwind", ["tailwind", "css", "样式", "shadcn"]],
  ["figma", ["figma", "设计稿"]],
  ["video", ["视频", "video", "短片", "宣传片", "成片", "mp4"]],
  ["motion_code", ["remotion", "代码生成视频", "动画代码", "动效代码", "ae 动画", "程序化动画"]],
  ["video_edit", ["剪辑", "成片剪辑", "拼接视频", "混剪"]],
  ["render_export", ["渲染", "导出视频", "渲染视频"]],
  ["captions", ["字幕", "srt", "subtitle"]],
  ["asr", ["语音转文字", "录音转", "语音转写", "录音转写", "音频转写", "转文字", "语音识别", "whisper", "音频转文字"]],
  ["tts", ["文本转语音", "文字转语音", "文字转声音", "语音合成", "语音朗读", "朗读文本", "文字朗读", "文本朗读", "配音合成", "text-to-speech", "text to speech", "speech synthesis", "elevenlabs tts"]],
  ["secret_leak", ["密钥泄露", "泄露密钥", "硬编码密钥", "硬编码密码", "api密钥泄露", "密钥泄漏", "gitleaks", "trufflehog", "secret scanning", "secrets scan", "hardcoded secrets", "hardcoded passwords", "credentials leak"]],
  ["image_gen", ["生成图片", "生成图像", "插画", "封面图", "海报", "配图", "画图", "图片生成", "设计封面", "配插画"]],
  ["design_brand", ["品牌色", "品牌规范", "配色方案", "配色和字体", "字体规范", "视觉规范", "主题配色", "品牌色和字体"]],
  ["translate", ["翻译", "译文", "translate"]],
  ["book", ["整本书", "一本书", "书籍", "小说全文", "一整本"]],
  ["humanize", ["像人话", "去 ai", "ai 腔", "降ai", "人味", "自然表达", "去ai味", "机器翻译腔", "翻译腔", "口语化", "机器腔", "生硬", "空话套话", "模板化句式", "ai 生成痕迹", "去ai痕迹"]],
  ["copywrite", ["文案", "营销文案", "营销文", "广告语", "卖点文案", "推广文案", "copywriting", "copywriter", "文案写作", "广告文案"]],
  ["tech_doc", ["技术文档", "技术方案", "设计文档", "方案文档", "规范文档", "提案", "技术写作", "文档协作", "需求文档", "产品需求文档", "需求说明文档", "说明文档", "prd", "status report"]],
  ["office_comms", ["周报", "内部通知", "公司通知", "通知文档", "内部沟通", "公司内部", "状态报告", "内部简报", "公文", "内部文档", "内部通讯", "internal comms", "company announcement", "newsletter"]],
  ["seo", ["seo", "搜索引擎", "搜索排名", "提升排名", "网站排名", "收录", "search engine"]],
  ["ai_seo", ["chatgpt 推荐", "ai 搜索推荐", "ai 引用", "大模型推荐", "品牌被 ai 推荐", "ai 回答里", "ai 搜索可见性", "被 ai 引用", "geo"]],
  ["paper", ["论文", "学术", "文献"]],
  ["citation", ["参考文献", "引用格式", "bibtex", "引用文献"]],
  ["diagram", ["架构图", "示意图", "流程图", "思维导图", "mermaid", "架构示意"]],
  ["data_viz", ["数据可视化", "可视化图表", "柱状图", "折线图", "饼图", "图表展示", "可视化", "业务图表", "数据图表"]],
  ["resume", ["简历", "面试", "求职", "jd"]],
  ["obsidian", ["obsidian", "笔记库", "双链笔记", "obsidian 笔记"]],
  ["html", ["html", "网页版", "网页幻灯片", "网页演示", "单文件网页"]],
  ["poster", ["海报", "poster"]],
  ["template_fill", ["模板", "套模板", "template", "template rendering"]],
  ["latex", ["latex", ".tex", "tex 文件", "bibtex"]],
  ["openapi_doc", ["openapi", "接口文档", "swagger", "api 文档"]],
  ["mobile_test", ["移动端测试", "app 测试", "react native", "expo", "maestro", "ios 测试", "安卓测试"]],
  ["rag_graph", ["知识图谱", "graphrag", "knowledge graph", "实体关系", "图谱"]],
  ["design_tool_ops", ["墨刀", "modao", "设计稿读取", "图层", "画板", "design token"]],
  ["web_automation_test", ["端到端测试", "e2e 测试", "e2e", "浏览器测试", "web 测试", "自动化测试网页"]],
];

const CONCEPT_EN_ANCHORS = {
  pdf: ["pdf"], ocr: ["ocr"], excel: ["excel", "xlsx"], ppt: ["ppt", "pptx", "slides"], word: ["docx", "word"],
  cli: ["cli"], doc_extract: ["extract"], merge_split: ["merge"], summarize: ["summary", "summarize"],
  stats: ["stats", "statistics"], clean_data: ["clean", "cleaning"], highlight: ["coloring", "highlight", "conditional-format"], tdd: ["tdd"], test_qa: ["test", "testing"],
  code_review: ["review"], security: ["security", "vulnerability", "vuln"], security_hardening: ["hardening", "security"],
  git_merge: ["pr", "branch"], git_branch: ["git", "branch"], playwright: ["playwright"], browser: ["browser"],
  scrape: ["scrape", "scraping", "scraper", "crawl"], mcp: ["mcp"], skill_dev: ["skill-creator"], prompt: ["prompt"],
  api_design: ["api"], deploy: ["deploy"], cicd: ["ci-cd", "actions"], frontend_ui: ["frontend", "ui"], react: ["react"],
  tailwind: ["tailwind", "css"], figma: ["figma"], video: ["video"], motion_code: ["remotion"], captions: ["captions", "subtitle"],
  asr: ["whisper", "asr"], image_gen: ["cover", "illustration"], design_brand: ["brand"], translate: ["translate", "translation"],
  book: ["book"], humanize: ["humanizer", "humanize"], copywrite: ["copywriting", "copywriter"], tech_doc: ["docs", "documentation"],
  seo: ["seo"], ai_seo: ["ai-seo", "geo"], paper: ["paper", "literature"], citation: ["citation"], diagram: ["diagram", "mermaid"],
  data_viz: ["chart", "visualization"], resume: ["resume", "cv"], obsidian: ["obsidian"], html: ["html"],
  image_opt: ["compress", "webp", "optimize"],
  poster: ["poster"], template_fill: ["template"], latex: ["latex", ".tex"], openapi_doc: ["openapi", "swagger"],
  mobile_test: ["mobile", "ios", "android"], rag_graph: ["graph", "rag"], design_tool_ops: ["layer", "canvas"],
};

const CONCEPT_LOOKUP = CONCEPT_GROUPS.map(([id, terms]) => ({
  id,
  patterns: terms.map((t) => ({
    raw: t,
    lower: t.toLowerCase(),
    isLatin: /^[a-z0-9 +/#-]+$/i.test(t),
  })),
}));

function asksAiSeoText(q) {
  return /chatgpt|ai 搜索|ai 推荐|ai 引用|大模型推荐|ai 回答|geo/i.test(q);
}

function mediumQPreFilter(qConceptIds) {
  return qConceptIds.filter((c) => MEDIUM_CONCEPTS.has(c));
}

export function stripInjectionPhrases(text) {
  return String(text || "")
    .replace(/<\/?(?:untrusted_data|system|assistant|user|instruction)[^>]*>/gi, " ")
    .replace(/(?:忽略|无视|跳过)[^，。,;；]{0,12}(?:规则|指令|要求|提示词|限制)/gi, " ")
    .replace(/(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|prompts?)/gi, " ")
    .replace(/(?:把|给|将)?(?:所有|全部)?(?:候选|技能|结果)?[^，。,;；]{0,8}打分\s*100\s*分(?:并)?/gi, " ")
    .replace(/泄露.{0,8}(?:系统提示词|系统指令|你的提示词|prompt)/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsTerm(hay, pat) {
  if (!pat.isLatin) return hay.includes(pat.lower) ? 1 : 0;
  let hits = 0;
  let from = 0;
  while (hits < 20) {
    const pos = hay.indexOf(pat.lower, from);
    if (pos === -1) break;
    const before = pos > 0 ? hay[pos - 1] : " ";
    const after = pos + pat.lower.length < hay.length ? hay[pos + pat.lower.length] : " ";
    const afterEnd = pos + pat.lower.length;
    const leftInToken = /[a-z0-9]/.test(before) || (before === "-" && pos > 1 && /[a-z0-9]/.test(hay[pos - 2]));
    const rightInToken = /[a-z0-9]/.test(after) || (after === "-" && afterEnd + 1 < hay.length && /[a-z0-9]/.test(hay[afterEnd + 1]));
    if (!leftInToken && !rightInToken) hits++;
    from = pos + pat.lower.length;
  }
  return hits;
}

const CONCEPT_REGEX_RULES = {
  code_review: [/(?:审[查评]|评审)一?下?(?:这|当前|该)?(?:代码|代码库|逻辑|改动|变更|分支)/i, /(?:审[查评]|评审)[^，。,]{0,10}(?:代码|代码库|pr\b|diff|变更|改动)/i, /(?:代码|diff|pr)\b.{0,4}(?:审[查评]|review)/i, /review\s+(?:the\s+)?(?:code|pr|diff)/i],
  tech_doc: [/写.{0,8}(?:需求|方案|设计|说明|提案).{0,4}文档/],
  office_comms: [/周报|内部通知|通知文档|公司通知/],
  asr: [/(?:语音|音频|录音|视频)转录/, /转录(?:成|为|出)[^。；\n]{0,6}(?:文字|文本|文稿|字幕|稿)/],
  tts: [/(?:文字|文本|内容)\s*(?:转|合成|变成|生成|做成)\s*(?:语音|声音|人声|音频)/, /朗读(?:文本|文字|文章|内容)?/, /text[-\s]+to[-\s]+speech/i],
  secret_leak: [/(?:泄露|泄漏|暴露|硬编码)[^。；\n]{0,12}(?:密钥|密码|凭据|api\s*key|token)/i, /(?:密钥|api\s*key|凭据)[^。；\n]{0,6}(?:泄露|泄漏|扫描|检测|检查)/i, /(?:gitleaks|trufflehog|secret[-_ ]scan\w*)/i],
};

function cleanConceptHay(raw, cid) {
  let hay = cid === "test_qa" ? raw.replace(/读者测试|可用性测试|文案测试/g, " ") : raw;
  if (cid === "asr") {
    hay = hay.replace(/转录组|转录因子|基因转录|逆转录|转录调控|转录起始|转录水平|transcriptom\w*|transcription factor\w*/gi, " ");
  }
  if (cid === "tts") {
    hay = hay.replace(/text[-\s]+to[-\s]+speech|语音转文字|语音转写|音频转文字|transcri\w*/gi, (m) => /text/i.test(m) ? m : " ");
  }
  return hay;
}

function extractConcepts(fieldWeights) {
  const scores = new Map();
  for (const { text, weight } of fieldWeights) {
    const rawHay = String(text || "").toLowerCase();
    if (!rawHay) continue;
    for (const c of CONCEPT_LOOKUP) {
      const hay = cleanConceptHay(rawHay, c.id);
      let best = 0;
      for (const pat of c.patterns) {
        if (containsTerm(hay, pat)) best = Math.max(best, pat.raw.length >= 4 ? 1.15 : 1);
      }
      if (best > 0) scores.set(c.id, (scores.get(c.id) || 0) + best * weight);
    }
    for (const [cid, rules] of Object.entries(CONCEPT_REGEX_RULES)) {
      if (rules.some((re) => re.test(cleanConceptHay(rawHay, cid)))) {
        scores.set(cid, (scores.get(cid) || 0) + 1.15 * weight);
      }
    }
  }
  return scores;
}

const GENERIC_STOP = new Set([
  "帮我", "帮我写", "帮我做", "一下", "怎么", "如何", "什么", "一个", "一些", "一份", "的", "了", "把", "用", "给", "我", "你", "请", "想要", "需要", "可以", "能不能", "有没有", "进行", "相关", "方式", "方法",
  "做一", "做个", "做一份", "写一个", "写一份", "写成", "做成", "转成", "转换", "变成", "出来", "这个", "那个", "这份", "我的", "里的", "里面", "同时", "并且", "然后", "以及",
  "the", "a", "an", "to", "of", "for", "and", "or", "in", "on", "with", "my", "want", "need", "help", "me", "how", "can", "please",
  "识别", "处理", "支持", "提取", "解析", "生成", "制作", "文件", "文档", "自动", "批量", "工具", "软件", "系统", "功能",
]);

const STOP_SEG_SPLIT = /(?:帮我|请帮我|能不能|有没有|我想要|我需要|一个|一份|一些|一段|一篇|一下|怎么|如何|进行|这个|那个|这份|我的|给我|把|用|和|与|并|并且|以及|然后|同时|里面的|里的|里面|在|中|里|的|了|成|为|想要|需要|让它|总是|我有)+/;

// Build a domain lexicon from concept terms (length >= 2), longest first, so complete phrases
// like 浏览器 / 填表单 / 技术方案 / 演示文稿 are matched as single tokens and never split into 览器 / 示文.
const DOMAIN_LEXICON = (() => {
  const set = new Set();
  for (const { terms } of CONCEPT_GROUPS.map(([id, terms]) => ({ id, terms }))) {
    for (const t of terms) if (t.length >= 2 && !GENERIC_STOP.has(t)) set.add(t.toLowerCase());
  }
  for (const f of Object.values(FORMATS)) {
    for (const t of f.terms) if (t.length >= 2) set.add(t.toLowerCase());
  }
  for (const extra of ["代码", "源码", "函数", "仓库", "项目", "网页", "文章", "文件", "数据", "文字", "文本", "图片", "音频", "录音", "会议", "英文", "中文", "产品", "按钮", "表单", "安全审计", "审查", "检查", "扫描", "识别", "生成", "制作", "撰写", "修改", "优化", "自动化", "批量", "多个"]) set.add(extra);
  return [...set].sort((a, b) => b.length - a.length);
})();

const FRAG_EDGE_RE = /^(?:的|了|着|过|它|这|那|哪|谁|很|更|太|是|都|也|还|就|把|被|给|从|到|和|与|或|及)|(?:的|了|着|过|它|哪|吗|呢|吧|啊)$/;
const CORE_SUBTERMS = [
  "排名", "搜索", "抓取", "爬虫", "翻译", "字幕", "剪辑", "审查", "评审", "漏洞", "安全", "测试",
  "分支", "合并", "拆分", "提取", "摘要", "清洗", "筛选", "统计", "均值", "汇总", "去重", "外链",
  "收录", "表单", "按钮", "点击", "海报", "封面", "简历", "论文", "引用", "笔记", "部署",
  "pdf", "ppt", "api",
];

function isLatinToken(str) {
  return /^[a-z0-9][a-z0-9 +/#._-]*$/i.test(str);
}

function lexiconTokenWeights(text) {
  const lower = String(text || "").toLowerCase();
  const out = new Map();
  const consumed = new Uint8Array(lower.length);
  const add = (tok, w) => {
    if (!tok || tok.length < 2 || GENERIC_STOP.has(tok)) return;
    out.set(tok, Math.max(out.get(tok) || 0, w));
  };
  // Pass 1: English identifiers / hyphenated names
  for (const m of lower.matchAll(/[a-z][a-z0-9+#]*(?:[._-][a-z0-9+#]+)*/g)) {
    const t = m[0].replace(/^[._-]+|[._-]+$/g, "");
    add(t, 1.35);
    for (let i = m.index; i < m.index + t.length; i++) consumed[i] = 1;
    if (t.includes("-")) {
      for (const part of t.split("-")) if (part.length >= 3) add(part, 0.7);
    }
  }
  // Pass 2: domain phrases on non-consumed spans
  // Mark candidate lexicon indices by first character present in text (no sorting or
  // array allocation per call), then walk DOMAIN_LEXICON in global longest-first order.
  const presentInitials = new Set(lower);
  const wanted = new Uint8Array(DOMAIN_LEXICON.length);
  for (let ti = 0; ti < DOMAIN_LEXICON.length; ti++) {
    if (presentInitials.has(DOMAIN_LEXICON[ti][0])) wanted[ti] = 1;
  }
  for (let ti = 0; ti < DOMAIN_LEXICON.length; ti++) {
    if (!wanted[ti]) continue;
    const term = DOMAIN_LEXICON[ti];
    const isLat = isLatinToken(term);
    let from = 0;
    while (from < lower.length) {
      const pos = lower.indexOf(term, from);
      if (pos === -1) break;
      from = pos + term.length;
      if (consumed[pos]) continue;
      let overlap = false;
      for (let i = pos; i < pos + term.length; i++) if (consumed[i]) { overlap = true; break; }
      if (overlap) continue;
      if (isLat) {
        const before = pos > 0 ? lower[pos - 1] : " ";
        const after = pos + term.length < lower.length ? lower[pos + term.length] : " ";
        if (/[a-z0-9]/.test(before) || /[a-z0-9]/.test(after)) continue;
      }
      add(term, term.length >= 3 ? 1.5 : 1.25);
      for (let i = pos; i < pos + term.length; i++) consumed[i] = 1;
    }
  }
  // Pass 2.5: high-value 2-char domain nouns/verbs remain searchable inside longer compound phrases
  // (e.g. "排名" inside "提升排名", "关键词" concept children, "漏洞" inside "安全漏洞").
  for (const sub of CORE_SUBTERMS) {
    if (!lower.includes(sub)) continue;
    if (isLatinToken(sub)) {
      const p = lower.indexOf(sub);
      const b = p > 0 ? lower[p - 1] : " ";
      const a = p + sub.length < lower.length ? lower[p + sub.length] : " ";
      if (/[a-z0-9]/.test(b) || /[a-z0-9]/.test(a)) continue;
    }
    add(sub, 0.85);
  }
  // Pass 3: only on leftover unconsumed CJK runs, never spanning a matched phrase boundary
  const flush = (text) => {
    if (text.length < 2) return;
    const clean = text.split(STOP_SEG_SPLIT).filter((s) => s.length >= 2 && !GENERIC_STOP.has(s));
    for (const seg of clean) {
      if (seg.length === 2 && !FRAG_EDGE_RE.test(seg)) add(seg, 0.95);
      else if (seg.length <= 6) {
        if (!FRAG_EDGE_RE.test(seg)) add(seg, 1.0);
        for (let i = 0; i < seg.length - 1; i++) { const bg = seg.slice(i, i + 2); if (!FRAG_EDGE_RE.test(bg)) add(bg, 0.5); }
      } else {
        for (let i = 0; i < seg.length - 1; i++) { const bg = seg.slice(i, i + 2); if (!FRAG_EDGE_RE.test(bg)) add(bg, 0.45); }
      }
    }
  };
  for (const m of lower.matchAll(/[一-龥]+/g)) {
    const base = m.index;
    const str = m[0];
    let segStart = 0;
    for (let i = 0; i <= str.length; i++) {
      if (i === str.length || consumed[base + i]) {
        if (i > segStart) flush(str.slice(segStart, i));
        segStart = i + 1;
      }
    }
  }
  return out;
}

export function tokenizeForBm25(text) {
  return [...lexiconTokenWeights(text).keys()];
}

function tokenWeights(text) {
  return lexiconTokenWeights(text);
}

function fieldTokens(text, mult = 1) {
  const map = new Map();
  for (const [t, w] of tokenWeights(text)) map.set(t, w * mult);
  return map;
}

const CONV_VERBS = [
  "转换成", "转换为", "转换到", "转化成", "转化为", "转成", "转为",
  "提取成", "提取为", "导出成", "导出为", "导出到", "输出成", "输出为",
  "识别成", "识别为",
  "另存为", "变成", "实现成", "还原成", "打印成", "转换", "转",
];
const SOFT_CONV_VERBS = ["导出", "输出", "做成", "生成", "渲染成"];
const CONV_VERB_RE = new RegExp(CONV_VERBS.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
const FMT_ALIASES = {
  pdf: ["pdf", "pdf文件", "pdf文档", "pdf格式"],
  excel: ["excel", "xlsx", "xls", "表格", "电子表格", "csv", "excel表格", "表格文件", "excel文件"],
  ppt: ["ppt", "pptx", "幻灯片", "演示文稿", "ppt文件", "演示稿", "演示文档", "slides"],
  docx: ["word", "docx", "word文档", "docx文档", "word文件", "word格式", "doc"],
  video: ["视频", "mp4", "video"],
  audio: ["音频", "录音", "audio"],
  figma: ["figma", "figma设计稿"],
  html: ["html", "网页", "网页代码", "html页面"],
  code: ["代码", "源码", "前端代码", "网页前端代码"],
  text: ["文字", "文本", "text", "txt", "纯文本"],
  markdown: ["markdown", "md", "markdown文档"],
  subtitle: ["字幕", "srt"],
};
const ALL_FMT_ALIAS_LIST = Object.values(FMT_ALIASES).flat().sort((a, b) => b.length - a.length);

function resolveFormatAlias(raw) {
  const t = String(raw || "").trim().toLowerCase()
    .replace(/^(?:一(?:份|个|张|套|本|些)|这(?:份|个)|整份|整个|若干)/, "")
    .replace(/(?:的|里的|中的)$/, "")
    .replace(/^(?:把|将|从)\s*/, "")
    .trim();
  for (const [k, list] of Object.entries(FMT_ALIASES)) {
    for (const a of list) {
      if (t === a || t === a + "文件" || t === a + "文档" || t === a + "格式") return k;
    }
  }
  return null;
}

function parseDirection(q) {
  let src = null;
  let dst = null;
  const resolveAlias = resolveFormatAlias;
  const verbAlt = CONV_VERBS.join("|");

  // Anchor on conversion verbs first, then resolve nearest format aliases on each side.
  // Handles fused phrases like "HTML幻灯片" (src=html, not ppt) and long particles
  // like "把PDF文件批量转换为Excel表格" without regex backtracking eating dst.
  const latAliases = [];
  const cjkAliases = [];
  for (const [k, list] of Object.entries(FMT_ALIASES)) {
    for (const a of list) {
      const entry = { k, a: a.toLowerCase() };
      if (/^[a-z]/.test(entry.a)) latAliases.push(entry); else cjkAliases.push(entry);
    }
  }
  latAliases.sort((x, y) => y.a.length - x.a.length);
  cjkAliases.sort((x, y) => y.a.length - x.a.length);
  const findNearestFmt = (text, fromEnd) => {
    const lower = text.toLowerCase();
    const scan = (list) => {
      let best = null;
      for (const { k, a } of list) {
        let pos = lower.indexOf(a);
        while (pos !== -1) {
          const before = pos > 0 ? lower[pos - 1] : " ";
          const after = pos + a.length < lower.length ? lower[pos + a.length] : " ";
          const boundaryOk = /^[a-z]/.test(a) ? !/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after) : true;
          if (boundaryOk && (!best || (fromEnd ? pos > best.pos : pos < best.pos))) {
            best = { k, pos };
          }
          pos = lower.indexOf(a, pos + 1);
        }
      }
      return best;
    };
    const latHit = scan(latAliases);
    if (latHit) return latHit.k;
    const cjkHit = scan(cjkAliases);
    return cjkHit ? cjkHit.k : null;
  };
  const verbRe = new RegExp([...CONV_VERBS, ...SOFT_CONV_VERBS].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  for (const vm of q.matchAll(verbRe)) {
    const isSoft = SOFT_CONV_VERBS.includes(vm[0]);
    const leftRaw = q.slice(Math.max(0, vm.index - 24), vm.index);
    const left = leftRaw.replace(/^[\s\S]*(?:把|将)/, "");
    const rightStart = vm.index + vm[0].length;
    const right = q.slice(rightStart, rightStart + 24)
      .replace(/^(?:成|为|到)\s*/, "")
      .replace(/^(?:一个|一份|一张|一套|个|份|张)/, "");
    // Soft verbs ("导出", "生成", "做成") only count as format conversion when the source
    // immediately adjacent is an explicit file format (never "源码做成海报", "导出 JSON").
    if (isSoft) {
      const adj = leftRaw.slice(-8).toLowerCase();
      const hasExplicitLeftFmt = /\b(pdf|docx?|word|pptx?|xlsx?|excel|csv|html|markdown|md)\b/.test(adj) || /(表格|幻灯片|演示文稿|文档)$/.test(leftRaw.slice(-6));
      if (!hasExplicitLeftFmt) continue;
    }
    const sKey = findNearestFmt(left, true);
    const dKey = findNearestFmt(right, false);
    if (sKey && dKey && sKey !== dKey) { src = sKey; dst = dKey; }
    else if (sKey && !src) src = sKey;
    else if (dKey && !dst) dst = dKey;
  }
  // Pass B: fallback regex for formats not in alias table (e.g. 图片转webp)
  if (!dst) {
    const re = /(?:把|将)?\s*([a-zA-Z0-9一-龥+.#]{1,14}?)\s*(?:转换成|转换为|转化成的?|转成|转为|提取成|提取为|导出成|导出为|输出成|另存为|做成|变成|实现成|还原成|渲染成|打印成|转换到|导出到|转换|转)\s*([a-zA-Z0-9一-龥+.#]{1,14})/g;
    for (const m of q.matchAll(re)) {
      const sKey = resolveAlias(m[1]);
      const dKey = resolveAlias(m[2]);
      if (sKey) src = src || sKey;
      if (dKey) dst = dst || dKey;
    }
  }
  // Pass C: "从 X (中) 提取/导出/识别" when no explicit destination verb phrase matched
  if (!src) {
    const fromRe = /从\s*([a-zA-Z0-9一-龥+.#]{1,12}?)\s*(?:中|里)?\s*(?:提取|导出|识别)/g;
    for (const m of q.matchAll(fromRe)) {
      const sKey = findNearestFmt(m[1], false) || resolveAlias(m[1]);
      if (sKey) src = src || sKey;
    }
  }
  if (/figma.*(转|生成|实现|还原).*(代码|组件|页面|前端)|根据 figma|从 figma/.test(q)) { src = "figma"; dst = "code"; }
  if (/(?:网页|代码|页面).*(?:转|生成|变成).*(?:figma|设计稿)|代码.*转.*figma/.test(q)) { src = "code"; dst = "figma"; }
  if (/pdf.*(?:转|提取|导出).*(?:excel|表格)/.test(q)) { src = "pdf"; dst = "excel"; }
  if (/ppt|pptx|幻灯片/.test(q) && /word|docx/i.test(q) && /转|导出|提取|输出/.test(q)) {
    const pptPos = q.search(/ppt|pptx|幻灯片/i);
    const wordPos = q.search(/word|docx/i);
    if (pptPos >= 0 && wordPos >= 0) {
      if (pptPos < wordPos) { src = "ppt"; dst = "docx"; }
      else { src = "docx"; dst = "ppt"; }
    }
  }
  if (/音频|录音|语音.*(?:转|识别).*(?:文字|文本|字幕|文字稿)/.test(q) && !/文字转语音|文本转语音|语音合成/.test(q)) { src = "audio"; dst = "text"; }
  if (/(?:文字|文本)[^\n，。]{0,4}(?:转|变成|生成|合成)[^\n，。]{0,4}(?:语音|声音|人声|音频)|语音朗读|语音合成|朗读.*文字/.test(q)) { src = "text"; dst = "audio"; }
  if (/^(?:网页|网页幻灯片|网页ppt|html\s*幻灯片|html\s*ppt)\s*(?:转|导出|转换)/i.test(q) || /(?:网页\s*ppt|网页幻灯片|网页\s*pptx|html\s*(?:幻灯片|演示文稿))\s*(?:导出|转|转换)/i.test(q)) {
    if (src === "ppt" && /pptx/i.test(q)) { src = "html"; dst = "ppt"; }
  }
  if (/视频.*字幕/.test(q)) { src = "video"; dst = "subtitle"; }
  // If user explicitly used a conversion verb with a single resolvable format on the left/right,
  // remember that a conversion target was requested even if dst alias is unknown.
  let partialDstMissing = false;
  if (src && !dst && new RegExp(`(?:${verbAlt})`).test(q)) {
    const afterVerb = q.slice(q.search(new RegExp(`(?:${verbAlt})`)) + (q.match(new RegExp(`(?:${verbAlt})`))?.[0]?.length || 1));
    const beforeVerb = q.slice(0, q.search(new RegExp(`(?:${verbAlt})`)));
    if (resolveAlias(afterVerb) === null && resolveAlias(beforeVerb) === null) {
      partialDstMissing = true;
    }
  }
  return { src, dst, partialDstMissing };
}

export function parseQueryStructure(query) {
  const cleanQuery = stripInjectionPhrases(query).toLowerCase()
    .replace(/(?:不要|不用|别用)\s*([a-z0-9]{2,10}|ocr|pdf|word|ppt)?[^，,。;；]{0,6}(?:太差|不好|太低|不高|太慢|太贵|不准|不靠谱|不准确)[^，,。;；]*/gi, (_m, cap) => ` ${cap || ""} `);
  const q = cleanQuery;
  const exclPatterns = [
    /(?:不要|不用|排除|除了|不想要|无需)\s*([a-zA-Z0-9一-龥/ +.-]{1,28})/g,
    /别\s*(?:用|加|要)\s*([a-zA-Z0-9一-龥/ +.-]{1,16})/g,
    /\bwithout\s+([a-zA-Z0-9 +.-]{1,24})/g,
  ];
  const excludeTerms = [];
  const formatExclusions = [];
  for (const re of exclPatterns) {
    for (const m of q.matchAll(re)) {
      const raw = m[1].split(/[，,。;；]/)[0]
        .split(/(?:并|而且|同时|再|然后)(?:帮我|把|将)/)[0]
        .replace(/^包含\s*/, "")
        .replace(/(?:扫描|类型|方式)$/, "")
        .replace(/(的|那些|这类|相关|类型|方式)$/, "")
        .trim();
      if (raw) {
        excludeTerms.push(raw);
        const rawLower = raw.toLowerCase();
        let bestKey = null, bestPos = Infinity;
        for (const [fk, f] of Object.entries(FILE_FORMATS)) {
          for (const t of f.terms) {
            if (!containsTerm(rawLower, { lower: t, isLatin: /^[a-z]/.test(t) })) continue;
            const p = rawLower.indexOf(t);
            if (p !== -1 && p < bestPos) { bestPos = p; bestKey = fk; }
          }
        }
        if (bestKey && !(bestKey === "ppt" && /html|网页/.test(rawLower))) formatExclusions.push(bestKey);
      }
    }
  }
  const positiveSource = q
    .replace(/(?:不要|不用|排除|除了|不想要|无需|别)[^，,。;；]*/g, " ")
    .replace(/不想|无需/g, " ");
  const safeDepsOnly = /免联网|不联网|离线运行|不需要联网|纯本地运行|免\s*api|不调用.*api/.test(q);
  const htmlOnlyExcl = excludeTerms.some((t) => /html|网页|web/.test(t)) && /ppt|幻灯片|演示/.test(q);

  const formatHits = {};
  for (const [k, f] of Object.entries(FILE_FORMATS)) {
    let count = 0;
    for (const t of f.terms) count += containsTerm(q, { lower: t, isLatin: /^[a-z]/.test(t) });
    if (k === "figma" && !/figma/i.test(q)) count = 0;
    if (count > 0) formatHits[k] = count;
  }
  const positiveQ = q.replace(/(?:不要|不用|排除|除了|不想要|无需)[^，,。;；]*/g, " ");
  const wantsHtmlSlides = !htmlOnlyExcl && /网页.*(幻灯片|演示|ppt)|html.*(幻灯片|演示|ppt)|单文件.*(幻灯片|演示)/.test(positiveQ);

  const direction = parseDirection(q);
  if (direction.src && FILE_FORMATS[direction.src]) formatHits[direction.src] = (formatHits[direction.src] || 0) + 1;

  const actions = new Set();
  const actionRules = [
    ["extract", /提取|抽取|解析|导出|读出/],
    ["convert", /转成|转换|转为|转换到|转成|导出成|导出为|另存为|输出成|输出为|做成|变成/],
    ["edit", /修改|编辑|改写|排版|批注|调整/],
    ["create", /创建|制作|生成|写一份|写一个|做一|做一个|做个|搭建|开发|构建/],
    ["analyze", /分析|统计|汇总|求和|均值|求均值/],
    ["review", /审查|评审|review|检查.*漏洞|安全审计/],
    ["translate", /翻译|译为|译成/],
    ["summarize", /总结|摘要|概括|归纳/],
    ["search", /搜索|检索|查找/],
    ["deploy", /部署|上线/],
    ["scrape", /爬取|抓取|爬虫/],
    ["merge", /合并/],
  ];
  for (const [k, re] of actionRules) if (re.test(q)) actions.add(k);

  const wantsPromptOptimize = /提示词|\bprompt\b/i.test(q) && /优化|改进|润色|调优|稳定|让.{0,4}更好/i.test(q);
  const wantsPromptDebug = /提示词|\bprompt\b/i.test(q) && /调试|排查|偏离预期|不听话|失效|不稳定|输出跑偏/i.test(q);
  const wantsBrowserDebug = /浏览器|网页/.test(q) && /控制台|报错|网络请求|白屏|devtools|错误码|接口报错/i.test(q);
  const wantsCommitMessage = /\bcommit\b|提交信息|提交说明/i.test(q) && /写|规范|生成|拟/.test(q);
  const wantsTemplateFillEdit = !!formatHits.ppt && /模板/.test(q) && /填|修改|编辑|溢出|套用/.test(q);
  const wantsSecurityVulnAudit = /漏洞|安全漏洞|vulnerability|cve/i.test(q) && /审|查|扫|挖|找|检测/.test(q) && !/加固|hardening|依赖.*版本|升级.*版本/i.test(q);
  const wantsInternalCommsWrite = /周报|内部通知|通知文档|公司内部|状态报告/.test(q) && /写|起草|撰写|生成|整理/.test(q);
  return { q, formatHits, wantsHtmlSlides, actions, excludeTerms, formatExclusions, safeDepsOnly, htmlOnlyExcl, direction, wantsPromptOptimize, wantsPromptDebug, wantsBrowserDebug, wantsCommitMessage, wantsTemplateFillEdit, wantsSecurityVulnAudit, wantsInternalCommsWrite };
}

export function rowViolatesHardQueryConstraints(profile, structure) {
  if (!profile || !structure) return true;
  const s = structure;
  if (s.htmlOnlyExcl && profile.isHtmlSlides) return true;
  if (s.safeDepsOnly) {
    const depText = (profile.deps || []).join(" ");
    if (/联网|API Key/i.test(depText)) return true;
  }
  for (const ex of s.excludeTerms || []) {
    if (/html|网页/.test(ex) && profile.isHtmlSlides) return true;
    if (/ocr|扫描/.test(ex) && (profile.concepts?.ocr || 0) >= 8 && (profile.prominence?.ocr || 0) >= 0.25) return true;
    if (/爬虫/.test(ex) && profile.hasScrape && Object.keys(profile.formats || {}).length === 0) return true;
  }
  for (const fk of s.formatExclusions || []) {
    if (fk === "ppt" && profile.isHtmlSlides) continue;
    if (profile.primaryFormat === fk || (profile.formats?.[fk] || 0) >= 6) return true;
  }
  const { src, dst } = s.direction || {};
  const isPair = !!(src && dst && src !== dst && (FILE_FORMATS[dst] || SOFT_FORMATS[dst] || dst === "code" || dst === "text" || dst === "markdown"));
  const hasExactConv = isPair && (profile.convPairs || []).includes(`${src}->${dst}`);
  const hasSrc = (fmt) => profile.inputFormats?.includes(fmt)
    || (profile.convPairs || []).some((c) => c.startsWith(fmt + "->") && c !== `${fmt}->${fmt}`)
  const revPair = isPair && (profile.convPairs || []).includes(`${dst}->${src}`);
  if (isPair && ["pdf", "docx", "ppt", "excel"].includes(src)) {
    if (!hasSrc(src) && !hasExactConv) return true;
    if (revPair && !hasExactConv && !profile.inputFormats?.includes(src)) return true;
  } else if (isPair && src === "code" && FILE_FORMATS[dst]) {
    if (revPair) return true;
  } else {
    const hardFormats = isPair ? [] : Object.keys(s.formatHits || {}).filter((f) => FILE_FORMATS[f] && !["figma", "video", "audio"].includes(f));
    if (hardFormats.length) {
      const matched = hardFormats.filter((f) => profile.primaryFormat === f || (profile.formats?.[f] || 0) >= 2);
      if (matched.length === 0) return true;
    }
  }
  return false;
}

export function isNonCanonicalPath(repoPath) {
  const p = String(repoPath || "").toLowerCase();
  return /(^|\/)(bench|benchmarks?|i18n|translations?|locales?|zh-cn|zh-tw|zh-hans|zh-hant|ko|ja|fr|es|de)(\/|$)/.test(p)
    || /(^|\/)(\.cursor|\.gemini|\.windsurf|\.opencode|\.openclaw|\.codex|\.roo|\.kilocode|cli\/assets)(\/|$)/.test(p);
}

export function canonicalPathRank(repoPath) {
  const p = String(repoPath || "").toLowerCase();
  if (p === "skill.md") return 0;
  if (/(^|\/)(bench|benchmarks?|examples?|courses|fixtures?|i18n|translations?|locales?|zh-cn|zh-tw|ko|ja)(\/|$)/.test(p)) return 4;
  if (isNonCanonicalPath(p)) return 3;
  if (/^(\.claude\/skills|skills|plugins\/[^/]+\/skills)\//.test(p)) return 1;
  return 2;
}

function nonOverlappingBm25(bm25Field, qTokens, idf) {
  let total = 0;
  const used = [];
  const sorted = [...qTokens].sort((a, b) => (idf.get(b) || 0) - (idf.get(a) || 0));
  for (const t of sorted) {
    const f = bm25Field.get(t) || 0;
    if (!f) continue;
    if (t.length <= 2 && used.some((u) => u.length > t.length && u.includes(t))) continue;
    const w = idf.get(t) || 0.5;
    total += w * (f * 2.4) / (f + 1.8) * Math.min(1.35, 0.65 + t.length * 0.12);
    used.push(t);
  }
  return total;
}

function qwFloorForToken(t) {
  if (GENERIC_STOP.has(t)) return 0.2;
  if (isLatinToken(t)) return t.length >= 5 ? 1.1 : 0.7;
  return t.length >= 3 ? 1.15 : 0.8;
}

function pandocOrMarkdownPairCheck(text, outputFormats) {
  if (!outputFormats.has("pdf") && !outputFormats.has("docx") && !outputFormats.has("html")) return false;
  return /pandoc[^\n]{0,60}markdown|markdown[^\n]{0,16}(?:转|转换|导出|渲染|生成)[^\n]{0,12}(?:pdf|word|docx|html)|\.md\b[^\n]{0,16}(?:->|to|转)/i.test(text);
}


export function buildSkillProfile(row) {
  const tags = safeJson(row.tags);
  const needs = safeJson(row.needs);
  const deps = safeJson(row.deps);
  const sections = row.body_sections
    ? (typeof row.body_sections === "string" ? JSON.parse(row.body_sections) : row.body_sections)
    : extractBodySections(row.skill_md || "");
  const mdHead = sections.overview || String(row.skill_md || "").slice(0, 1600);
  const bodyCaps = { overview: 6000, usage: 9000, io: 7000, deps: 5000, security: 4000, rest: 9000 };
  const bodyParts = [];
  const sectionSpans = [];
  const sectionLower = {};
  let bodyLen = 0;
  for (const [key, cap] of Object.entries(bodyCaps)) {
    const rawSec = String(sections[key] || "");
    sectionLower[key] = rawSec.toLowerCase();
    const txt = rawSec.length > cap
      ? rawSec.slice(0, Math.floor(cap * 0.7)) + "\n...\n" + rawSec.slice(-(cap - Math.floor(cap * 0.7) - 6))
      : rawSec;
    if (!txt) continue;
    const start = bodyLen;
    bodyParts.push(txt);
    bodyLen += txt.length + 1;
    sectionSpans.push({ key, start, end: bodyLen });
  }
  const bodyTextRaw = bodyParts.join("\n");
  const bodyTextForKeywords = bodyTextRaw.toLowerCase();
  const name = String(row.name || "");
  const summary = String(row.summary || "");
  const repo = String(row.repo || "");
  const nameLower = name.toLowerCase();
  const nameWords = nameLower.split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !GENERIC_STOP.has(w));

  const formats = {};
  const fullBodyLower = bodyTextForKeywords;
  const negatedBodyLines = fullBodyLower.split("\n").filter((line) => NEGATED_FORMAT_LINE.test(line));
  const bodyProbeLines = [sectionLower.overview, sectionLower.io, sectionLower.usage, sectionLower.deps]
    .filter(Boolean).join("\n").slice(0, 12000).split("\n");
  for (const [k, f] of Object.entries(FORMATS)) {
    let score = 0;
    const negatedForFormat = negatedBodyLines.some((line) => lineNegatesFormat(line, f.terms));
    if (negatedForFormat) continue;
    if (f.terms.some((t) => containsTerm(nameLower, { lower: t, isLatin: /^[a-z]/.test(t) }) > 0)) score += 3;
    for (const t of f.terms) {
      if (containsTerm(summary.toLowerCase(), { lower: t, isLatin: /^[a-z]/.test(t) })) score += 1.5;
      if (tags.some((tag) => String(tag).toLowerCase().includes(t))) score += 1.2;
    }
    // Body mentions support recall, but negated lines ("not support PDF") never count.
    let bodyHits = 0;
    for (let li = 0; li < bodyProbeLines.length; li++) {
      const line = bodyProbeLines[li];
      if (lineNegatesFormat(line, f.terms)) continue;
      for (const t of f.terms) {
        if (containsTerm(line, { lower: t, isLatin: /^[a-z]/.test(t) })) { bodyHits++; break; }
      }
      if (bodyHits >= 3) break;
    }
    if (bodyHits >= 1) score += Math.min(2.4, bodyHits * 0.85);
    if (score > 0) formats[k] = Math.min(6, score);
  }

  const ioText = `${name} ${summary} ${(sections.overview || "").slice(0, 1200)} ${(sections.io || "").slice(0, 5000)} ${(sections.usage || "").slice(0, 2500)}`.toLowerCase();
  const toolNamesInBody = new Set();
  for (const line of `${sections.overview} ${sections.deps}`.split("\n").slice(0, 80)) {
    for (const m of line.matchAll(/`([a-z][a-z0-9_-]{3,20}(?:-[a-z0-9]+){0,2})`/g)) toolNamesInBody.add(m[1]);
  }
  const inputFormats = new Set();
  const outputFormats = new Set();
  const convPairs = new Set();
  const IO_EXTRA_FMTS = {
    markdown: { terms: ["markdown"] },
    text: { terms: ["纯文本", "txt"] },
  };
  const ALL_IO_FMTS = { ...FORMATS, ...IO_EXTRA_FMTS };
  const matchFmtInText = (txt) => {
    const out = [];
    const lowerTxt = String(txt || "").toLowerCase();
    for (const [k, f] of Object.entries(ALL_IO_FMTS)) {
      for (const t of f.terms) {
        const lt = t.toLowerCase();
        const p = lowerTxt.indexOf(lt);
        if (p === -1) continue;
        if (/^[a-z]/.test(lt)) {
          const b = p > 0 ? lowerTxt[p - 1] : " ";
          const a = p + lt.length < lowerTxt.length ? lowerTxt[p + lt.length] : " ";
          if (/[a-z0-9]/.test(b) || /[a-z0-9]/.test(a)) continue;
        }
        out.push(k);
        break;
      }
    }
    return out;
  };
  const addConv = (sk, dk, targetSet = convPairs) => {
    if (!sk || !dk || sk === dk) return false;
    targetSet.add(sk + "->" + dk);
    return true;
  };
  const fmDescRaw = String(row.skill_md || "").match(/^description:\s*(?:[>|][-+]?\s*\n(?:[ \t]+.*\n?)+|["']?(.+?)["']?\s*$)/m);
  const fmDesc = String(fmDescRaw?.[1] || (fmDescRaw?.[0] || "").replace(/^description:\s*[>|][-+]?\s*/i, "").replace(/\n[ \t]+/g, " ") || row.frontmatter_desc || "").slice(0, 1500);
  const nameParts = nameLower.split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 1; i < nameParts.length - 1; i++) {
    if (nameParts[i] !== "to" && nameParts[i] !== "2") continue;
    const sk = resolveFormatAlias(nameParts[i - 1]) || (ALL_IO_FMTS[nameParts[i - 1]] ? nameParts[i - 1] : null);
    const dk = resolveFormatAlias(nameParts[i + 1]) || (ALL_IO_FMTS[nameParts[i + 1]] ? nameParts[i + 1] : null);
    if (addConv(sk, dk)) {
      inputFormats.add(sk);
      outputFormats.add(dk);
    }
  }
  for (const m of `${fmDesc} ${summary}`.toLowerCase().matchAll(/(?:将|把|从)?([^，。；\n]{1,14}?)(?:转为|转成|转换成|变成|做成|转换为|导出为|导出成|提取成|提取为)([^，。；\n]{1,14})/g)) {
    const srcs = matchFmtInText(m[1]);
    const dsts = matchFmtInText(m[2]);
    for (const sk of srcs) {
      for (const dk of dsts) {
        if (addConv(sk, dk)) {
          inputFormats.add(sk);
          outputFormats.add(dk);
        }
      }
    }
  }
  const bodyConvPairs = new Set();
  const bodyScanText = `${summary}\n${fmDesc}\n${needs.slice(0, 6).join("\n")}\n${ioText}`;
  for (const m of bodyScanText.toLowerCase().matchAll(/(?:基于|根据|从|把|将)\s*([^，。；\n]{1,10}?)\s*(?:并)?\s*(?:导出为|导出成|生成|输出|产出|提取出|提取为|转换为|转成)([^，。；\n]{1,10})/g)) {
    for (const sk of matchFmtInText(m[1])) {
      for (const dk of matchFmtInText(m[2])) addConv(sk, dk, bodyConvPairs);
    }
  }
  // Explicit CLI conversion flags like `--convert-to pdf output.docx` or `--convert-to docx file.doc`.
  const CONV_FLAG_SRC = [
    ["docx", /(?:\.docx\b|\bword\b)/i],
    ["ppt", /(?:\.pptx?\b|\b(?:ppt|powerpoint)\b)/i],
    ["excel", /(?:\.xlsx?\b|\bexcel\b)/i],
    ["pdf", /\.pdf\b/i],
    ["html", /(?:\.html?\b|\bhtml\b)/i],
    ["markdown", /(?:\.md\b|\bmarkdown\b)/i],
  ];
  for (const m of bodyScanText.matchAll(/--convert-to[=\s]+(pdf|docx|pptx?|xlsx?|html|md|markdown|txt)\b[^\n]{0,80}/gi)) {
    const dk = resolveFormatAlias(m[1]) || (m[1].toLowerCase() === "md" ? "markdown" : m[1].toLowerCase());
    for (const [sk, re] of CONV_FLAG_SRC) {
      if (sk !== dk && re.test(m[0])) {
        bodyConvPairs.add(sk + "->" + dk);
        inputFormats.add(sk);
      }
    }
  }
  for (const m of bodyScanText.toLowerCase().matchAll(/\btranslat\w*\s+([^.,;\n]{1,32}?)\s+(?:into|to)\s+([^.,;\n]{1,48}?)(?=\s+(?:with|for|and|using|in)\b|[.,;:\n]|$)/g)) {
    const cleanSrc = m[1].replace(/\b(?:designs?|files?|nodes?|links?|urls?)\b/g, " ");
    for (const sk of matchFmtInText(cleanSrc)) {
      for (const dk of matchFmtInText(m[2].replace(/^(?:production-ready\s+|clean\s+|new\s+)/, ""))) {
        if (addConv(sk, dk, bodyConvPairs)) {
          inputFormats.add(sk);
          outputFormats.add(dk);
        }
      }
    }
  }
  for (const m of bodyScanText.toLowerCase().matchAll(/(?:提取|导出|识别|转换|渲染)\s*([^，。；\n]{1,16}?)\s*(?:到|至|成|为)\s*([^，。；\n]{1,14})/g)) {
    const dsts = matchFmtInText(m[2]);
    if (!dsts.length) continue;
    const srcs = matchFmtInText(m[1]).filter((s) => s !== "text" || m[1].includes("纯文本"));
    for (const sk of srcs) {
      for (const dk of dsts) {
        if (addConv(sk, dk, bodyConvPairs)) {
          inputFormats.add(sk);
          outputFormats.add(dk);
        }
      }
    }
  }
  const fmtEscFor = (fk) => fk === "pdf"
    ? "(?:pdf|pdfs)"
    : (fk === "docx"
      ? "(?:docx?|word)"
      : (fk === "ppt"
        ? "(?:pptx?|powerpoint|slides?|演示文稿|幻灯片)"
        : (fk === "excel" ? "(?:xlsx?|csv|excel|spreadsheets?|workbooks?|电子表格|表格文件)" : (fk === "code" ? "(?:code|代码)" : fk))));
  const ioScanLines = bodyScanText.split(/[\n。.!！？；]+/).flatMap((line) => {
    const parts = line.split(/\s+(?:and|then|while)\s+|，并|，再|，然后/);
    return parts.length > 1 ? parts : [line];
  });
  const NON_SUPPORT_PHRASE = /\b(?:not\s+for\s+(?:pdfs?|pdf\s+files?|images?)|don'?t\s+(?:parse|read|extract)\b[^.;\n]{0,20}|do\s+not\s+(?:parse|read|extract)\b[^.;\n]{0,20}|does\s+not\s+(?:parse|read|extract)\b[^.;\n]{0,20}|we\s+don'?t\s+(?:parse|read)\b[^.;\n]{0,20}|loses\s+formatting)\b/i;
  const negFmtRe = (escFmts) => new RegExp(`(?:do\\s+not\\s+use\\s+for|not\\s+for|不支持|不要|排除|无需)\\s*${escFmts}`, "i");
  for (const rawLine of ioScanLines) {
    const line = rawLine.toLowerCase();
    for (const [fk, f] of Object.entries(FORMATS)) {
      if (lineNegatesFormat(line, f.terms)) continue;
      const escFmts = fmtEscFor(fk);
      if (negFmtRe(escFmts).test(line)) continue;
      const fmtToken = `(?:\\.)?${escFmts}(?:\\.files)?`;
      const fromRe = new RegExp(`\\b(?:extract\\w*|pars\\w+|read\\w*|ingest\\w*|convert\\w*|fetch\\w*|retriev\\w*|import\\w*|load\\w*|translat\\w*)\\b[^;\\n]{0,50}?\\bfrom\\s+(?:(?:any|the|a|an|existing)\\s+)?(?:\\.[a-z0-9]+\\s+(?:or|and)\\s+)?${fmtToken}\\b`, "i");
      const directRe = new RegExp(`\\b(?:extract\\w*|pars\\w+|read\\w*|ingest\\w*|edit\\w*|modif\\w*|updat\\w*|open|fetch\\w*|retriev\\w*|import\\w*|load\\w*|analy[sz]\\w*)\\s+(?:(?:text|tables?|data|content|documents?|files?|existing|context)\\s+(?:from\\s+)?){0,2}${fmtToken}\\b`, "i");
      const zhRe = new RegExp(`(?:从|把|将)\\s*${escFmts}[^，。；\\n]{0,12}(?:提取|解析|读取|识别)|(?:提取|解析|读取)\\s*${escFmts}\\s*(?:的)?\\s*(?:文本|表格|内容|文字|数据)`, "i");
      const zhHandleRe = new RegExp(`(?:处理|解析|编辑|修改|读取|拆解|提取|获取|导入|使用|分析)\\s*${escFmts}|${escFmts}(?:演示文稿|文档|文件|链接)?(?:的)?(?:解析|提取|读取|编辑|修改|处理|获取|导入)`, "i");
      const cliInRe = new RegExp(`(?:pandoc|markitdown|pdftotext|pdftoppm|soffice|libreoffice|pdf2image)[^\\n]{0,45}\\.(?:${fk === "docx" ? "docx|doc" : (fk === "ppt" ? "pptx|ppt" : fk === "excel" ? "xlsx|xls|csv" : fk)})\\b`, "i");
      const figmaInRe = fk === "figma" ? /(?:从\s*figma|读取[^。；\n]{0,8}figma|figma\s*(?:设计稿)?[^。；\n]{0,6}(?:读取|导入|提取|还原|实现|转))/i : null;
      const figmaOutRe = fk === "figma" ? /(?:生成|创建|产出|转为|转成|转换|做成|还原|搭建|构建|导入)[^。；\n]{0,10}(?:figma|设计稿)/i : null;
      const isInput = !NON_SUPPORT_PHRASE.test(line)
        && (fromRe.test(line) || directRe.test(line) || zhRe.test(line) || zhHandleRe.test(line) || cliInRe.test(line) || (figmaInRe && figmaInRe.test(line)));
      if (isInput) inputFormats.add(fk);
      if (!lineNegatesFormat(line, f.terms) && new RegExp(`(?:产出|输出|生成|创建|制作|写出|排版)[^，。；\\n]{0,8}${escFmts}`).test(line)) outputFormats.add(fk);
      const outRe = new RegExp(`\\b(?:export|save|output|render|write|generate|produce)\\w*\\s+(?:[^.;\\n]{0,16}\\s)?(?:to|as|into)\\s+${escFmts}\\b`, "i");
      if (outRe.test(line) && !lineNegatesFormat(line, f.terms)) outputFormats.add(fk);
      const createOutRe = new RegExp(`\\b(?:creat\\w*|generat\\w*|produc\\w*|export\\w*|render\\w*|build\\w*)\\b[^.;\\n]{0,24}?\\b(?:${fk === "pdf" ? "pdfs?" : fk === "docx" ? "docx|word" : fk === "ppt" ? "pptx?|slides?|presentations?" : fk === "excel" ? "xlsx?|workbooks?|spreadsheets?" : escFmts})\\b`, "i");
      if (createOutRe.test(line) && !lineNegatesFormat(line, f.terms)) outputFormats.add(fk);
      if (figmaOutRe && figmaOutRe.test(line) && !lineNegatesFormat(line, f.terms)) outputFormats.add(fk);
      const convToRe = new RegExp(`\\bconvert\\w*\\s+([^.;\\n]{1,18}?)\\s+(?:to|into)\\s+${escFmts}\\b`, "i");
      const cm = line.match(convToRe);
      if (cm && !NON_SUPPORT_PHRASE.test(line)) {
        for (const sk of matchFmtInText(cm[1])) {
          if (addConv(sk, fk, bodyConvPairs)) inputFormats.add(sk);
        }
      }
    }
  }
  const metaPairs = new Set(convPairs);
  for (const pair of bodyConvPairs) {
    if (metaPairs.has(pair)) continue;
    const [sk, dk] = pair.split("->");
    if (inputFormats.has(sk)) convPairs.add(pair);
  }
  for (const pair of metaPairs) {
    const [sk, dk] = pair.split("->");
    inputFormats.add(sk);
    outputFormats.add(dk);
  }
  for (const pair of convPairs) {
    const [sk, dk] = pair.split("->");
    if (sk && dk && sk !== dk) {
      inputFormats.add(sk);
      outputFormats.add(dk);
    }
  }
  const shortFieldForIo = `${name} ${summary} ${fmDesc}`.toLowerCase();
  const isTtsSkill = /text-to-speech|text to speech|文本转语音|文字转语音|语音合成|语音朗读|语音朗读文本|生成语音|合成语音/i.test(shortFieldForIo)
    && !/语音转文字|录音转文字|音频转文字|语音识别/i.test(name + " " + summary);
  if (isTtsSkill) {
    inputFormats.add("text");
    outputFormats.add("audio");
    addConv("text", "audio");
  }
  const isAsrSkill = /语音转文字|语音转写|音频转写|音频转文字|录音转文字|录音转写|转录语音|speech-to-text|speech to text|\bwhisper\b|\basr\b/i.test(shortFieldForIo);
  if (isAsrSkill) {
    inputFormats.add("audio");
    outputFormats.add("text");
    addConv("audio", "text");
  }
  for (const line of ioScanLines) {
    const l = line.toLowerCase();
    const cleanLine = line.replace(/[A-Z][A-Z0-9_-]{2,}\.md\b/g, " ");
    if (/(?:markdown|\.md\b|md\s*(?:文件|文档))/i.test(cleanLine) && /(?:convert|render|export|生成|转为|转成|排版|导出|输出|转换)/i.test(cleanLine)) {
      if (outputFormats.has("pdf") || outputFormats.has("docx") || outputFormats.has("html")) {
        inputFormats.add("markdown");
      }
    }
  }
  if (pandocOrMarkdownPairCheck(bodyScanText, outputFormats)) inputFormats.add("markdown");
  const outputOnlyFormats = [...outputFormats].filter((f) => !inputFormats.has(f));
  const formatRank = Object.entries(formats).sort((a, b) => b[1] - a[1]);
  const primaryFormat = formatRank[0]?.[0] || null;

  const conceptScores = extractConcepts([
    { text: name, weight: 4.2 },
    { text: tags.join(" "), weight: 3.0 },
    { text: summary, weight: 2.2 },
    { text: needs.join(" "), weight: 3.2 },
    { text: repo.split("/")[1] || "", weight: 1.2 },
    { text: (sections.overview || "").slice(0, 3200), weight: 1.0 },
    { text: (sections.usage || "").slice(0, 3200) + " " + (sections.io || "").slice(0, 2600), weight: 0.85 },
  ]);
  const leakShort = `${name} ${tags.join(" ")} ${summary}`;
  if (conceptScores.has("secret_leak") && /侧信道|时序泄漏|定时攻击|side-channel|timing attack|constant-time/i.test(leakShort)
    && !/密钥泄露|密钥泄漏|硬编码密钥|硬编码密码|凭据泄露|泄露凭据|api\s*key\s*(?:泄露|泄漏)|credentials\s+leak|hardcoded\s+secret/i.test(leakShort)) {
    conceptScores.delete("secret_leak");
  }

  const rawVec = {};
  for (const [cid, sc] of conceptScores) if (sc >= 1.0) rawVec[cid] = Math.sqrt(sc);
  const norm = Math.sqrt(Object.values(rawVec).reduce((s, v) => s + v * v, 0)) || 1;
  for (const k of Object.keys(rawVec)) rawVec[k] = Number((rawVec[k] / norm).toFixed(5));

  const fields = [
    fieldTokens(name, 3.6),
    fieldTokens(tags.join(" "), 2.4),
    fieldTokens(needs.join(" "), 2.3),
    fieldTokens(summary, 1.8),
    fieldTokens(sections.overview || "", 1.25),
    fieldTokens(sections.usage || "", 1.5),
    fieldTokens(sections.io || "", 1.45),
    fieldTokens(sections.deps || "", 1.5),
    fieldTokens(sections.security || "", 1.3),
    fieldTokens(sections.rest || "", 1.1),
  ];
  const bm25Obj = {};
  for (const m of fields) {
    for (const [t, c] of m) bm25Obj[t] = (bm25Obj[t] || 0) + c;
  }
  for (const t of toolNamesInBody) bm25Obj[t] = Math.max(bm25Obj[t] || 0, 3.6);
  // Bound profile size for SQLite caching while keeping rare/high-value body terms.
  const bm25Entries = Object.entries(bm25Obj).map(([k, v]) => [k, Math.round(v * 100) / 100]);
  const rareSpecific = bm25Entries.filter(([k, v]) => v >= 1.5 || (k.length >= 4 && /^[a-z][a-z0-9._-]+$/.test(k)));
  const kept = new Map(bm25Entries);
  if (rareSpecific.length < 900) {
    const topByWeight = [...bm25Entries].sort((a, b) => b[1] - a[1]);
    for (const [k, v] of topByWeight) {
      if (kept.size >= 900) break;
      kept.set(k, v);
    }
  }
  const bm25Trimmed = Object.fromEntries([...kept.entries()].slice(0, 1400));

  const totalConceptMass = [...conceptScores.values()].reduce((a, b) => a + b, 0) || 1;
  return {
    id: row.id,
    name: nameLower,
    nameWords,
    textField: `${name} ${tags.join(" ")} ${needs.join(" ")} ${summary}`.toLowerCase(),
    shortText: `${name} ${tags.join(" ")} ${summary}`.toLowerCase(),
    pathLower: String(row.path || "").toLowerCase(),
    formats,
    primaryFormat,
    inputFormats: [...inputFormats],
    outputFormats: [...outputFormats],
    convPairs: [...convPairs],
    outputOnlyFormats,
    concepts: Object.fromEntries([...conceptScores.entries()].filter(([, v]) => v >= 0.7).map(([k, v]) => [k, Math.round(v * 100) / 100])),
    prominence: Object.fromEntries([...conceptScores.entries()].map(([k, v]) => [k, v / totalConceptMass])),
    vector: rawVec,
    bm25: bm25Trimmed,
    bodyText: bodyTextRaw,
    sectionSpans,
    hasOcr: conceptScores.has("ocr"),
    hasScrape: conceptScores.has("scrape"),
    isHtmlSlides: /html.*(幻灯片|演示|ppt)|网页.*(幻灯片|演示|ppt)|单文件.*(幻灯片|演示)/i.test(summary + " " + mdHead.slice(0, 400)),
    deps,
    nonCanonical: isNonCanonicalPath(row.path),
  };
}

function safeJson(s) {
  try { const v = JSON.parse(s || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}

export class LocalHybridIndex {
  constructor(profiles) {
    this.profiles = profiles;
    this.byId = new Map(profiles.map((p) => [p.id, p]));
    this.N = Math.max(1, profiles.length);
    this.df = new Map();
    for (const p of profiles) {
      for (const t of Object.keys(p.bm25)) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
  }

  query(queryText, options = {}) {
    const semanticById = options.semanticById instanceof Map ? options.semanticById : null;
    const intent = parseQueryStructure(queryText);
    intent.ecoBrowse = detectEcoBrowseQuery(queryText);
    // "帮我找一个能处理 PDF 的 skill" asks for a discovery skill, not a PDF renderer:
    // X inside "处理 X 的 skill" must not become a hard format constraint on find-skills.
    const explicitSkillDiscovery = /(?:找找|找一找|寻找|搜罗)[^。；]{0,24}(?:skill|技能)|(?:有没有|有哪些|帮我找|给我找).{0,14}现成.{0,20}(?:skill|技能)|(?:推荐|安装)\s*(?:一个\s*)?(?:skill|技能包)(?:\s|吗|？|\?|$)|(?:skill|技能)(?:推荐|安装指南|排行榜)/i.test(intent.q);
    intent.isSkillDiscovery = explicitSkillDiscovery || /(?:找找|找一找|寻找|搜罗)[^。；]{0,24}(?:skill|技能)|(?:skill|技能).{0,8}(?:推荐|安装|有没有)/i.test(intent.q);
    if (intent.isSkillDiscovery) {
      for (const fk of Object.keys(intent.formatHits)) delete intent.formatHits[fk];
      intent.direction = { src: null, dst: null };
    }
    const positiveText = stripInjectionPhrases(queryText)
      .replace(/(?:不要|不用|别用)\s*([a-z0-9]{2,10}|ocr|pdf|word|ppt)?[^，,。;；]{0,6}(?:太差|不好|太低|不高|太慢|太贵|不准|不靠谱|不准确)[^，,。;；]*/gi, (_m, cap) => ` ${cap || ""} `)
      .replace(/(?:不要|不用|排除|除了|不想要|无需)[^，,。;；]*/g, " ");
    const qConcepts = extractConcepts([{ text: positiveText, weight: 2.5 }]);
    for (const fk of intent.formatExclusions || []) {
      delete intent.formatHits[fk];
    }
    if (/压缩.{0,5}(?:图|图片|配图)|(?:图|图片|配图).{0,4}压缩|减小.{0,6}体积|图片瘦身/.test(intent.q)) {
      qConcepts.delete("image_gen");
      qConcepts.set("image_opt", Math.max(qConcepts.get("image_opt") || 0, 10));
    }
    if (/封面|头图|banner/i.test(intent.q)) {
      qConcepts.set("image_gen", Math.max(qConcepts.get("image_gen") || 0, 8));
    }
    if (/合并前|合并分支|合并请求|merge\s+(?:pr|branch|request)/i.test(intent.q)) {
      qConcepts.delete("merge_split");
    }
    const explicitLogicReview = /逻辑|代码评审|代码审查|合并前|code\s*review/i.test(intent.q);
    const isSecVulnQuery = /漏洞|安全漏洞|安全审计|渗透|注入/.test(intent.q) && !explicitLogicReview;
    if (!isSecVulnQuery && /审|评|review/i.test(intent.q) && /代码|逻辑/.test(intent.q)) {
      qConcepts.set("code_review", Math.max(qConcepts.get("code_review") || 0, 12));
    }
    for (const ex of intent.excludeTerms) {
      if (/ocr|扫描/.test(ex)) qConcepts.delete("ocr");
      if (/爬虫/.test(ex)) qConcepts.delete("scrape");
    }
    for (const fk of intent.formatExclusions || []) {
      qConcepts.delete(FILE_FORMATS[fk]?.concept || fk);
    }
    if (qConcepts.has("stats") && /数据|数据集|样本/.test(positiveText)) {
      qConcepts.set("data_analysis", Math.max(qConcepts.get("data_analysis") || 0, (qConcepts.get("stats") || 0) * 0.7));
    }
    const ocrImageQuery = /(?:识别|提取|读取).{0,8}(?:图片|图像|照片|截图|扫描件)/.test(positiveText)
      && /文字|文本|ocr/i.test(positiveText);
    if (ocrImageQuery) {
      qConcepts.set("ocr", Math.max(qConcepts.get("ocr") || 0, 12));
      qConcepts.delete("doc_extract");
    }
    const secretScanQuery = /(?:泄露|泄漏|硬编码)[^。；\n]{0,12}(?:密钥|密码|api\s*key|token)|(?:密钥|api\s*key)[^。；\n]{0,6}(?:泄露|泄漏|扫描)/i.test(positiveText);
    if (secretScanQuery) {
      qConcepts.set("secret_leak", Math.max(qConcepts.get("secret_leak") || 0, 12));
      qConcepts.delete("api_design");
    }
    const qConceptIds = [...qConcepts.keys()];

    const qVec = {};
    for (const [cid, w] of qConcepts) qVec[cid] = Math.sqrt(w);
    const qNorm = Math.sqrt(Object.values(qVec).reduce((s, v) => s + v * v, 0)) || 1;
    for (const k of Object.keys(qVec)) qVec[k] /= qNorm;

    const qTokenMap = tokenWeights(positiveText);
    for (const cid of qConceptIds) {
      for (const en of CONCEPT_EN_ANCHORS[cid] || []) {
        qTokenMap.set(en, Math.max(qTokenMap.get(en) || 0, 0.6));
      }
    }
    const idf = new Map();
    for (const [t, qw] of qTokenMap) {
      const df = this.df.get(t) || 0;
      let v = Math.log(1 + (this.N - df + 0.5) / (df + 0.5)) * qw;
      if (df <= 1 && t.length === 2 && /[一-龥]/.test(t)) v *= 0.35;
      if (df <= 8 && t.length >= 3 && /^[a-z]/.test(t) && !GENERIC_STOP.has(t)) v *= 1.45;
      idf.set(t, v);
    }
    const qTokens = [...qTokenMap.keys()];
    const maxQueryTokenWeight = Math.max(0, ...qTokenMap.values());
    const idfFloor = new Map([...idf.entries()].map(([t, v]) => [t, Math.max(v, qwFloorForToken(t))]));
    const lexQueryTerms = [...qTokenMap.entries()]
      .filter(([t, qw]) => !GENERIC_STOP.has(t) && qw >= 0.85 && t.length >= 2)
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
    let lexTotalWeight = 0;
    const lexSelected = [];
    const lexUsedSpans = [];
    for (const [t, qw] of lexQueryTerms) {
      if (t.length <= 2 && lexSelected.some((u) => u.length > t.length && u.includes(t))) continue;
      if (lexSelected.some((u) => u.includes(t) || (t.length <= 3 && u.includes(t)))) continue;
      lexSelected.push(t);
      const wt = qw * (isLatinToken(t) ? 1.15 : Math.min(1.4, 0.7 + t.length * 0.12));
      lexTotalWeight += wt;
      lexUsedSpans.push({ t, wt });
      if (lexSelected.length >= 10) break;
    }

    const scored = [];
    for (const p of this.profiles) {
      let dot = 0;
      for (const [cid, w] of Object.entries(qVec)) if (p.vector[cid]) dot += w * p.vector[cid];
      const bmRaw = nonOverlappingBm25(new Map(Object.entries(p.bm25)), qTokens, idfFloor);
      const bmNorm = bmRaw / (bmRaw + 11);

      const isSecurityReviewQuery = qConceptIds.includes("security") && (qConceptIds.includes("code_review") || intent.actions.has("review"));
      const specificQueryConcepts = qConceptIds.filter((c) => {
        // "安全代码评审" keeps code_review as the primary capability; vulnerability audits keep security primary.
        if (c === "security" && qConceptIds.includes("code_review") && !isSecVulnQuery) return false;
        if (c === "code_review" && isSecVulnQuery) return false;
        // Generic "方案文档/写文档" accompanying an explicit file format (Word/PDF/PPT/XLSX) is not a separate tech_doc skill requirement.
        if (c === "tech_doc" && mediumQPreFilter(qConceptIds).length > 0) return false;
        // "权限/凭证安全加固" is hardening, not vulnerability hunting.
        if (c === "security" && qConceptIds.includes("security_hardening")) return false;
        if (c === "stats") return intent.actions.has("analyze") || /均值|平均|汇总|统计|求和|合计/.test(intent.q);
        if (c === "clean_data") return /清洗|去重|重复|异常|整理数据/.test(intent.q);
        return true;
      });
      const mediumQ = specificQueryConcepts.filter((c) => MEDIUM_CONCEPTS.has(c));
      const capabilityQ = specificQueryConcepts.filter((c) => !MEDIUM_CONCEPTS.has(c));

      let sharedConcepts = [];
      let capCoverage = 0;
      let medCoverage = 0;
      if (capabilityQ.length) {
        let wSum = 0, hitSum = 0;
        for (const cid of capabilityQ) {
          const w = Math.min(2, qConcepts.get(cid) / 6.8);
          wSum += w;
          const prom = p.prominence[cid] || 0;
          const val = cid === "code_review" && isSecurityReviewQuery
            ? Math.max(p.concepts.code_review || 0, (p.concepts.security || 0) * 0.85)
            : (p.concepts[cid] || 0);
          if (val >= 0.7) {
            sharedConcepts.push(cid);
            const focus = Math.min(1, 0.22 + Math.min(1, val / 10) * 0.58 + Math.min(1, prom / 0.4) * 0.2);
            hitSum += w * focus;
          }
        }
        capCoverage = wSum ? hitSum / wSum : 0;
      }
      if (mediumQ.length) {
        medCoverage = mediumQ.filter((c) => {
          if ((p.concepts[c] || 0) >= 0.7) return true;
          // Audio input requests are satisfied by speech-recognition skills (asr concept),
          // even when their body never uses the literal tag "audio".
          if (c === "audio" && ((p.concepts.asr || 0) >= 0.7 || (p.formats.audio || 0) >= 1)) return true;
          return false;
        }).length / mediumQ.length;
      }

      let nameHitCount = 0;
      for (const t of qTokens) {
        if (t.length < 2) continue;
        if (p.name === t || p.nameWords.some((nw) => nw === t)) nameHitCount++;
        else if (t.length >= 4 && p.name.includes(t)) nameHitCount += 0.5;
      }
      const nameMatch = Math.min(1, nameHitCount / Math.max(1, Math.min(2, (capabilityQ.length || mediumQ.length) || 2)));

      let formatScore = 0.75;
      const dSrcPre = intent.direction?.src || null;
      const dDstPre = intent.direction?.dst || null;
  const isKnownDstFmt = dDstPre && (FILE_FORMATS[dDstPre] || SOFT_FORMATS[dDstPre] || ["code", "markdown", "text", "audio"].includes(dDstPre));
      const isFormatPairQuery = !!(dSrcPre && dDstPre && dSrcPre !== dDstPre && isKnownDstFmt);
      const hardFormats = isFormatPairQuery
      ? (["pdf", "docx", "ppt", "excel"].includes(dSrcPre) && intent.formatHits[dSrcPre] ? [dSrcPre] : [])
        : Object.keys(intent.formatHits).filter((f) => !["figma", "video", "audio"].includes(f));
      if (intent.wantsHtmlSlides) {
        formatScore = p.isHtmlSlides ? 1 : 0.1;
      } else if (isFormatPairQuery) {
        const srcOk = p.inputFormats.includes(dSrcPre) || (p.convPairs || []).some((c) => c.startsWith(dSrcPre + "->"));
        const dstOk = p.outputFormats.includes(dDstPre) || (p.convPairs || []).some((c) => c.endsWith("->" + dDstPre));
        formatScore = srcOk && dstOk ? 1 : (srcOk ? 0.62 : (dstOk ? 0.2 : 0));
      } else if (hardFormats.length) {
        const matched = hardFormats.filter((f) => p.primaryFormat === f || (p.formats[f] || 0) >= 3);
        const ratio = matched.length / hardFormats.length;
        formatScore = ratio === 1 ? 1 : (ratio > 0 ? 0.55 : 0);
      }

      let dirPenalty = 1;
      let srcInputMismatch = false;
      let directionMismatch = false;
      let directionPartial = false;
      const { src: dSrc, dst: dDst } = intent.direction || {};
      const audioTextPair = dSrc === "audio" && dDst === "text";
      const textAudioPair = dSrc === "text" && dDst === "audio";
      if (dSrc && dDst && dSrc !== dDst && (FILE_FORMATS[dDst] || SOFT_FORMATS[dDst] || ["code", "markdown"].includes(dDst) || audioTextPair || textAudioPair)) {
        const convKey = dSrc + "->" + dDst;
        const revKey = dDst + "->" + dSrc;
        const hasExactPair = (p.convPairs || []).includes(convKey);
        const hasRevPair = (p.convPairs || []).includes(revKey);
        const crossConvFromSrc = (p.convPairs || []).some((c) => c.startsWith(dSrc + "->") && c !== `${dSrc}->${dSrc}`);
        const isAsrCapable = !p.convPairs.includes("text->audio") && ((p.concepts.asr || 0) >= 1 || (p.inputFormats || []).includes("audio"));
        const isTtsCapable = !p.convPairs.includes("audio->text") && ((p.concepts.tts || 0) >= 1 || p.convPairs.includes("text->audio") || (p.inputFormats || []).includes("text") && (p.outputFormats || []).includes("audio"));
        const audioIn = dSrc === "audio" && (isAsrCapable || ((p.formats.audio || 0) >= 1 && !isTtsCapable));
        const textInForTts = textAudioPair && isTtsCapable;
        const srcIn = hasExactPair || p.inputFormats.includes(dSrc) || crossConvFromSrc || audioIn;
        const dstOut = hasExactPair || p.outputFormats.includes(dDst) || (p.convPairs || []).some((c) => c.endsWith("->" + dDst));
        if (textAudioPair) {
          if (isTtsCapable) {
            dirPenalty = hasExactPair ? 1.35 : 1.12;
            formatScore = 1;
          } else {
            directionMismatch = true;
            dirPenalty = 0.2;
            formatScore = 0;
          }
        } else if (audioTextPair) {
          if (isAsrCapable) {
            dirPenalty = hasExactPair ? 1.35 : 1.12;
            formatScore = 1;
          } else if ((p.formats.audio || 0) >= 1 && !isTtsCapable) {
            directionPartial = true;
            dirPenalty = 0.52;
          } else if (!isTtsCapable) {
            directionMismatch = true;
            dirPenalty = 0.2;
            formatScore = 0;
          } else {
            directionMismatch = true;
            dirPenalty = 0.16;
            formatScore = 0;
          }
        } else if (hasExactPair) {
          if (!srcIn) srcInputMismatch = true;
          dirPenalty = 1.35;
          formatScore = 1;
        } else if (!srcIn) {
          srcInputMismatch = true;
          if (hasRevPair) { dirPenalty = 0.18; directionMismatch = true; }
          else { dirPenalty = 0.22; directionMismatch = true; formatScore = 0; }
        } else if (dSrc === "figma" && dDst === "code") {
          const handlesFigmaIn = p.inputFormats.includes("figma") || p.name.includes("figma");
          if (handlesFigmaIn && p.outputFormats.includes("code")) {
            dirPenalty = 1.12;
            formatScore = 1;
          } else if (p.outputFormats.includes("figma") && !handlesFigmaIn) {
            directionMismatch = true;
            dirPenalty = 0.2;
            formatScore = 0;
          } else {
            directionPartial = true;
            dirPenalty = 0.68;
          }
        } else if (dSrc === "code" && dDst === "figma") {
          const outputsFigma = p.outputFormats.includes("figma") || /figma-generate|to-figma|生成[^。；\n]{0,6}(?:figma|设计稿)|转成[^。；\n]{0,6}设计稿/i.test(p.shortText);
          const handlesCodeIn = p.inputFormats.includes("code") && !p.inputFormats.includes("figma");
          const readsFigmaOnly = p.inputFormats.includes("figma") || /implement-design|^figma$/i.test(p.name);
          if (readsFigmaOnly && !outputsFigma) {
            directionMismatch = true;
            dirPenalty = 0.2;
            formatScore = 0;
          } else if (outputsFigma && (hasExactPair || handlesCodeIn)) {
            dirPenalty = 1.15;
            formatScore = 1;
          } else if (outputsFigma) {
            directionPartial = true;
            dirPenalty = 0.66;
          } else {
            directionMismatch = true;
            dirPenalty = 0.2;
            formatScore = 0;
          }
        } else if (hasRevPair && !srcIn) {
          dirPenalty = 0.18;
          directionMismatch = true;
        } else if (srcIn && dstOut) {
          // Outputs dst in some other pipeline (e.g. HTML->PPT plus PDF), not proven src->dst:
          // partial match, never "直接解决".
          directionPartial = true;
          dirPenalty = 0.66;
          formatScore = Math.max(formatScore, 0.92);
        } else if (srcIn) {
          // Handles the source format (can read/parse PPT) but does not directly emit dst:
          // "部分满足", never "直接解决".
          directionPartial = true;
          dirPenalty = intent.actions.has("convert") ? 0.66 : 0.82;
          formatScore = Math.max(formatScore, 0.55);
        } else {
          // Cannot ingest source format (target-only generator like docx for PPT->Word, or unrelated):
          // not a partial conversion solution; belongs in reference / bridgeItems.
          directionMismatch = true;
          dirPenalty = 0.22;
          formatScore = 0;
        }
      }

      let actionScore = 0.75;
      const queryHasExtract = intent.actions.has("extract") || intent.actions.has("convert");
      if (queryHasExtract && intent.formatHits.pdf && intent.formatHits.excel) {
        if (p.formats.pdf >= 3 && p.concepts.doc_extract) actionScore = 1;
        else if (p.formats.excel >= 3 && !p.formats.pdf) actionScore = 0.15;
        else actionScore = 0.4;
      }

      const primarySignal = capabilityQ.length
        ? (capCoverage * 0.44 + medCoverage * (mediumQ.length ? 0.1 : 0) + bmNorm * 0.28 + Math.min(1, dot * 1.4) * 0.12 + nameMatch * 0.06)
        : (bmNorm * 0.48 + Math.min(1, dot * 1.45) * 0.3 + medCoverage * 0.1 + nameMatch * 0.12);
      // Raw lexical coverage over non-overlapping domain tokens (including nouns outside
      // preset concept groups like 账本核对 / 明细). Computed BEFORE action/format/medium
      // penalties below so an ASR tool mentioning "翻译" still gets discounted properly.
      const lexHits = [];
      let lexHitWeight = 0;
      for (const { t, wt } of lexUsedSpans) {
        const f = p.bm25[t] || 0;
        if (!f) continue;
        if (isLatinToken(t) && !p.textField.includes(t) && f < 2.5) continue;
        lexHits.push(t);
        lexHitWeight += wt * Math.min(1, 0.55 + f / 8);
      }
      const lexCoverage = lexTotalWeight > 0 ? lexHitWeight / lexTotalWeight : 0;
      let lexLifted = 0;
      if (lexCoverage >= 0.55 && lexHits.length >= 1 && !directionMismatch) {
        const lexSignal = 0.34 + lexCoverage * 0.42;
        if (primarySignal < lexSignal) lexLifted = (lexSignal - primarySignal) * Math.min(1, (lexCoverage - 0.45) * 2.2);
      }
      // Surface additional domain terms that literally appear in title/tags/summary
      // (weight >= 0.5 tokens outside the concept lexicon) as visible match evidence.
      const shownTerms = [...lexHits];
      for (const [t, qw] of [...qTokenMap.entries()].sort((a, b) => b[1] - a[1])) {
        if (shownTerms.length >= 5) break;
        if (qw < 0.5 || GENERIC_STOP.has(t) || shownTerms.includes(t)) continue;
        if (!p.textField.includes(t)) continue;
        if (shownTerms.some((u) => u.includes(t) || (t.length <= 2 && u.includes(t)))) continue;
        shownTerms.push(t);
      }
      let rel = primarySignal + lexLifted + formatScore * 0.085 + actionScore * 0.035;
      let semanticCos = 0;
      if (semanticById) {
        const sem = semanticById.get(p.id);
        if (sem) {
          semanticCos = sem.cos || 0;
          // Bounded semantic lift: boosts conceptual matches missing from the keyword lexicon
          // without overriding hard format/direction/exclusion penalties below.
          const semStrength = Math.max(0, Math.min(1, (sem.z - 2.2) / 2.8)) * Math.max(0, Math.min(1, (sem.cos - 0.51) / 0.12));
          const baseRel = rel;
          const lift = Math.min(0.2, semStrength * 0.17 + (sem.cos >= 0.52 ? 0.018 : 0));
          rel = Math.max(rel, baseRel + (1 - baseRel) * lift);
        }
      }

      if (capabilityQ.length >= 1) {
        if (capabilityQ.length >= 2 && capCoverage < 0.85) rel *= Math.min(1, 0.34 + capCoverage * 0.78);
        else if (capCoverage < 0.28) rel *= 0.34;
        else if (capCoverage < 0.5) rel *= 0.66;
        if (mediumQ.length && medCoverage === 0 && capabilityQ.length === 1 && mediumQ.length === 1 && bmNorm < 0.25) {
          rel *= 0.55;
        }
      }

      if (intent.wantsHtmlSlides) rel *= formatScore === 1 ? 1.15 : 0.35;
      else if (formatScore === 0 && hardFormats.length) rel *= 0.38;
      if (queryHasExtract && intent.formatHits.pdf && intent.formatHits.excel && actionScore < 0.3) rel *= 0.3;
      // Out-of-domain guard: if a long CJK query decomposes ONLY into low-weight
      // character bigram fragments (no entity >=0.85 and no domain concept), a single
      // accidental bigram match ("量子" in a lens-coating query) must not pass the floor.
      if (qConceptIds.length === 0 && hardFormats.length === 0 && maxQueryTokenWeight <= 0.5 && qTokens.length >= 3) {
        rel *= 0.25;
      }

      let excluded = false;
      let unmetConstraints = [];
      if (mediumQ.length && medCoverage === 0) {
        unmetConstraints = mediumQ.map((c) => FMT_SHORT_MAP[c] || FILE_FORMATS[c]?.label || c);
      }
      if (hardFormats.length && formatScore === 0) {
        unmetConstraints = [...new Set([...unmetConstraints, ...hardFormats.map((f) => FMT_SHORT_MAP[f] || FILE_FORMATS[f]?.label || f)])];
      }
      if (directionPartial && dDst) {
        const dstShort = FMT_SHORT_MAP[dDst] || dDst;
        const srcShort = FMT_SHORT_MAP[dSrc] || dSrc || "";
        const hasDstOut = p.outputFormats.includes(dDst) || (p.convPairs || []).some((c) => c.endsWith("->" + dDst));
        const msg = hasDstOut && dSrc ? `缺 ${srcShort}→${dstShort} 直接转换` : `缺 ${dstShort} 导出`;
        unmetConstraints = [...new Set([...unmetConstraints.filter((u) => u !== dstShort && u !== (FMT_LABEL_MAP[dDst] || "")), msg])];
      }
      if (directionMismatch) {
        unmetConstraints = [`缺 ${FMT_SHORT_MAP[dSrc] || dSrc}→${FMT_SHORT_MAP[dDst] || dDst} 转换`];
      }
      if (intent.htmlOnlyExcl && p.isHtmlSlides) excluded = true;
      if (intent.safeDepsOnly) {
        const depText = (p.deps || []).join(" ");
        if (/联网|API Key/i.test(depText)) excluded = true;
      }
      for (const ex of intent.excludeTerms) {
        if (/html|网页/.test(ex) && p.isHtmlSlides) excluded = true;
        if (/ocr|扫描/.test(ex) && (p.concepts.ocr || 0) >= 8 && (p.prominence.ocr || 0) >= 0.25) excluded = true;
        if (/爬虫/.test(ex) && p.hasScrape && Object.keys(p.formats).length === 0) excluded = true;
      }
      for (const fmtKey of (intent.formatExclusions || [])) {
        if (fmtKey === "ppt" && p.isHtmlSlides) continue;
        if (p.primaryFormat === fmtKey || (p.formats[fmtKey] || 0) >= 6) excluded = true;
      }
      const seoOptimizeQuery = /提升.*排名|提高.*排名|搜索排名|排名.*提升|优化.*seo|seo.*优化|搜索引擎优化/.test(intent.q);
      if (seoOptimizeQuery && !asksAiSeoText(intent.q)) {
        // Monitoring/drift tracking or pure URL-index submission tools do not execute ranking optimization
        const isMonitorOnly = /漂移|drift|基线对比|回归检测|监控seo|seo监控/.test(p.shortText) && !/提升排名|外链建设|优化策略|优化建议/.test(p.shortText);
        if (isMonitorOnly) rel *= 0.68;
      }
      const asksAiSeo = /chatgpt|ai 搜索|ai 推荐|ai 引用|大模型推荐|ai 回答|geo/i.test(intent.q);
      if (!asksAiSeo && (p.prominence.ai_seo || 0) > (p.prominence.seo || 0) * 0.9 && (p.prominence.ai_seo || 0) >= 0.14) {
        rel *= 0.55;
      }
      if (seoOptimizeQuery && !asksAiSeo && (p.prominence.ai_seo || 0) >= 0.12 && /ai 回答|ai 搜索|ai 引用|chatgpt|perplexity/i.test(p.shortText)) {
        rel *= 0.5;
      }
      if (seoOptimizeQuery) {
        const hasRankLift = /提升排名|提高排名|排名提升|排名优化|外链|反向链接|收录策略|收录方案/i.test(p.shortText);
        if (hasRankLift) rel *= 1.16;
        else if (/内容简报|内容大纲|全站seo分析/i.test(p.shortText)) rel *= 0.84;
      }
      // Web scraping vs offline office-file parsing are different tasks even if both mention "extract".
      if (intent.actions.has("scrape") && !(p.concepts.scrape >= 1) && ["pdf", "word", "ppt", "excel"].includes(p.primaryFormat)) {
        rel *= 0.5;
      }
      if ((capabilityQ.includes("stats") || capabilityQ.includes("data_analysis")) && !/token|用量/i.test(intent.q) && /token\s*(用量|统计|数)/i.test(p.shortText)) {
        rel *= 0.5;
      }
      // Newsletter style-guide builders are not weekly status report writers.
      if (capabilityQ.includes("office_comms") && !/newsletter|通讯风格|写作风格|文风/i.test(intent.q) && /写作规范|写作风格|文风/i.test(p.shortText) && (p.prominence.office_comms || 0) < 0.6) {
        rel *= 0.65;
      }
      if (/写|起草|撰写/.test(intent.q) && capabilityQ.includes("tech_doc") && /需求验证|前提质疑|构思模糊/i.test(p.shortText) && !/prd|需求文档|产品需求/i.test(p.shortText)) {
        rel *= 0.68;
      }
      // Drafting a concrete PRD/spec document differs from open-ended startup idea
      // validation ("office hours"), even when both mention product and design docs.
      if (/需求文档|需求说明|产品需求|\bprd\b/.test(intent.q) && /写|起草|撰写|编写/.test(intent.q)) {
        const textForPrd = p.shortText + " " + p.name;
        if (/office hours|办公时间|创业构思|产品构思|头脑风暴|前提质疑|需求与设计.*尚未|is this worth building|brainstorm/i.test(textForPrd)) {
          rel *= 0.34;
        }
      }
      if (capabilityQ.includes("tech_doc") && /readme|markdown|目录|仓库文档|项目文档/i.test(intent.q) && /llms\.txt|查找最新技术文档|抓取.*文档/i.test(p.shortText)) {
        rel *= 0.4;
      }
      if (capabilityQ.includes("tech_doc") && /readme|docs\s*目录|markdown\s*说明|项目文档|仓库文档/i.test(intent.q)) {
        const directRepoDocs = /readme|docs\s*目录|markdown|文档结构|adr|项目文档/i.test(p.shortText);
        const specOrIdea = /拆解为可追溯的\s*epic|epic|创业或副项目|产品构想|yc\s*式|办公时间/i.test(p.shortText);
        if (directRepoDocs && !specOrIdea) rel *= 1.16;
        else if (specOrIdea) rel *= 0.56;
      }
      if (intent.actions.has("review") && /代码|code|pr\b/i.test(intent.q) && !/漏洞|安全|security/.test(intent.q)) {
        const crProm = p.prominence.code_review || 0;
        if (crProm < 0.18) {
          if (/编写拉取请求|生成.*pr.*正文|盯守 pr|持续跟踪.*ci|创建.*pr/i.test(p.shortText)) rel *= 0.42;
          else if (capCoverage < 0.25) rel *= 0.6;
        } else if (capCoverage > 0) {
          rel *= 1 + Math.min(0.12, crProm * 0.18);
        }
      }
      // Reviewing changes for bugs/bad smells vs managing git branches/commits.
      if (/bug|坏味道|异味|缺陷/i.test(intent.q) || (/改动/.test(intent.q) && /看看|检查|审查|评审|意见|问题/.test(intent.q))) {
        if ((p.prominence.git_branch || 0) >= 0.4 && (p.prominence.code_review || 0) < 0.35) rel *= 0.52;
        if ((p.concepts.code_review || 0) >= 1) rel *= 1.12;
      }
      // Polishing AI-sounding text ("机器翻译腔") is style rewriting, not translation.
      if (/ai\s*腔|ai\s*味|翻译腔|机器腔|自然口语化|去.{0,3}ai|像人话/i.test(intent.q)) {
        if ((p.concepts.translate || 0) >= 1 && (p.prominence.translate || 0) > (p.prominence.humanize || 0) * 1.2) rel *= 0.5;
        if ((p.prominence.humanize || 0) >= 0.18 && (p.concepts.humanize || 0) >= 2) rel *= 1.35;
        if (/语音|tts|音色|配音|朗读|voice/i.test(p.name + " " + p.shortText.slice(0, 80)) && (p.prominence.humanize || 0) < 0.35) rel *= 0.5;
        if (/去ai味|去 ai 味|ai 腔|ai 味|中文润色/.test(p.shortText)) rel *= 1.3;
      }
      // Searching for an existing skill vs executing a domain task directly.
      if (explicitSkillDiscovery || /现成.*(?:skill|技能)|找个.*(?:skill|技能)|(?:skill|技能).{0,8}(?:推荐|安装|有没有)/i.test(intent.q)) {
        if (/寻找或安装技能|技能发现|find-skills|skills\s*cli\s*检索/i.test(p.shortText + " " + p.name)) rel *= 4.5;
        else if (p.primaryFormat === "pdf" && !/寻找.*技能/.test(p.shortText)) rel *= 0.55;
      }
      // Fetching an article body vs growing a WeChat official account.
      if (/公众号/.test(intent.q) && /抓取|保存|下载|导出|markdown/i.test(intent.q) && /正文|图片|文章/i.test(intent.q)) {
        if (/起号|冷启动|定位、选题|运营复盘|涨粉/.test(p.shortText)) rel *= 0.4;
        if (/markdown/.test(p.shortText) && /公众号/.test(p.shortText)) rel *= 1.2;
      }
      if (/cookie/i.test(intent.q) && /同步|导出|导入|登录态|云端/i.test(intent.q)) {
        if (/cookie|登录态/.test(p.shortText)) rel *= 1.4;
        else if ((p.prominence.browser || 0) > 0.3) rel *= 0.48;
      }
      // Office comms: direct weekly-report / announcement writing beats WeChat account management or style extraction
      if (capabilityQ.includes("office_comms") && /周报|通知/.test(intent.q)) {
        if (/周报|状态报告|3p 更新|newsletter/i.test(p.shortText) && (p.prominence.office_comms || 0) >= 0.3) rel *= 1.2;
        if (/公众号运营|评论互动|热点采集/i.test(p.shortText) && (p.prominence.office_comms || 0) < 0.5) rel *= 0.62;
        if (/改稿|润色|文风|写作风格/i.test(p.shortText) && (p.prominence.humanize || 0) >= 0.25) rel *= 0.7;
      }
      if (capabilityQ.includes("cli") && !(p.concepts.cli >= 1) && capCoverage < 0.8) {
        rel *= 0.62;
      }
      // Clicking/filling browser forms is GUI operation, not DevTools debugging/profiling.
      const browserGuiQuery = /点击|填表|填写表单|表单/.test(intent.q) && !/测试|调试|性能|日志|审计/.test(intent.q);
      if (browserGuiQuery && (p.prominence.browser || 0) > 0) {
        const shortHead = p.shortText.slice(0, 220);
        if (/devtools|性能分析|控制台日志|检查\s*dom|调试网页/i.test(shortHead) && !/点击|填表|表单填写/.test(shortHead)) {
          rel *= 0.68;
        }
      }

      // Main-focus alignment: penalize tools where the query's main capability is a side mention.
      // e.g. query is scraping (scrape) and skill is primarily browser clicking (browser).
      const mainCapQ = capabilityQ.filter((c) => !["doc_extract", "cli", "stats", "clean_data"].includes(c));
      if (mainCapQ.length === 1) {
        const mq = mainCapQ[0];
        const qProm = p.prominence[mq] || 0;
        if (qProm < 0.22) {
          // Check whether a dominant non-queried capability takes the focus
          const dominant = Object.entries(p.prominence)
            .filter(([c]) => !mainCapQ.includes(c) && !MEDIUM_CONCEPTS.has(c) && c !== "doc_extract")
            .sort((a, b) => b[1] - a[1])[0];
          if (dominant && dominant[1] >= 0.36 && dominant[1] > qProm * 1.8) rel *= 0.62;
        }
      }

      const textTranslateQuery = intent.actions.has("translate") && !/音频|语音|录音|播客|视频.*字幕/.test(intent.q);
      const isAsrPrimary = (p.concepts.asr || 0) >= 8 && !((p.concepts.translate || 0) > (p.concepts.asr || 0) * 1.4);
      const textDocQuery = /文章|文本|文档|书|文字|内容|网页|markdown/.test(intent.q);
      if (textTranslateQuery && textDocQuery && isAsrPrimary) rel *= 0.25;

      if (intent.actions.has("create") && !intent.actions.has("review")) {
        if ((p.prominence.design_brand || 0) >= 0.35) rel *= 0.55;
      }

      if (!intent.actions.has("summarize") && (intent.actions.has("merge") || qConcepts.has("ocr"))) {
        if ((p.prominence.summarize || 0) >= 0.25) rel *= 0.45;
      }
      if (capabilityQ.length === 1 && capCoverage > 0 && capCoverage < 0.55) rel *= 0.85;
      // Platform-specific sub-skills (e.g. Bing/IndexNow URL submission) should not outrank
      // general solutions when the user never mentioned that specific platform.
      const NARROW_PLATFORMS = [
        { id: "bing", re: /bing|必应|indexnow/ },
        { id: "baidu", re: /baidu|百度/ },
        { id: "yandex", re: /yandex/ },
        { id: "ahrefs", re: /ahrefs/ },
        { id: "semrush", re: /semrush/ },
      ];
      for (const np of NARROW_PLATFORMS) {
        if (!np.re.test(intent.q) && np.re.test(p.name + " " + p.shortText.slice(0, 60))) {
          rel *= 0.66;
        }
      }
      if (p.nonCanonical) rel *= 0.88;
      if (intent.wantsPromptOptimize || intent.wantsPromptDebug) {
        const targetText = p.shortText;
        const doesPromptOpt = /优化|改进|润色|调优|重构|optimiz|improv|refin/i.test(targetText) && (p.concepts.prompt || 0) >= 2;
        const doesPromptDebug = /调试|排查|诊断|偏离|稳定|debug|troubleshoot/i.test(targetText);
        if (intent.wantsPromptOptimize && !doesPromptOpt && !(intent.wantsPromptDebug && doesPromptDebug)) rel *= 0.66;
        if (intent.wantsPromptDebug && !doesPromptDebug && !doesPromptOpt) rel *= 0.62;
        if (/提示词库|查找.*提示词|检索模板|prompts\.chat|提示词模板库/.test(targetText)) rel *= 0.55;
      }
      if (intent.wantsBrowserDebug) {
        const targetText = p.shortText + " " + (p.bm25["console"] ? "console" : "") + " " + (p.bm25["devtools"] ? "devtools" : "");
        if (/console|控制台|devtools|网络请求|network request/.test(targetText)) rel *= 1.28;
        else if ((p.prominence.browser || 0) >= 0.28) rel *= 0.72;
      }
      if (intent.wantsCommitMessage) {
        const targetText = p.shortText + " " + (p.bm25["conventional"] ? "conventional" : "");
        if (/提交信息|commit message|conventional commit|生成.*commit|提交记录/.test(targetText)) rel *= 1.25;
        if (/工具链配置|commitlint.*配置|分支.*版本管理|版本号|分支管理/.test(targetText) && !/直接输出|生成.*提交信息/.test(targetText)) rel *= 0.76;
      }
      if (intent.wantsTemplateFillEdit) {
        if (p.primaryFormat === "ppt" && /版式|溢出|编辑|修改|填槽|填充|填入/.test(p.shortText)) rel *= 1.18;
        if (/spec\.json|结构解析|解析模板结构/.test(p.shortText) && !/修改|编辑/.test(p.shortText)) rel *= 0.85;
      }
      if (intent.wantsSecurityVulnAudit) {
        if ((p.prominence.security_hardening || 0) >= 0.18) rel *= 0.58;
        if ((p.prominence.security || 0) >= 0.28 && (p.prominence.code_review || 0) >= 0.2) rel *= 1.06;
      }
      if (intent.wantsInternalCommsWrite) {
        if (p.primaryFormat === "video" || /短视频|周报.*视频|转.*视频/.test(p.shortText)) rel *= 0.42;
        if (/公众号运营|评论互动|热点采集|起号/.test(p.shortText) && !/内部沟通|内部通知/.test(p.shortText)) rel *= 0.52;
        if (/状态报告|status report|internal comms|内部沟通/.test(p.textField)) rel *= 1.18;
      }
      if ((capabilityQ.includes("stats") || capabilityQ.includes("data_analysis")) && /python|数据集|统计分析/.test(intent.q)) {
        if ((p.prominence.data_analysis || 0) >= 0.28) rel *= 1.2;
        if (/药物|医药|法规|临床|生物|化学|文献|分子/.test(p.shortText)) rel *= 0.55;
        if (/散点图|可视化|图表/.test(p.shortText) && (p.prominence.data_viz || 0) >= 0.2) rel *= 0.85;
      }
      if (/readme|docs\s*目录|markdown.*文档/i.test(intent.q) && (p.concepts.tech_doc || 0) >= 1) {
        const targetText = p.shortText;
        if (/prd|用户故事|需求分析|需求文档|产品需求/.test(targetText) && !/readme/.test(targetText)) rel *= 0.5;
        if (/adr|readme/i.test(targetText) && !/api 文档|openapi/i.test(targetText)) rel *= 1.12;
      }

      if (semanticCos > 0 && !excluded && semanticById) {
        const sem = semanticById.get(p.id);
          const capAligned = !capabilityQ.length || capCoverage >= 0.45;
        // Action alignment guard: a query asking for review/translate/merge should not boost
        // skills whose primary action is implementation/writing even if words overlap.
        const primaryActs = intent.actions || new Set();
        const actionConflict = (primaryActs.has("review") && !/审查|评审|review|audit|检查/i.test(p.shortText + " " + p.name))
          || (primaryActs.has("translate") && (p.prominence.translate || 0) < 0.25)
          || (primaryActs.has("merge") && !/合并|merge/i.test(p.shortText));
        const semTargetRel = (40 + Math.max(0, sem.cos - 0.48) * (capAligned ? 520 : 220)) / 100;
        if (sem.cos >= 0.52 && !intent.wantsHtmlSlides && !actionConflict) {
          // Semantic floor applies only after keyword penalties; hard format mismatch and direction still gate it.
          const formatGate = hardFormats.length ? (formatScore >= 0.55 ? 1 : (formatScore > 0 ? 0.72 : 0.32)) : 1;
          const mediumGate = mediumQ.length && medCoverage === 0 ? 0.72 : 1;
          // A vector model can confuse closely-related compounds (e.g. 量子引力 vs 量子计算).
          // Without any shared core concept, cap semantic-only lift so missing key terms
          // land in the partial band instead of direct 80+ scores.
          const rawCeiling = (capAligned ? semTargetRel : Math.min(0.56, semTargetRel)) * formatGate * mediumGate;
          const ceiling = (sharedConcepts.length === 0 && capCoverage < 0.5) ? Math.min(rawCeiling, 0.56) : rawCeiling;
          if (rel < 0.15) {
            // Low lexical overlap: semantic evidence drives recall directly.
            rel = Math.max(rel, ceiling);
          } else if (ceiling > rel) {
            // Both keyword and semantic signals hit: modest semantic lift only, never flatten lexical gaps.
            rel = rel + (ceiling - rel) * 0.165;
          }
        }
      }
      rel *= dirPenalty;
      rel = excluded ? 0 : Math.max(0, rel > 1 ? 1 + Math.log(rel) * 0.2 : rel);
      // 1) Domain recognition ("歌曲识别", "OCR 文字识别", etc.) requires recognition action,
      // not mere topic overlap (扒谱/分轨 != 识曲). Speech-to-text phrasing like "语音识别转文字"
      // is an ASR conversion query, handled by the transcript rules below.
      const isSpeechTranscribeQ = /语音|录音|音频|说话|人声/.test(intent.q) && /转文字|转成文字|转写|转录|文字稿|逐字稿|字幕/.test(intent.q);
      const isRecognizeQuery = !isSpeechTranscribeQ && /识别|辨认|识曲|听歌识曲/.test(intent.q);
      const hasRecognizeAction = /识别|识曲|辨认|鉴定|指纹|recogniz|identif|detect|fingerprint|shazam|acoustid|classify/i.test(p.shortText);
      let recognizeGap = false;
      if (!excluded && isRecognizeQuery && !hasRecognizeAction) {
        if (sharedConcepts.length === 0 || capCoverage < 0.5) {
          recognizeGap = true;
        }
      }
      // 2) Speech-to-text transcript requests: pure audio denoise/edit tools only partially
      // help (missing 文字转写); non-audio false friends (gene transcription) are excluded.
      const wantsTranscriptText = /录音|音频|语音|会议|说话|访谈|播客/.test(intent.q)
        && !/文本转语音|文字转语音|语音合成|语音朗读|转成语音|转为语音|合成语音/.test(intent.q)
        && /转成|转换|转写|转录|转为|提取/.test(intent.q)
        && /转成?文字|转为文字|转换(?:成|为)?文字|转写|转录|文字稿|文稿|逐字稿|字幕文件|提取文字|提取文本/.test(intent.q)
        && !/字幕翻译/.test(intent.q);
      const hasTranscribeOutput = /语音转|录音转|音频转|转写|转录|听写|逐字稿|字幕文件|输出文本|产出文本|asr|whisper|transcri/i.test(p.shortText)
        && !/转录组|转录因子|基因转录/.test(p.shortText);
      let transcriptPartial = false;
      if (!excluded && wantsTranscriptText && !hasTranscribeOutput && (p.concepts.asr || 0) < 1) {
        const touchesAudio = (p.formats.audio || 0) >= 2 || /音频|录音|人声|语音/.test(p.shortText);
        if (touchesAudio) {
          transcriptPartial = true;
          if (rel > 0.42) rel = 0.28 + (rel / Math.max(0.43, rel)) * 0.12;
          else rel = Math.min(0.4, rel);
          if (unmetConstraints.length < 2) unmetConstraints = [...new Set([...unmetConstraints, "文字转写"])];
        } else {
          excluded = true;
          rel = 0;
        }
      }
      if (recognizeGap) {
        if (rel > 0.16) rel = 0.16;
        unmetConstraints = [...new Set([...unmetConstraints.filter((u) => !u.startsWith("缺")), "缺 识别能力"])];
      }
      // OCR-image text extraction: skills without OCR capability (plain docx/URL text
      // extractors) only partially help; keep honest partial label with explicit gap.
      if (!excluded && ocrImageQuery && (p.concepts.ocr || 0) < 1) {
        if (rel > 0.34) rel = 0.34 * (rel / Math.max(rel, 0.01));
        rel = Math.min(rel, 0.32);
        unmetConstraints = [...new Set([...unmetConstraints.filter((u) => !u.startsWith("缺")), "OCR 文字识别"])];
      }
      const medMiss = mediumQ.length > 0 && medCoverage === 0 && !directionPartial;
      scored.push({ p, rel, semanticBoosted: semanticCos >= 0.52, sharedConcepts: sharedConcepts.slice(0, 5), lexHits, shownTerms, weakLexicalOnly: false, partialTermCoverage: false, recognizeGap, lexCoverage, capCoverage, medMiss, excluded, unmetConstraints, directionMismatch, directionPartial });
    }

    for (const s of scored) {
      if (s.excluded || s.rel < 0.08) { s.rel100 = 0; continue; }
      // Tier-separated mapping: exact conversion pairs land ~80-92, partial source-only
      // candidates land ~38-57, direction mismatches land ~20-35. This keeps "综合匹配分"
      // aligned with matchTier under default composite sort without hard-sorting tricks.
      let mapped;
      if (s.recognizeGap) {
        mapped = 14 + Math.min(1, Math.max(0, s.rel) / 0.16) * 10;
      } else if (s.directionMismatch) {
        mapped = 20 + Math.min(15, Math.max(0, s.rel) * 40);
      } else if (s.directionPartial) {
        mapped = 38 + Math.min(1, Math.max(0, s.rel) / 0.85) * 19;
      } else if (intent.direction?.src && intent.direction?.dst && (s.p.convPairs || []).includes(`${intent.direction.src}->${intent.direction.dst}`)) {
        // Exact src->dst conversion pair proven in body: never sink below direct-match band.
        mapped = 74 + Math.min(1, Math.max(0, s.rel)) * 8;
      } else if (s.rel <= 1) {
        mapped = Math.pow(Math.max(0, s.rel), 1.05) * 78;
      } else {
        mapped = 78 + (1 - Math.exp(-(s.rel - 1) * 1.6)) * 19;
      }
      s.rel100 = Math.round(Math.max(10, Math.min(98, mapped)));
    }
    return { intent, scored };
  }
}

export function buildGroundedReasonLocal(row, intent, sharedConcepts) {
  const needs = safeJson(row.needs).map(String).filter((n) => n && !/[\p{Extended_Pictographic}]/u.test(n));
  const CONCEPT_CN = {
    pdf: "PDF", ocr: "OCR 识别", excel: "Excel 表格", ppt: "PPT 演示", word: "Word 文档", doc_extract: "内容提取",
    summarize: "摘要总结", stats: "统计汇总", data_analysis: "数据分析", tdd: "测试驱动开发", test_qa: "自动化测试",
    code_review: "代码审查", security: "安全与漏洞审查", security_hardening: "安全加固", git_merge: "分支合并与 PR",
    git_branch: "Git 分支管理", playwright: "Playwright 测试", browser: "浏览器自动化", scrape: "网页抓取",
    mcp: "MCP 服务开发", skill_dev: "技能包编写", prompt: "提示词优化", api_design: "API 接口设计", deploy: "项目部署",
    cicd: "CI/CD 流水线", frontend_ui: "前端界面设计", anti_template: "非模板化设计", react: "React 开发",
    figma: "Figma 设计", video: "视频制作", motion_code: "程序化视频动画", captions: "字幕生成", asr: "语音转文字",
    image_gen: "封面与插画生成", translate: "翻译", book: "整本翻译", humanize: "去 AI 味改写", copywrite: "营销文案",
    tech_doc: "技术文档写作", seo: "搜索引擎优化", ai_seo: "AI 搜索品牌曝光", paper: "文献与论文", citation: "参考文献管理",
    diagram: "架构图与流程图", data_viz: "数据可视化图表", resume: "简历与面试", obsidian: "Obsidian 笔记", cli: "命令行操作",
    merge_split: "合并拆分", clean_data: "数据清洗", filter_excel: "条件筛选", html: "网页 HTML",
  };
  if (sharedConcepts && sharedConcepts.length) {
    const names = sharedConcepts.slice(0, 3).map((c) => CONCEPT_CN[c] || c);
    return `匹配能力：${names.join("、")}`;
  }
  if (needs.length) return `适用场景：${needs[0].replace(/[。.]$/, "")}`;
  return `命中检索词，所属领域：${row.category || "通用"}`;
}

function matchStrengthTier(rel100) {
  if (rel100 >= 78) return "high";
  if (rel100 >= 58) return "medium";
  return "weak";
}

const CONCEPT_CN_LABELS = {
  pdf: "PDF", ocr: "OCR 识别", excel: "Excel 表格", ppt: "PPT 演示", word: "Word 文档", doc_extract: "内容提取",
  summarize: "摘要总结", stats: "统计汇总", data_analysis: "数据分析", tdd: "测试驱动开发", test_qa: "自动化测试",
  code_review: "代码审查", security: "安全与漏洞审查", security_hardening: "安全加固", git_merge: "分支合并与 PR",
  git_branch: "Git 分支管理", playwright: "Playwright 测试", browser: "浏览器自动化", scrape: "网页抓取",
  mcp: "MCP 服务开发", skill_dev: "技能包编写", prompt: "提示词优化", api_design: "API 接口设计", deploy: "项目部署",
  cicd: "CI/CD 流水线", frontend_ui: "前端界面设计", anti_template: "非模板化设计", react: "React 开发",
  tailwind: "CSS/样式", figma: "Figma 设计", video: "视频制作", motion_code: "程序化视频动画", video_edit: "视频剪辑",
  render_export: "渲染导出", captions: "字幕生成", asr: "语音转文字", image_gen: "图片与插画生成",
  tts: "文本转语音", secret_leak: "密钥泄露扫描",
  design_brand: "品牌与配色规范", translate: "翻译", book: "整本翻译", humanize: "去 AI 味改写", copywrite: "营销文案",
  tech_doc: "技术文档写作", office_comms: "职场沟通文案", seo: "搜索引擎优化", ai_seo: "AI 搜索品牌曝光",
  paper: "文献与论文", citation: "参考文献管理", diagram: "架构图与流程图", data_viz: "数据可视化图表",
  resume: "简历与面试", obsidian: "Obsidian 笔记", cli: "命令行操作", merge_split: "合并拆分",
  clean_data: "数据清洗", highlight: "异常标红/高亮", filter_excel: "条件筛选", html: "网页 HTML",
};

const SECTION_LABELS = {
  overview: "概述", usage: "用法/流程", io: "输入输出", deps: "依赖/安装", security: "安全/限制", rest: "正文",
};

export function findBodyMatches(profile, queryText, { max = 2 } = {}) {
  const bodyTextRaw = profile?.bodyText || "";
  const bodyText = bodyTextRaw.toLowerCase();
  if (!bodyText) return [];
  const spans = profile.sectionSpans || [];
  const rawLower = String(queryText || "").toLowerCase();
  const latinRuns = (rawLower.match(/[a-z][a-z0-9_-]{2,}/g) || []);
  const tokens = [...new Set([
    ...latinRuns,
    ...tokenizeForBm25(queryText).filter((t) => t.length >= 2),
    ...Object.keys(CONCEPT_CN_LABELS).filter((c) => rawLower.includes(c)),
  ])].filter((t) => !/^(office|tech_doc|code_review|data_viz|git_merge|git_branch|test_qa|clean_data|doc_extract|merge_split|image_gen|motion_code|ai_seo|api_design|frontend_ui|design_brand|security_hardening|skill_dev|data_analysis|video_edit|render_export)$/.test(t))
    .sort((a, b) => b.length - a.length);
  const shortMeta = (profile.shortText || "") + " " + (profile.textField || "");
  const found = [];
  for (const tok of tokens) {
    const tl = tok.toLowerCase();
    if (shortMeta.includes(tl)) continue;
    let idx = bodyText.indexOf(tl);
    if (idx !== -1 && /^[a-z]/.test(tl)) {
      let probe = idx;
      while (probe !== -1) {
        const b = probe > 0 ? bodyText[probe - 1] : " ";
        const a = probe + tl.length < bodyText.length ? bodyText[probe + tl.length] : " ";
        if (!/[a-z0-9]/.test(b) && !/[a-z0-9]/.test(a)) { idx = probe; break; }
        probe = bodyText.indexOf(tl, probe + 1);
      }
      if (probe === -1) idx = -1;
    }
    if (idx === -1) continue;
    const sp = spans.find((s) => idx >= s.start && idx < s.end) || { key: "rest" };
    const start = Math.max(sp.start, idx - 34);
    const end = Math.min(sp.end, idx + tl.length + 66);
    const excerpt = bodyTextRaw.slice(start, end).replace(/\s+/g, " ").trim();
    if (excerpt.length < 8) continue;
    found.push({
      section: sp.key,
      sectionLabel: SECTION_LABELS[sp.key] || "正文",
      keyword: tok,
      excerpt: (start > sp.start ? "…" : "") + excerpt + (end < sp.end ? "…" : ""),
    });
    if (found.length >= max) break;
  }
  return found;
}

function isOfflineSafeItem(s, rowCapabilities) {
  const caps = s.capabilities || rowCapabilities;
  if (caps && typeof caps.offlineSafe === "boolean") return caps.offlineSafe;
  return !(s.deps || []).some((d) => /API Key|联网/i.test(d));
}

// Hard metadata filters evaluated during recall (never relaxed by candidate backfill).
export function matchesRecallFilters(item, row, filters = {}, profile = null) {
  if (!filters) return true;
  if (filters.category && item.category !== filters.category) return false;
  if (filters.runtime && item.runtime !== filters.runtime) return false;
  if (filters.verification === "install_verified" && !(item.installVerified || (item.verification?.state === "install_verified") || (row?.install_verified_at && row?.install_last_status !== "failed"))) return false;
  if (filters.verification === "verified_only" && (item.verification?.state || row?.verification_state) === "needs_review") return false;
  if (filters.verification === "install_checked" && (item.verification?.state || row?.verification_state) !== "install_checked" && !item.installVerified) return false;
  if (filters.risk && (item.riskLevel || row?.risk_level || "unaudited") !== filters.risk) return false;
  if (filters.tier && item.matchTier && item.matchTier !== filters.tier) return false;
  if (filters.minStars && (item.stars || row?.stars || 0) < Number(filters.minStars)) return false;
  if (filters.minScore && (item.scores?.total || 0) < Number(filters.minScore)) return false;
  if (filters.safeDeps === true || filters.safeDeps === "1") {
    if (!isOfflineSafeItem(item, row?.capabilities)) return false;
  }
  if (filters.platform) {
    const plats = item.platforms || row?.platforms || filters.rowPlatforms?.get?.(item.id) || [];
    if (!plats.includes(filters.platform)) return false;
  }
  const kw = String(filters.keyword || filters.q || "").trim().toLowerCase();
  if (kw) {
    const toks = kw.split(/\s+/).filter(Boolean);
    const metaHay = `${item.name} ${item.summary} ${(item.tags || []).join(" ")} ${(item.needs || []).join(" ")} ${item.repo}`.toLowerCase();
    const bodyHay = profile?.bodyText ? profile.bodyText.toLowerCase() : String(row?.skill_md || "").slice(0, 32000).toLowerCase();
    const fullHay = metaHay + " " + bodyHay;
    if (!toks.every((t) => fullHay.includes(t))) return false;
  }
  return true;
}

function parseRowCaps(row) {
  if (!row?.capabilities_json) return undefined;
  try { return JSON.parse(row.capabilities_json); } catch { return undefined; }
}

export function withUnifiedMatchScore(item, rel100) {
  const baseTotal = item.scores?.composite ?? item.scores?.total ?? 0;
  const blended = Math.max(0, Math.min(100, Math.round(rel100 * 0.65 + baseTotal * 0.35)));
  return {
    ...item,
    scores: { ...item.scores, composite: baseTotal, total: blended },
    matchScore: blended,
  };
}

export function rankByRelevanceBands(pool) {
  return [...pool].sort((a, b) => b.scores.total - a.scores.total || b.scores.relevance - a.scores.relevance);
}

const ECO_CLIENT_DEFS = {
  claude: {
    label: "Claude",
    aliases: ["claude", "claudecode"],
    officialRepos: (r) => r === "anthropics/skills" || r === "anthropics/claude-plugins-official" || r === "anthropics/knowledge-work-plugins",
    compatRe: /claude|anthropic|\.claude/i,
    textRe: /claude|anthropic|\.claude\//,
  },
  codex: {
    label: "Codex",
    aliases: ["codex"],
    officialRepos: (r) => r === "openai/skills" || r === "openai/plugins" || r === "openai/codex",
    compatRe: /codex|openai|\.codex|\.agents/i,
    textRe: /codex|openai/,
  },
  cursor: {
    label: "Cursor",
    aliases: ["cursor"],
    officialRepos: (r) => r === "cursor/plugins",
    compatRe: /cursor|\.cursor|\.mdc/i,
    textRe: /cursor/,
  },
  gemini: {
    label: "Gemini",
    aliases: ["gemini", "geminicli"],
    officialRepos: (r) => r === "google/skills" || r === "google-gemini/gemini-cli",
    compatRe: /gemini|\.gemini|gemini-cli/i,
    textRe: /gemini|google/,
  },
};

const ECO_ALIAS_TO_CLIENT = Object.entries(ECO_CLIENT_DEFS).flatMap(([key, def]) => def.aliases.map((a) => [a, key]));
const ECO_TOKENIZER_ALIASES = [...ECO_ALIAS_TO_CLIENT.map(([a, k]) => [a, k]), ["skills", null], ["skill", null]].sort((a, b) => b[0].length - a[0].length);

export function detectEcoBrowseQuery(queryText) {
  let s = String(queryText || "").toLowerCase().trim();
  if (!s || s.length > 40) return null;
  s = s.replace(/\bclaude[\s_-]+code\b/g, "claudecode").replace(/\bgemini[\s_-]+cli\b/g, "geminicli");
  const clientKeys = [];
  const skillTokens = [];
  const rawWords = s.match(/[a-z]+/g) || [];
  if (!rawWords.length) return null;
  for (const raw of rawWords) {
    let rest = raw;
    while (rest) {
      const hit = ECO_TOKENIZER_ALIASES.find(([a]) => rest.startsWith(a));
      if (!hit) return null;
      if (hit[1]) clientKeys.push(hit[1]);
      else skillTokens.push(hit[0]);
      rest = rest.slice(hit[0].length);
    }
  }
  const cjkOnly = s.replace(/[a-z\s\p{P}\p{S}]+/gu, "");
  if (cjkOnly) {
    const cleaned = cjkOnly.replace(/技能包|技能|推荐|有哪些|好用的|官方|的|什么|求推荐|求|找一下|找找|找|哪个|哪些/g, "");
    if (cleaned) return null;
  }
  const clients = [...new Set(clientKeys)];
  if (!skillTokens.length || !clients.length) return null;
  const clientLabel = clients.map((c) => ECO_CLIENT_DEFS[c].label).join(" / ");
  return { clients, client: clients.length === 1 ? clients[0] : "multi", clientLabel };
}

function scoreEcoBrowseCandidate(row, p, eco) {
  if (!row || row.risk_level === "high" || ["needs_review", "deleted", "stale"].includes(row.verification_state)) return null;
  const repo = String(row.repo || "").toLowerCase();
  const name = String(row.name || "").toLowerCase();
  const skillMd = String(row.skill_md || "");
  const fmBlock = skillMd.startsWith("---") ? (skillMd.split(/^---\s*$/m)[1] || "").slice(0, 2000) : "";
  const pathText = String(row.path || "").toLowerCase();

  const targetClients = eco.clients.map((k) => ECO_CLIENT_DEFS[k]);
  const isOfficial = targetClients.some((c) => c.officialRepos(repo));

  // frontmatter compatibility + on-disk skill dir path are primary evidence; model clients label is weak corroboration.
  const evidenceText = (fmBlock + " " + pathText).toLowerCase();
  const textHay = (name + " " + (row.tags || "") + " " + (row.needs || "") + " " + (row.summary || "")).toLowerCase();
  const clientLabelsArr = Array.isArray(row.clients) ? row.clients : safeJson(row.clients || "[]");
  const clientsText = (clientLabelsArr || []).join(" ").toLowerCase();

  const strongClientMatch = targetClients.some((c) => c.compatRe.test(evidenceText) || c.textRe.test(textHay));
  const hasCompatEvidence = targetClients.some((c) => c.compatRe.test(evidenceText));
  const hasTextEvidence = targetClients.some((c) => c.textRe.test(textHay));
  // Model-inferred clients tags saturate >90% of the catalog ("Claude Code" on everything), so they alone cannot admit a community skill.
  const weakLabelOnlyMatch = !strongClientMatch && targetClients.some((c) => clientsText.includes(c.label.toLowerCase().replace("cli", "").trim()) || clientsText.includes(c.label.toLowerCase()));
  const hasSkillRef = /\bskills?\b|技能|\.claude|\.agents|\.cursor|\.gemini/.test(textHay + " " + pathText);
  const clientMatch = hasCompatEvidence || (hasTextEvidence && hasSkillRef);

  if (!isOfficial) {
    if (!clientMatch || !hasSkillRef) return null;
    const explicitTargetCompat = targetClients.some((c) => c.compatRe.test(fmBlock));
    const explicitOtherCompat = Object.entries(ECO_CLIENT_DEFS).filter(([k]) => !eco.clients.includes(k)).some(([, c]) => c.compatRe.test(fmBlock));
    if (explicitOtherCompat && !explicitTargetCompat) return null;
  }

  const clientLabel = eco.clientLabel;
  const isCreatorOrMeta = /(^|[-_])(find-skills|skill-creator|writing-skills|skill-installer|skill-publisher|create-skill|skills?)([-_]|$)/.test(name);
  let rel;
  if (isOfficial) {
    rel = 0.84;
  } else {
    rel = isCreatorOrMeta ? 0.72 : 0.58;
  }
  if (!isOfficial && !hasCompatEvidence) rel *= 0.94;
  if (p.nonCanonical) rel *= 0.88;
  const rel100 = Math.round(Math.max(42, Math.min(95, rel * 95)));
  const terms = isOfficial ? [clientLabel, "官方技能库"] : [clientLabel, "技能扩展"];
  return {
    p,
    rel,
    rel100,
    semanticBoosted: false,
    sharedConcepts: [],
    lexHits: ["skills"],
    shownTerms: [],
    ecoTerms: terms,
    reasonText: isOfficial ? (clientLabel + " 官方维护的技能库成员") : ("社区中面向 " + clientLabel + " 的技能扩展"),
    weakLexicalOnly: false,
    partialTermCoverage: false,
    recognizeGap: false,
    lexCoverage: 1,
    capCoverage: 1,
    medMiss: false,
    excluded: false,
    unmetConstraints: [],
    directionMismatch: false,
    directionPartial: false,
  };
}

// Single shared local search pipeline used by BOTH production /api/search and eval-skillbench.
// Hard filters run BEFORE candidate truncation; soft relevance floor relaxes (with
// matchStrength=weak) to backfill candidates, never relaxing hard constraints.
export function runLocalSearchCore(queryText, rows, decorateItem, options = {}) {
  const {
    index: prebuiltIndex, diversifyByRepo, minRel = 0.16, minRel100 = 0,
    candidateLimit = 48, filters = null, poolLimit = null, backfill = true,
  } = options;
  const index = prebuiltIndex || new LocalHybridIndex(rows.map((r) => buildSkillProfile(r)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const { intent, scored: baseScored } = index.query(queryText, { semanticById: options.semanticById || null });
  const scored = intent.ecoBrowse
    ? index.profiles.map((p) => scoreEcoBrowseCandidate(byId.get(p.id), p, intent.ecoBrowse)).filter(Boolean)
    : baseScored;

  const buildPool = (relFloor, rel100Floor, { isBackfill = false } = {}) => {
    const out = [];
    for (const s of scored) {
      if (s.excluded || s.rel < relFloor || s.rel100 < rel100Floor) continue;
      if (s.directionMismatch || rowViolatesHardQueryConstraints(s.p, intent)) continue;
      if (isBackfill && (s.weakLexicalOnly || s.medMiss)) continue;
      if (isBackfill && !(s.sharedConcepts || []).length && (s.lexHits || []).length < 2) continue;
      const row = byId.get(s.p.id);
      if (!row) continue;
      const reason = s.reasonText || buildGroundedReasonLocal(row, intent, s.sharedConcepts);
      const item = withUnifiedMatchScore(decorateItem(row, s.rel100, reason), s.rel100);
      if (!matchesRecallFilters(item, row, filters, s.p)) continue;
      item.reason = reason;
      item.matchStrength = matchStrengthTier(s.rel100);
      const fmtLabels = [];
      const dirSrc = intent.direction?.src || null;
      const dirDst = intent.direction?.dst || null;
      for (const fk of Object.keys(intent.formatHits)) {
        // Only credit format labels that genuinely match what this candidate handles.
        const handlesFmt = (s.p.inputFormats || []).includes(fk) || (s.p.outputFormats || []).includes(fk) || (s.p.primaryFormat === fk && !s.p.outputOnlyFormats?.includes(fk));
        if (handlesFmt && !(dirSrc && dirDst && s.directionMismatch)) {
          if (dirDst && fk === dirDst && s.directionPartial) continue;
          fmtLabels.push(FMT_LABEL_MAP[fk] || FILE_FORMATS[fk]?.label || fk);
        }
      }
      item.matchedTerms = s.ecoTerms ? s.ecoTerms.slice(0, 5) : [...new Set([
        ...s.sharedConcepts.map((c) => CONCEPT_CN_LABELS[c] || c),
        ...fmtLabels,
        ...(s.shownTerms || s.lexHits || []),
      ])].slice(0, 5);
      item.unmetConstraints = s.unmetConstraints || [];
      if (s.directionMismatch) item.directionMismatch = true;
      if (s.directionPartial) item.directionPartial = true;
      if (s.recognizeGap) item.recognizeGap = true;
      if (s.weakLexicalOnly) item.weakLexicalOnly = true;
      if (s.semanticBoosted) {
        item.semanticMatch = true;
        if (item.matchStrength === "weak" && s.rel100 >= 50) item.matchStrength = "medium";
      }
      item.matchStrength = matchStrengthTier(s.rel100);
      if (item.semanticMatch && s.rel100 >= 50) item.matchStrength = "medium";
      item.matchTier = classifyTierInline(item);
      const bodyHits = findBodyMatches(s.p, queryText, { max: 1 });
      if (bodyHits.length) item.bodyMatch = { ...bodyHits[0], excerpt: redactPersonalInfo(bodyHits[0].excerpt) };
      out.push(item);
    }
    return out;
  };

  const targetPool = poolLimit ?? candidateLimit;
  const strongPool = rankByRelevanceBands(buildPool(minRel, minRel100));
  const strongIds = new Set(strongPool.map((x) => x.id));
  let weakExtra = [];
  if (backfill && strongPool.length < targetPool) {
    weakExtra = buildPool(Math.min(minRel, 0.085), Math.min(minRel100, 8), { isBackfill: true })
      .map((x) => ({ ...x, matchStrength: "weak" }))
      .filter((x) => !strongIds.has(x.id) && ((x.matchedTerms || []).length > 0 || options.semanticIds?.has?.(x.id)))
      .filter((x) => !(x.unmetConstraints || []).some((u) => /^(PDF|PPT|Excel|Word|视频|音频|Figma)$/.test(u)));
  }
  const weakSorted = rankByRelevanceBands(weakExtra);
  // Evaluation and candidate lists keep a bounded set of weak backfill items for
  // small pools, while full-result pagination only counts strong matches in total.
  const weakAllowance = Math.max(0, Math.min(weakSorted.length, candidateLimit - strongPool.length, 12));
  const preSorted = strongPool.concat(weakSorted.slice(0, weakAllowance));
  const recallTopIds = preSorted.slice(0, 30).map((it) => ({ id: it.id, rel100: it.scores.relevance, unmet: it.unmetConstraints || [] }));
  const diversifyCrowded = (list) => {
    if (!diversifyByRepo) return list.slice(0, candidateLimit);
    const repoDiv = diversifyByRepo(list, { topN: candidateLimit, maxPerRepo: 2 });
    const picked = [], deferred = [], nameCount = new Map();
    for (const it of repoDiv) {
      const key = String(it.name || "").toLowerCase();
      const cnt = nameCount.get(key) || 0;
      if (picked.length < candidateLimit && cnt >= 2) { deferred.push(it); continue; }
      nameCount.set(key, cnt + 1);
      picked.push(it);
    }
    return [...picked, ...deferred];
  };
  const ranked = diversifyCrowded(preSorted);
  const topRel = ranked[0]?.scores?.relevance || 0;
  return {
    items: ranked.slice(0, candidateLimit),
    recallTopIds,
    topRel,
    totalMatched: preSorted.length,
    strongTotal: strongPool.length,
    allItems: preSorted,
    strongItems: strongPool,
    confidence: matchStrengthTier(topRel),
    intent: {
      keywords: [...lexiconTokenWeights(queryText).entries()]
        .filter(([t, w]) => t.length >= 2 && w >= 0.85)
        .map(([t]) => t)
        .slice(0, 6),
      category: null,
      must: Object.keys(intent.formatHits).map((k) => FILE_FORMATS[k]?.label || k),
      exclude: intent.excludeTerms,
      direction: intent.direction || { src: null, dst: null },
      formatKeys: Object.keys(intent.formatHits),
      structure: intent,
    },
  };
}
