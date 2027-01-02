import { getSupportedAgents } from "skills";
import { parseFrontmatter } from "./pipeline/analyze.mjs";
import { extractBodySections } from "./skill-sections.mjs";

export const STALE_DAYS = 21;
export const TRUST_MODEL_VERSION = 1;

export const VERIFICATION_STATES = {
  discovered: { label: "仅发现来源", short: "已发现", rank: 0, tone: "muted", desc: "已记录来源，尚未完成仓库与正文可达性验证" },
  repo_verified: { label: "仓库已验证", short: "仓库可达", rank: 1, tone: "muted", desc: "GitHub 仓库可访问，尚未确认正文路径" },
  skill_md_verified: { label: "正文已验证", short: "正文可读", rank: 2, tone: "info", desc: "仓库可访问且 SKILL.md 正文路径存在、内容已读取" },
  metadata_parsed: { label: "元数据已解析", short: "已解析", rank: 3, tone: "info", desc: "正文存在且摘要、分类与依赖字段已解析" },
  install_checked: { label: "安装静态检查通过", short: "静态已检", rank: 4, tone: "ok", desc: "正文可读，安装命令通过仓库匹配与危险语法静态检查（未真实执行安装）" },
  install_verified: { label: "文件安装流程已验证", short: "复制实测", rank: 5, tone: "ok", desc: "已在隔离子进程内通过官方 skills CLI 完成文件复制并核对 SKILL.md 落盘（不执行仓库脚本，不代表代码安全审计通过）" },
  stale: { label: "长期未复验", short: "待复验", rank: -1, tone: "warn", desc: `超过 ${STALE_DAYS} 天未完成重新验证，内容可能已变动` },
  needs_review: { label: "需人工复核", short: "待复核", rank: -2, tone: "high", desc: "正文路径变动、多源字段冲突或风险报告（≥3）、管理员受理或安装实测失败" },
  deleted: { label: "来源已失效", short: "已失效", rank: -3, tone: "muted", desc: "仓库已删除、转为私有不可访问或已从检索移除" },
};

const CLIENT_LABEL_TO_AGENT = {
  "Claude Code": "claude-code", "claude": "claude-code", "claude-code": "claude-code",
  "Codex": "codex", "codex": "codex", "Cursor": "cursor", "cursor": "cursor",
  "Windsurf": "windsurf", "windsurf": "windsurf", "Gemini CLI": "gemini-cli", "gemini-cli": "gemini-cli",
  "Cline": "cline", "GitHub Copilot": "github-copilot", "Kiro": "kiro-cli",
  "通用": "universal", "universal": "universal",
};

let agentIndexCache = null;
function getAgentIndex() {
  if (agentIndexCache) return agentIndexCache;
  const map = new Map();
  try { for (const a of getSupportedAgents()) map.set(a.id, a); } catch {}
  agentIndexCache = map;
  return map;
}

export function resolveAgentId(clientOrId) {
  const raw = String(clientOrId || "").trim();
  if (CLIENT_LABEL_TO_AGENT[raw]) return CLIENT_LABEL_TO_AGENT[raw];
  const low = raw.toLowerCase();
  if (low === "dify") return "dify";
  const map = getAgentIndex();
  if (map.has(low)) return low;
  for (const [label, id] of Object.entries(CLIENT_LABEL_TO_AGENT)) if (label.toLowerCase() === low) return id;
  return "universal";
}

function normalizeGlobalDir(globalDir) {
  if (!globalDir) return null;
  const s = String(globalDir).replace(/\\/g, "/");
  const m = s.match(/^(?:[A-Za-z]:)?\/Users\/[^/]+(\/.*)?$/i) || s.match(/^\/home\/[^/]+(\/.*)?$/);
  if (m) return "~" + (m[1] || "");
  const dotIdx = s.indexOf("/.");
  if (dotIdx > 0) return "~" + s.slice(dotIdx);
  return s;
}

