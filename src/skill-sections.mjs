// Section-aware extraction of raw SKILL.md body so retrieval relies on primary text,
// not only model-generated summary/tags/needs.

const SECTION_LIMITS = {
  overview: 6000,
  usage: 9000,
  io: 7000,
  deps: 5000,
  security: 4000,
  rest: 9000,
};

const SECTION_KEYS = Object.keys(SECTION_LIMITS);

function classifyHeading(heading) {
  const h = String(heading || "").toLowerCase();
  if (/安全|权限|风险|限制|注意|警告|免责声明|边界|security|permission|limitation|warning|caution|constraint|boundary|guardrail|forbidden|do not|never\b/.test(h)) {
    return "security";
  }
  if (/安装|依赖|环境|配置|前置|准备|凭据|密钥|install|installation|dependenc|prerequisite|requirement|setup|environment|configur|credential/.test(h)) {
    return "deps";
  }
  if (/输入|输出|格式|参数|返回值|转换|导出|模板|结构|schema|input|output|format|parameter|argument|return|convert|export|template|specification/.test(h)) {
    return "io";
  }
  if (/用法|使用|快速|示例|例子|工作流|流程|步骤|指南|命令|脚本|指令|阶段|usage|example|quick\s*start|how\s*to|workflow|step|guide|command|script|instruction|phase|procedure|playbook/.test(h)) {
    return "usage";
  }
  if (/概述|简介|介绍|关于|说明|是什么|概览|overview|about|introduction|what\s+is|summary/.test(h)) {
    return "overview";
  }
  return "rest";
}

export function extractBodySections(skillMd) {
  const raw = String(skillMd || "").replace(/\r\n/g, "\n").replace(/^---\s*\n[\s\S]*?\n---\s*\n/, "");
  const sections = { overview: [], usage: [], io: [], deps: [], security: [], rest: [] };
  const lines = raw.split("\n");
  let inCode = false;
  let currentBucket = "overview";
  let buffer = [];
  const headingPath = [];

  const flush = () => {
    if (!buffer.length) return;
    sections[currentBucket].push(buffer.join("\n"));
    buffer = [];
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) inCode = !inCode;
    const hm = !inCode ? line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/) : null;
    if (hm) {
      flush();
      const level = hm[1].length;
      const title = hm[2].trim();
      headingPath.length = Math.max(0, level - 1);
      headingPath[level - 1] = title;
      const bucket = classifyHeading(title);
      currentBucket = bucket;
      buffer.push("## " + [...headingPath.filter(Boolean), title].filter((v, i, a) => i === a.lastIndexOf(v)).join(" > "));
      continue;
    }
    buffer.push(line);
  }
  flush();

  const out = {};
  for (const key of SECTION_KEYS) {
    const limit = SECTION_LIMITS[key];
    const chunks = sections[key].map((s) => s.trim()).filter(Boolean);
    let text = chunks.join("\n\n");
    if (text.length > limit) {
      // Keep both the beginning and the tail of long sections so late instructions survive.
      const headLen = Math.floor(limit * 0.7);
      text = text.slice(0, headLen) + "\n...\n" + text.slice(-(limit - headLen - 6));
    }
    out[key] = text;
  }
  return out;
}

export function compactBodySections(skillMd, maxChars = 14000) {
  const full = extractBodySections(skillMd);
  const out = {};
  const totalWeight = Object.values(SECTION_LIMITS).reduce((a, b) => a + b, 0);
  for (const key of SECTION_KEYS) {
    const text = full[key] || "";
    const quota = Math.floor(maxChars * (SECTION_LIMITS[key] / totalWeight));
    if (!text || quota <= 0) { out[key] = ""; continue; }
    if (text.length <= quota) out[key] = text;
    else {
      const head = Math.floor(quota * 0.7);
      out[key] = text.slice(0, head) + "\n...\n" + text.slice(-(quota - head - 6));
    }
  }
  return out;
}

export { SECTION_KEYS };