export function getClientTarget(clientOrId, skillName) {
  const agentId = resolveAgentId(clientOrId);
  const safeName = sanitizeSkillDirName(skillName);
  if (agentId === "dify") {
    return {
      client: "Dify", agentId: "dify", supportedByCli: false, projectDir: null, globalDir: null, folderName: safeName,
      projectInstallPath: null, globalInstallPath: null,
      note: "Dify 不读取本地 SKILL.md 目录：请导出 Dify 指令包，将提示词导入 Agent 指令区并配置所需工具/变量。",
    };
  }
  const info = getAgentIndex().get(agentId);
  const projectDir = info?.projectSkillsDir || ".agents/skills";
  const globalDir = normalizeGlobalDir(info?.globalSkillsDir) || "~/.agents/skills";
  const labelMap = {
    "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", windsurf: "Windsurf",
    "gemini-cli": "Gemini CLI", cline: "Cline", "github-copilot": "GitHub Copilot",
    "kiro-cli": "Kiro CLI", universal: "通用 (.agents/skills)",
  };
  return {
    client: labelMap[agentId] || info?.name || agentId, agentId, supportedByCli: true,
    projectDir, globalDir, folderName: safeName,
    projectInstallPath: `${projectDir.replace(/\/$/, "")}/${safeName}/`,
    globalInstallPath: `${globalDir.replace(/\/$/, "")}/${safeName}/`,
    note: agentId === "claude-code"
      ? "Claude Code 专用目录；项目级随仓库共享，全局级跨项目可用。"
      : "由官方 skills CLI 写入对应客户端的 Skills 目录（--copy 直接复制文件，避免软链接兼容问题）。",
  };
}

export function sanitizeSkillDirName(name) {
  const s = String(name || "skill").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return s || "skill";
}

export function getSkillDirName(row) {
  const fm = parseFrontmatter(row.skill_md || "");
  const dirLeaf = row.path === "SKILL.md" ? String(row.repo || "skill").split("/")[1] : String(row.path || "").split("/").slice(-2, -1)[0];
  return sanitizeSkillDirName(fm.name || dirLeaf || row.name);
}

export function getSkillInstallSelector(row) {
  const fm = parseFrontmatter(row.skill_md || "");
  return fm.name || (row.path === "SKILL.md" ? null : String(row.path || "").split("/").slice(-2, -1)[0]);
}

export function buildCanonicalInstallCmd(repo, skillPath, skillMd = "", branch = "main") {
  const r = String(repo || "").toLowerCase();
  const cleanBranch = encodeURIComponent(String(branch || "main").trim() || "main");
  if (!skillPath || skillPath === "SKILL.md") return `npx skills add ${r} --copy`;
  const dir = String(skillPath).replace(/\/SKILL\.md$/i, "").split("/").map(encodeURIComponent).join("/");
  return `npx skills add https://github.com/${r}/tree/${cleanBranch}/${dir} --copy`;
}

const SAFE_INSTALL_RE = /^(?:npx(?:\s+-y)?|pnpm\s+dlx|bunx|bun\s+x|npm\s+exec(?:\s+--)?)\s+(?:skills(?:@[\w.-]+)?)\s+add\s+\S+|^git\s+clone\s+https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?/;

export function checkInstallCommandStatic(cmd, repo, skillPath, skillMd = "") {
  const raw = String(cmd || "").trim();
  const issues = [];
  const warnings = [];
  const checks = [];
  if (!raw) {
    return { ok: false, issues: ["安装命令为空"], warnings, checks: [{ key: "non_empty", ok: false, label: "安装命令非空" }], sourceType: "none", sourceLabel: "未提供", sourceLine: null };
  }
  const badSyntax = raw.length > 240 || /[\r\n`$;|&<>]/.test(raw);
  if (badSyntax) issues.push("包含换行、管道、重定向或命令拼接符");
  checks.push({ key: "syntax_safe", ok: !badSyntax, label: "无 Shell 拼接/重定向注入风险" });

  const matchesKnown = SAFE_INSTALL_RE.test(raw);
  checks.push({ key: "known_form", ok: matchesKnown, label: "属于可识别的 skills add / git clone 安装形式" });
  if (!matchesKnown) warnings.push("非标准 skills add / git clone 形式，未自动识别目标路径");

  let targetRepo = null;
  let selector = null;
  const skillsMatch = raw.match(/(?:^|\s)(?:npx|pnpm\s+dlx|bunx|bun\s+x|npm\s+exec)\b[\s\S]*?\bskills(?:@[\w.-]+)?\s+add\s+([^\s]+)/i);
  if (skillsMatch) {
    const pkg = skillsMatch[1].replace(/^["']|["']$/g, "");
    const gh = pkg.match(/(?:github\.com[/:])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
    const short = pkg.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:@.+)?$/);
    targetRepo = (gh ? gh[1] : (short ? short[1] : "")).replace(/\.git$/, "").toLowerCase() || null;
    const sIdx = raw.search(/\s(?:--skill|-s)\s+/);
    if (sIdx >= 0) {
      const m = raw.slice(sIdx).match(/^\s+(?:--skill|-s)\s+("[^"]+"|'[^']+'|\S+)/);
      if (m) selector = m[1].replace(/^["']|["']$/g, "");
    } else if (pkg.includes("@") && !pkg.startsWith("http")) {
      const afterAt = pkg.split("@").slice(1).join("@");
      if (afterAt) selector = afterAt;
    }
  } else {
    const clone = raw.match(/git\s+clone\s+https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
    if (clone) targetRepo = clone[1].replace(/\.git$/, "").toLowerCase();
  }

  const repoMatches = targetRepo ? targetRepo === String(repo || "").toLowerCase() : true;
  if (targetRepo) {
    checks.push({ key: "repo_match", ok: repoMatches, label: repoMatches ? `目标仓库匹配 ${repo}` : `命令指向 ${targetRepo}，与当前仓库 ${repo} 不一致` });
    if (!repoMatches) issues.push(`安装目标仓库为 ${targetRepo}，与当前 Skill 所在仓库 ${repo} 不一致`);
  }

  const expectedSelector = getSkillInstallSelector({ path: skillPath, skill_md: skillMd, repo });
  const treeSubpathMatch = skillsMatch ? String(raw).match(/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/tree\/[^/\s]+\/([^\s]+)/i) : null;
  if (skillsMatch && skillPath !== "SKILL.md" && !selector && !treeSubpathMatch) {
    warnings.push("子目录技能未显式指定目录或 --skill，多技能仓库执行时可能出现同名歧义");
  } else if (selector && expectedSelector && selector !== expectedSelector && selector !== skillPath.split("/").slice(-2, -1)[0]) {
    warnings.push(`命令选择器为 ${selector}，frontmatter name 为 ${expectedSelector}`);
  }
  if (selector && !/^[A-Za-z0-9._*-]+$/.test(selector)) issues.push(`--skill 参数包含特殊字符：${selector.slice(0, 30)}`);

  const textLines = String(skillMd || "").split(/\r?\n/);
  let foundLine = 0;
  const stripFlags = (s) => s.replace(/\s+--(?:copy|yes)\b/g, "").replace(/\s+-y\b/g, "").replace(/^npx\s+-y\s+/i, "npx ").replace(/\s+/g, " ").trim();
  for (let i = 0; i < textLines.length; i++) {
    const line = textLines[i].trim().replace(/^[$>]\s*/, "").replace(/^`+|`+$/g, "").trim();
    if (!line) continue;
    if (line === raw || (raw.length >= 16 && line.includes(raw)) || (stripFlags(line) && stripFlags(line) === stripFlags(raw))) {
      foundLine = i + 1;
      break;
    }
  }
  const sourceType = foundLine ? "original" : (raw ? "generated" : "none");
  return {
    ok: issues.length === 0 && !badSyntax,
    issues, warnings, checks, targetRepo, selector, expectedSelector,
    sourceType,
    sourceLabel: sourceType === "original" ? "原文提取" : sourceType === "generated" ? "规则模板生成" : "未提供",
    sourceLine: foundLine || null,
  };
}

export function extractOriginalInstallCommand(skillMd, repo) {
  const lines = String(skillMd || "").split(/\r?\n/);
  const repoLow = String(repo || "").toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trim().match(/`?((?:npx(?:\s+-y)?|pnpm\s+dlx|bunx|bun\s+x)\s+skills\s+add\s+[^`\n]+)`?/i);
    if (!m) continue;
    const cmd = m[1].replace(/\s+#.*$/, "").trim();
    if (cmd.toLowerCase().includes(repoLow) && cmd.length <= 200 && !/[\r\n$;&|<>]/.test(cmd)) return { cmd, line: i + 1 };
  }
  return null;
}

function findEvidenceLine(lines, patterns) {
  let begin = 0;
  if (/^---\s*$/.test(lines[0] || "")) {
    for (let i = 1; i < Math.min(lines.length, 150); i++) {
      if (/^---\s*$/.test(lines[i])) { begin = i + 1; break; }
    }
  }
  for (let i = begin; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l || l.startsWith("```")) continue;
    if (patterns.some((re) => re.test(l))) return { lineNumber: i + 1, snippet: l.replace(/^#+\s*/, "").slice(0, 180) };
  }
  return null;
}

export function buildFieldEvidence(row) {
  const md = String(row.skill_md || "");
  const lines = md.split(/\r?\n/);
  const fm = parseFrontmatter(md);
  let fmDescLine = null;
  lines.slice(0, 60).forEach((l, i) => { if (!fmDescLine && /^description:/.test(l)) fmDescLine = i + 1; });
  const parseArr = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };
  const deps = parseArr(row.deps);
  const DEP_PATTERNS = {
    "纯提示词": [/纯提示词|提示词流程|no scripts|prompt-only/i],
    "Python 脚本": [/python3?\b|pip\s+install|\.py\b/i],
    "Shell 命令": [/```(?:bash|sh|shell)|\bbash\s|\bsh\s+-c|curl\s+/i],
    "Node.js": [/node\.js|\bnode\s+|npm\s+install|npx\s+/i],
    "需要 API Key": [/api[_ -]?key|secret[_ -]?key|access[_ -]?token/i],
    "联网请求": [/https?:\/\/(?!github\.com)|\bcurl\b|\brequests\.(get|post)|api\s+request/i],
    "读写文件": [/write(?:File)?\s*\(|readFile|写入文件|保存到.{0,8}文件|读写文件|open\([^)]*['"][wa]/i],
    "浏览器自动化": [/playwright|puppeteer|browser|浏览器/i],
  };
  const depEvidence = deps.map((d) => {
    const pats = DEP_PATTERNS[d] || [new RegExp(String(d).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 12), "i")];
    const hit = findEvidenceLine(lines, pats);
    return { value: d, source: hit ? "正文行" : "模型标签", lineNumber: hit?.lineNumber || null, snippet: hit?.snippet || "正文未检出逐字匹配，来自模型依赖标签" };
  });
  const clients = parseArr(row.clients);
  const clientEvidence = clients.map((c) => {
    if (fm.compatibility && fm.compatibility.toLowerCase().includes(c.toLowerCase().replace(" code", ""))) {
      const idx = lines.findIndex((l) => /^compatibility:/i.test(l));
      return { value: c, source: "frontmatter.compatibility", lineNumber: idx + 1, snippet: lines[idx]?.trim() || fm.compatibility };
    }
    const token = c.replace("Claude Code", "Claude").replace("通用", "SKILL.md");
    const hit = findEvidenceLine(lines, [new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")]);
    return { value: c, source: hit ? "正文提及" : "模型兼容标签", lineNumber: hit?.lineNumber || null, snippet: hit?.snippet || "由模型按技能规范兼容性标注，未做各客户端逐一实测" };
  });
  const overviewLine = lines.find((l, i) => i > 0 && !l.startsWith("#") && l.trim().length >= 30);
  return {
    summary: {
      source: "模型阅读 SKILL.md 后归纳",
      frontmatterDesc: fm.description || "",
      frontmatterLine: fmDescLine,
      bodyLeadLine: overviewLine ? lines.indexOf(overviewLine) + 1 : null,
      bodyLeadSnippet: overviewLine?.trim().slice(0, 200) || "",
    },
    deps: depEvidence,
    clients: clientEvidence,
    security: { source: "模型推断说明（非完整审计）", text: row.security || "", note: "风险结论以「静态规则扫描」与第三方安全审计结果为准" },
  };
}

export function computeHasFieldConflict(row, installCheck, openCounts = {}) {
  if (installCheck && !installCheck.ok && installCheck.issues.some((i) => i.includes("不一致") || i.includes("拼接") || i.includes("注入"))) return true;
  if ((openCounts.invalid || 0) >= 3) return true;
  return false;
}

export function computeVerificationState(row, ctx = {}) {
  const now = ctx.now || Date.now();
  const availability = row.availability || "active";
  const openCounts = ctx.openCounts || { invalid: 0, risk: 0 };
  const mdOk = String(row.skill_md || "").trim().length >= 120;
  const lastVerifiedMs = row.last_verified_at ? Date.parse(row.last_verified_at) : NaN;
  const ageDays = Number.isFinite(lastVerifiedMs) ? (now - lastVerifiedMs) / 86400000 : Infinity;
  const parseArr = (v) => { if (Array.isArray(v)) return v; try { return JSON.parse(v || "[]") || []; } catch { return []; } };
  const metaParsed = !!(String(row.summary || "").trim().length >= 8 && row.category && (parseArr(row.tags).length || parseArr(row.deps).length || parseArr(row.clients).length));
  const installCheck = ctx.installCheck || checkInstallCommandStatic(row.install_cmd || row.installCmd || "", row.repo, row.path, row.skill_md || "");
  const installVerified = !!(row.install_verified_at || ctx.installVerifiedAt) && row.install_last_status !== "failed";
  const hasConflict = ctx.hasConflict ?? computeHasFieldConflict(row, installCheck, openCounts);

  let state = "discovered";
  if (availability === "repo_missing" || availability === "deleted") state = "deleted";
  else if (availability === "missing_path" || hasConflict || (openCounts.risk || 0) >= 3 || row.install_last_status === "failed") state = "needs_review";
  else if (ageDays > STALE_DAYS && (mdOk || row.repo_verified_at)) state = "stale";
  else if (installVerified) state = "install_verified";
  else if (installCheck.ok && mdOk) state = "install_checked";
  else if (mdOk && metaParsed) state = "metadata_parsed";
  else if (mdOk) state = "skill_md_verified";
  else if (row.repo_verified_at) state = "repo_verified";

  const ladder = [
    { key: "repo_verified", label: "仓库可达", reached: state !== "deleted" && (!!row.repo_verified_at || mdOk) },
    { key: "skill_md_verified", label: "正文路径存在", reached: mdOk && availability !== "missing_path" && state !== "deleted" },
    { key: "metadata_parsed", label: "字段已解析", reached: mdOk && metaParsed },
    { key: "install_checked", label: "安装静态检查", reached: installCheck.ok },
    { key: "install_verified", label: "文件复制实测", reached: installVerified && !["deleted", "needs_review"].includes(state) },
  ];
  const meta = VERIFICATION_STATES[state];
  return {
    state, ...meta,
    stale: state === "stale" || ageDays > STALE_DAYS,
    staleDaysThreshold: STALE_DAYS,
    installOrigin: installCheck.sourceType,
    installOriginLabel: installCheck.sourceLabel,
    installSourceLine: installCheck.sourceLine,
    installChecked: installCheck,
    installVerifiedAt: row.install_verified_at || ctx.installVerifiedAt || null,
    installLastStatus: row.install_last_status || (installVerified ? "passed" : null),
    installLastMessage: row.install_last_message || null,
    ladder,
  };
}

export function classifySourceRelations(row, loserRows = [], mentions = [], similarRows = []) {
  const relations = [];
  relations.push({ type: "canonical", label: "规范来源（主条目）", repo: row.repo, path: row.path, id: row.id, detail: `规范文件：${row.repo}/${row.path}` });
  for (const l of loserRows) {
    const isVariant = l.repo.toLowerCase().split("/")[0] === row.repo.toLowerCase().split("/")[0];
    relations.push({
      type: isVariant ? "variant" : "mirror",
      label: isVariant ? "同仓路径变体（已合并）" : "镜像 / 搬运仓库（已合并）",
      id: l.id, repo: l.repo, path: l.path,
      detail: isVariant ? "同仓库内的镜像目录、客户端目录或副本路径" : "跨仓库同源实现，已合并保留出处",
    });
  }
  for (const m of mentions) {
    if (m.platform === "github") {
      relations.push({ type: "discovery", label: "代码/议题发现", repo: row.repo, path: "", postUrl: m.url, platform: m.platform, title: m.title, detail: "来自 GitHub Issues / Topics / 代码检索入口" });
      continue;
    }
    const textLow = `${m.title || ""} ${m.content || ""}`.toLowerCase();
    const mentionsCanonical = textLow.includes(row.repo.toLowerCase());
    const mentionsMirrorOnly = !mentionsCanonical && loserRows.some((l) => textLow.includes(l.repo.toLowerCase()));
    if (mentionsMirrorOnly) {
      relations.push({ type: "repost", label: "社交平台搬运 / 镜像引用", postUrl: m.url, platform: m.platform, title: m.title, detail: "原帖指向已合并的镜像仓库" });
    } else {
      relations.push({ type: "original_post", label: "原帖推荐", postUrl: m.url, platform: m.platform, title: m.title, detail: "直接推荐当前规范仓库的社交平台帖子" });
    }
  }
  for (const s of similarRows.slice(0, 6)) {
    if (s.id === row.id) continue;
    relations.push({ type: "similar", label: "相似实现（未合并）", id: s.id, repo: s.repo, path: s.path, detail: "同名或近似名称的独立实现，正文不同源故未合并" });
  }
  return relations.slice(0, 40);
}

function extractStepsFromMd(skillMd) {
  const lines = String(skillMd || "").split(/\r?\n/);
  const steps = [];
  let inCode = false;
  for (const line of lines) {
    const l = line.trim();
    if (l.startsWith("```")) { inCode = !inCode; continue; }
    if (inCode) continue;
    const m = l.match(/^(?:\d+[.)]|Step\s+\d+[:.)]?|阶段\s*\d+[:：]?)\s*(.+)$/i);
    if (m && m[1].length >= 8 && m[1].length <= 140 && !/^\d+$/.test(m[1])) {
      steps.push(m[1].replace(/\s+/g, " ").slice(0, 110));
      if (steps.length >= 5) break;
    }
  }
  return steps;
}

function extractConfirmationPoints(skillMd, caps = {}, deps = []) {
  const out = [];
  const lines = String(skillMd || "").split(/\r?\n/);
  const askRe = /(?:ask\s+(?:the\s+)?user|confirm\s+with|before\s+(?:deleting|overwriting|sending|uploading|publishing)|征得.{0,6}同意|人工确认|询问用户|确认后再|先确认)/i;
  for (const line of lines) {
    const l = line.trim().replace(/^[-*]\s*/, "");
    if (askRe.test(l) && l.length >= 10 && l.length <= 160 && !l.startsWith("```")) {
      out.push(l.slice(0, 140));
      if (out.length >= 3) break;
    }
  }
  if (!out.length) {
    const capItems = caps.items || {};
    if (capItems.network?.present || deps.some((d) => /联网|API/i.test(d))) out.push("调用外部 API 或发送请求前，确认目标域名、数据范围与凭据额度");
    if (capItems.fs?.present) out.push("写入或覆盖本地文件前，确认目标路径与原始文件备份");
    if (capItems.shell?.present) out.push("执行 Shell / 脚本命令前，人工核对命令参数与工作目录");
    if (!out.length) out.push("采用生成结果前，人工核对关键事实与最终格式是否符合预期");
  }
  return out.slice(0, 4);
}

function findExplicitExample(skillMd) {
  const sections = extractBodySections(skillMd);
  const lines = String(skillMd || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    const um = l.match(/^(?:[-*]\s*)?(?:User|Prompt|用户输入|输入示例|示例提问)\s*[:：]\s*["“`]?(.+?)["”`]?$/i);
    if (um && um[1].length >= 8 && um[1].length <= 240) {
      const after = lines.slice(i + 1, i + 32);
      const omIdx = after.findIndex((x) => /^(?:Output|Result|Expected|预期输出|输出示例|输出结果|输出)\s*[:：]/i.test(x.trim()));
      let expectedOutput = "";
      let outLine = null;
      if (omIdx >= 0) {
        outLine = i + 2 + omIdx;
        expectedOutput = after.slice(omIdx, omIdx + 10).join("\n").replace(/^(?:Output|Result|Expected|预期输出|输出示例|输出结果|输出)\s*[:：]/i, "").replace(/^```\w*$/gm, "").trim().slice(0, 600);
      } else {
        const fenceIdx = after.findIndex((x) => x.trim().startsWith("```"));
        if (fenceIdx >= 0) {
          const fenceEnd = after.slice(fenceIdx + 1).findIndex((x) => x.trim().startsWith("```"));
          if (fenceEnd > 0) {
            expectedOutput = after.slice(fenceIdx + 1, fenceIdx + 1 + Math.min(fenceEnd, 16)).join("\n").trim().slice(0, 600);
            outLine = i + 2 + fenceIdx;
          }
        }
      }
      if (expectedOutput.length >= 6) {
        return {
          source: "body", sourceLabel: "原文示例（摘自 SKILL.md）",
          userInput: um[1], steps: extractStepsFromMd(skillMd).slice(0, 4), expectedOutput,
          evidence: [{ label: "用户输入出处", lineNumber: i + 1 }, ...(outLine ? [{ label: "输出出处", lineNumber: outLine }] : [])],
        };
      }
    }
  }
  const cmdHit = findEvidenceLine(lines, [/^\s*(?:python3?|node|bash)\s+[^\s]+\.[\w]+\s+[^\n]{2,}/i]);
  if (cmdHit) {
    return {
      source: "body_partial", sourceLabel: "原文命令示例 + 结构化整理",
      userInput: `请使用本技能完成一次任务（原文调用命令：${cmdHit.snippet.slice(0, 110)}）`,
      steps: extractStepsFromMd(skillMd).slice(0, 4),
      expectedOutput: sections.io ? sections.io.split("\n").filter((x) => x.trim() && !x.startsWith("##") && !x.startsWith("```")).slice(0, 5).join(" ").slice(0, 450) : "按正文约定格式产出结果文件或结构化内容（原文未给出固定样例输出，见引用行）",
      evidence: [{ label: "命令示例行", lineNumber: cmdHit.lineNumber }],
    };
  }
  return null;
}

export function extractIoExample(row, caps = {}) {
  const md = String(row.skill_md || "");
  const fm = parseFrontmatter(md);
  const sections = extractBodySections(md);
  const parseArrLocal = (v) => { if (Array.isArray(v)) return v; try { const a = JSON.parse(v || "[]"); return Array.isArray(a) ? a : []; } catch { return []; } };
  const deps = parseArrLocal(row.deps);
  const confirmationPoints = extractConfirmationPoints(md, caps, deps);
  const explicit = findExplicitExample(md);
  if (explicit) return { ...explicit, confirmationPoints, isMeasuredRun: false };

  const needs = parseArrLocal(row.needs);
  const steps = extractStepsFromMd(md);
  const desc = fm.description || row.summary || row.name;
  return {
    source: "derived_structure", sourceLabel: "根据 SKILL.md 指令整理（非实机运行输出）",
    userInput: needs[0] ? `${needs[0]}` : `请帮我完成：${String(desc).slice(0, 80)}`,
    steps: (steps.length ? steps : ["读取用户提供的输入文件、链接或文字材料", "按 SKILL.md 的指令流程分步处理并校验中间结果", "将结果写入约定文件或按指定结构输出"]).slice(0, 4),
    expectedOutput: sections.io
      ? sections.io.split("\n").filter((x) => x.trim() && !x.startsWith("##") && !x.startsWith("```")).slice(0, 4).join(" ").slice(0, 280)
      : `围绕「${String(desc).replace(/^["']|["']$/g, "").slice(0, 60)}」产出的结构化结果或目标格式文件（具体格式以仓库说明与脚本为准）`,
    confirmationPoints, evidence: [], isMeasuredRun: false,
  };
}

function extractEnvVarNames(skillMd) {
  const set = new Set();
  for (const m of String(skillMd || "").matchAll(/\b([A-Z][A-Z0-9_]{2,40}(?:API_KEY|API_TOKEN|ACCESS_TOKEN|SECRET_KEY|TOKEN|SECRET))\b/g)) {
    set.add(m[1]);
    if (set.size >= 12) break;
  }
  return [...set].slice(0, 12);
}

export function buildClientExportFiles(row, bundleFiles, clientOrId) {
  const skillMd = row.skill_md || "";
  const target = getClientTarget(clientOrId, getSkillDirName(row));
  const installCmd = row.install_cmd || buildCanonicalInstallCmd(row.repo, row.path, skillMd);
  const commandForClient = target.supportedByCli
    ? (/-a\s|--agent\s/.test(installCmd)
      ? installCmd.replace(/(?:-a|--agent)\s+\S+/, `-a ${target.agentId}`)
      : `${installCmd} -a ${target.agentId}`) + (/\s-y\b|--yes\b/.test(installCmd) ? "" : " -y")
    : null;
  const files = [];
  const envVars = extractEnvVarNames(skillMd);
  const notes = [];

  if (target.agentId === "dify") {
    const bodyText = skillMd.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n/, "").trim();
    files.push({
      path: "dify-instruction.md",
      content: `# ${row.name}\n\n<!-- 将分隔线之间的内容粘贴到 Dify Agent 的「指令 / Instructions」中 -->\n\n---\n\n${bodyText}\n\n---\n\n## 来源与版权\n- 原始仓库：https://github.com/${row.repo}\n- 原始路径：${row.path}\n- 许可证：${row.license_spdx || "见原仓库 LICENSE"}\n- 注意：SKILL.md 提及的本地脚本或命令行工具在 Dify 云端沙箱中不会自动存在，需要改用 Dify 自定义工具 / HTTP 请求 / MCP 插件实现。\n`,
    });
    files.push({
      path: "dify-tools-and-variables.json",
      content: JSON.stringify({
        skill: row.name, sourceRepo: row.repo, sourcePath: row.path, suggestedEnvVariables: envVars,
        difySetupHints: [
          "1. 在 Dify 工作室创建 Agent 应用，将 dify-instruction.md 分隔线内正文粘贴进「指令」。",
          "2. 若指令涉及命令行或脚本，在 Dify「工具 → 自定义工具」用 OpenAPI Schema 封装对应接口，或通过 HTTP 请求工具调用。",
          "3. 将 suggestedEnvVariables 中的密钥配置到 Dify 环境变量，不要写死在提示词里。",
          "4. Dify 不会执行本机 ~/.claude/skills 目录，请勿用本地 npx skills 安装后期待 Dify 自动读取。",
        ],
      }, null, 2),
    });
    notes.push("Dify 使用提示词/工具导入方式，不写入本地技能目录");
  } else {
    const folderPrefix = `${target.projectDir.replace(/\/$/, "")}/${target.folderName}`;
    files.push({ path: `${folderPrefix}/SKILL.md`, content: skillMd });
    for (const bf of bundleFiles || []) {
      if (!bf.path || /(^|\/)SKILL\.md$/i.test(bf.path) || typeof bf.content !== "string") continue;
      files.push({ path: `${folderPrefix}/${bf.path}`, content: bf.content });
    }
    if (target.agentId === "cursor") {
      files.push({
        path: `.cursor/rules/${target.folderName}.mdc`,
        content: `---\ndescription: ${String(row.summary || row.name).replace(/\n/g, " ").slice(0, 140)}\nglobs:\nalwaysApply: false\n---\n\n处理与「${row.name}」相关的任务时，先阅读并遵循 ${target.projectInstallPath}SKILL.md 中的完整指令。脚本与参考文档路径均相对于 ${target.projectInstallPath}。\n`,
      });
      notes.push("已同时生成 Cursor .mdc 规则文件与技能目录");
    }
    if (target.agentId === "windsurf") {
      files.push({
        path: `windsurf-rules-snippet.md`,
        content: `将以下内容追加到项目 .windsurfrules（或全局规则），使 Windsurf 在相关任务中加载该技能：\n\n## Skill: ${row.name}\n当用户请求涉及「${String(row.summary || row.name).slice(0, 80)}」时，读取并遵循 ${target.projectInstallPath}SKILL.md。\n`,
      });
    }
    if (target.agentId === "codex") {
      files.push({
        path: `AGENTS-snippet.md`,
        content: `可选：将以下内容合并进项目根目录 AGENTS.md（Codex 默认也会扫描 ${target.projectDir}）：\n\n## Skill: ${row.name}\n- 指令文件：${target.projectInstallPath}SKILL.md\n- 适用场景：${String(row.summary || "").slice(0, 120)}\n`,
      });
    }
  }

  const readme = [
    `# ${row.name} — ${target.client} 安装与配置包`,
    "",
    `导出时间：${new Date().toISOString()}`,
    `来源仓库：https://github.com/${row.repo}`,
    `源文件路径：${row.path}`,
    `Commit：${row.commit_sha || "基于导出时分支快照"}`,
    `许可证：${row.license_spdx || "见原仓库 LICENSE（未显式声明时请遵守原仓库条款）"}`,
    "",
    "## 方式一：使用官方 skills CLI 安装（推荐）",
    commandForClient ? "```bash\n" + commandForClient + "\n```" : "当前目标为 Dify，请直接使用包内 dify-instruction.md（无需执行 CLI）。",
    "",
    "## 方式二：手动放置文件位置",
    target.supportedByCli
      ? `- 项目级目录（随仓库生效）：\`${target.projectInstallPath}\`\n- 全局目录（跨项目生效）：\`${target.globalInstallPath}\`\n\n把本包内目录结构原样解压到项目根目录即可（已包含 README-安装说明.md 放在根目录）。`
      : `- ${target.note}`,
    "",
    "## 运行依赖与环境变量",
    envVars.length ? `需在环境中配置以下变量名：${envVars.map((v) => "`" + v + "`").join("、")}（用途请查阅 SKILL.md，本站不代为生成密钥）。` : "未在 SKILL.md 中检出显式的大写密钥环境变量名；仍请按 SKILL.md 的依赖说明确认运行环境。",
    notes.length ? "\n## 特别说明\n" + notes.map((n) => "- " + n).join("\n") : "",
    "",
    "## 安全提示",
    "本导出包按原始仓库文件打包，不代表已完成安全审计。执行脚本前请先查看 SKILL.md 与 scripts/ 目录内容。",
  ].filter(Boolean).join("\n");
  files.push({ path: "README-安装说明.md", content: readme + "\n" });
  return { files, target, commandForClient, envVars };
}
