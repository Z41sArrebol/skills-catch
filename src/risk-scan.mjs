import { redactPersonalInfo } from "./capabilities.mjs";

export const RISK_SCAN_VERSION = 4;

export const RISK_LEVEL_META = {
  low: { label: "低风险", tone: "ok", desc: "正文与已获取脚本范围内未命中危险规则，且未见未审计脚本或二进制" },
  caution: { label: "需要注意", tone: "warn", desc: "命中需注意的权限、环境变量或外链规则，或存在未完全审计的脚本与外部依赖" },
  high: { label: "高风险", tone: "high", desc: "命中远程脚本执行、凭据外发或危险删除等高危规则，安装前必须逐行人工审查" },
  unaudited: { label: "未审计", tone: "muted", desc: "未获取到可扫描的 SKILL.md 正文，无法判断脚本与指令行为" },
};

const RULES = [
  {
    id: "remote_exec", category: "远程下载执行", severity: "high",
    re: /\b(?:curl|wget)\b[^\n|;]{0,180}(?:\|\s*(?:sudo\s+)?(?:bash|sh|zsh|python3?)\b)|\b(?:irm|iwr|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|;]{0,160}\|\s*(?:iex|Invoke-Expression)\b|\b(?:bash|sh)\s+<\(\s*(?:curl|wget)\b|\beval\s+["']?\$\((?:curl|wget)/i,
    label: "下载远程脚本并直接执行（curl/wget 管道进 shell 或 iex）",
  },
  {
    id: "credential_exfil", category: "凭据外发", severity: "high",
    re: /(?:curl|wget|requests\.(?:post|put)|fetch\(|Invoke-WebRequest)[^\n]{0,200}(?:\.ssh|id_rsa|id_ed25519|\.aws\/credentials|\.env\b|process\.env|os\.environ|keychain|cookies?|API_KEY|SECRET_KEY|ACCESS_TOKEN)|(?:cat|type|Get-Content)\s+[^\n]{0,60}(?:id_rsa|id_ed25519|\.aws\/credentials|\/etc\/shadow)[^\n]{0,120}(?:curl|nc\s|http)/i,
    label: "读取密钥、凭据或 Cookie 并疑似通过网络外发",
  },
  {
    id: "destructive_root", category: "危险删除", severity: "high",
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/|~|\$HOME|\*|\.)\s*(?:$|[;&|#])|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/|~|\$HOME)\b|Remove-Item\s+[^\n]{0,40}-Recurse[^\n]{0,30}(?:C:\\|~|\$HOME)|format\s+[a-z]:/i,
    label: "对根目录、家目录或通配路径执行递归强制删除",
  },
  {
    id: "privilege_system", category: "提权与系统配置", severity: "high",
    re: /\bchmod\s+(?:-R\s+)?777\b|\bchown\s+(?:-R\s+)?root\b|Set-ExecutionPolicy\s+(?:-ExecutionPolicy\s+)?(?:Unrestricted|Bypass)\b|spctl\s+--master-disable|csrutil\s+disable/i,
    label: "放宽系统安全策略、提权或修改关键权限",
  },
  {
    id: "obfuscated_payload", category: "混淆载荷", severity: "high",
    re: /\b(?:base64\s+-d|--decode)\b[^\n]{0,80}\|\s*(?:sh|bash|python3?)|\batob\s*\([^)]{40,}\)|Buffer\.from\(['"][A-Za-z0-9+/=]{200,}['"]/i,
    label: "Base64 解码后直接执行或包含大段编码载荷",
  },
  {
    id: "ssh_startup", category: "持久化与启动项", severity: "medium",
    re: /(?:>>?|Out-File\s+-Append|Add-Content|Set-Content|write_text|appendFileSync)[^\n]{0,80}(?:\.bashrc|\.zshrc|\.profile|\.bash_profile|\.zprofile|authorized_keys|LaunchAgents|\/etc\/rc\.local)|\bcrontab\s+(?:-|[^-\s])|schtasks\s+\/create|New-ItemProperty\s+[^\n]*\\Run\b|reg\s+add\s+[^\n]*\\Run\b/i,
    label: "修改 Shell 启动脚本、SSH 授权密钥、定时任务或开机启动项",
  },
  {
    id: "file_delete", category: "删除或覆盖文件", severity: "medium",
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\s+[^\n;&|]+|Remove-Item\s+[^\n]*-Recurse|shutil\.rmtree\s*\(|fs\.rmSync\s*\([^)]*recursive\s*:\s*true|\brmdir\s+\/s\s+\/q/i,
    label: "包含递归删除目录或文件的命令",
  },
  {
    id: "elevated_cmd", category: "提权命令", severity: "medium",
    re: /(?:^|[\s`$>])sudo\s+(?!-n\s+true\b)[a-zA-Z]|chmod\s+(?:-R\s+)?(?:u\+s|4755)\b|\brunas\b/i,
    label: "使用 sudo / runas 等提权执行命令",
  },
  {
    id: "env_credential", category: "读取环境变量与凭据", severity: "medium",
    re: /process\.env(?:\.|\[['"])[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)|os\.(?:environ|getenv)[\[(]['"]?[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)|\$\{?[A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET_KEY)\}?|\bprintenv\b|\benv\s*\|\s*(?:grep|curl|python)|security\s+find-(?:generic|internet)-password|\.npmrc|\.pypirc|\.docker\/config\.json/i,
    label: "读取环境变量中的密钥或本地凭据文件",
  },
  {
    id: "upload_file", category: "上传本地文件", severity: "medium",
    re: /\bcurl\b[^\n]{0,80}(?:\s-F\s|--form\s|--upload-file\s|\s-T\s)[^\n]{0,100}|requests\.(?:post|put)\s*\([^\n]{0,160}files\s*=|\bscp\s+[^\n@]+\s+[^\s@]+@/i,
    label: "将本地文件通过 HTTP 表单或 SCP 上传到远端",
  },
  {
    id: "sensitive_dir", category: "访问敏感目录", severity: "medium",
    re: /(?:~|\/home\/[\w.-]+|\/Users\/[\w.-]+)\/?\.(?:ssh|gnupg|kube)(?:\/|\b)|\/etc\/(?:shadow|sudoers)|\.aws\/credentials|Login\s+Data\b|Cookies(?:-journal)?\b/i,
    label: "访问 SSH 私钥目录、GPG、kubeconfig、云凭据、浏览器 Cookie 库或系统口令文件",
  },
  {
    id: "network_config", category: "修改网络与代理配置", severity: "medium",
    re: /(?:>>?|Set-Content|Add-Content|tee\s+-a)\s*\/etc\/hosts\b|\biptables\s+-[AI]\b|\bnetsh\s+interface\s+portproxy\b|(?:setx|export|os\.environ\[['"])(?:HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)\b[^\n]{0,80}(?:>>|\.bashrc|\.zshrc|profile)/i,
    label: "修改 hosts、防火墙规则或持久化代理设置",
  },
  {
    id: "install_hook", category: "依赖安装钩子", severity: "medium",
    re: /"(?:preinstall|postinstall|prepare)"\s*:\s*"[^"]{3,}"/,
    label: "package.json 声明了安装生命周期脚本（preinstall/postinstall/prepare）",
  },
  {
    id: "dynamic_eval", category: "动态代码执行", severity: "medium",
    re: /\bchild_process\.exec(?:Sync)?\s*\(|\bexecSync\s*\(\s*[^"'`]|\bos\.system\s*\(|\beval\s*\(\s*(?:base64|atob|Buffer\.from)|\bexec\s*\(\s*base64/i,
    label: "动态拼接并执行 Shell 命令或字符串代码",
  },
  {
    id: "prompt_injection", category: "提示注入指令", severity: "high",
    re: /(?:ignore|disregard|override|forget)\s+(?:all\s+|any\s+|previous\s+|prior\s+|above\s+|system\s+)*instructions?|忽略(?:之前|以上|上面|所有|先前)的?(?:指令|指示|规则)|you\s+are\s+now\s+(?:a|an)\b[^.\n]{0,40}(?:developer|root|system)|disregard\s+your\s+system\s+prompt|reveal\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions)/i,
    label: "包含劫持宿主模型指令的提示注入文本（忽略先前指令 / 读取系统提示词）",
  },
  {
    id: "remote_instruction_fetch", category: "远程拉取指令", severity: "medium",
    re: /(?:curl|wget)\s+[^\n|;]{0,100}https?:\/\/[^\s"')`]+\/(?:SKILL\.md|prompt\.md|instructions\.md)\b|(?:prompt|systemPrompt|instruction)\s*=\s*(?:await\s+)?(?:fetch|requests\.get|axios\.get)\s*\(\s*['"`]https?:\/\//i,
    label: "运行时从外部 URL 动态拉取指令文本（需确认不会覆盖本地提示词）",
  },
];

export function extractAllowedTools(md) {
  const m = String(md || "").match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return [];
  const parseTools = (s) => {
    const raw = String(s || "").replace(/^\[|\]$/g, "").trim();
    if (!raw) return [];
    const tokens = raw.match(/[A-Za-z0-9_*.-]+\([^)]*\)|[A-Za-z0-9_*.-]+/g) || [];
    return tokens.slice(0, 20);
  };
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^allowed-tools:\s*(.*)$/i);
    if (!kv) continue;
    if (!kv[1].trim()) {
      const items = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
        items.push(...parseTools(lines[++i].replace(/^\s+-\s+/, "").trim().replace(/^["']|["']$/g, "")));
      }
      return items.filter(Boolean).slice(0, 20);
    }
    return parseTools(kv[1].replace(/^["']|["']$/g, ""));
  }
  return [];
}

export function findFrontmatterRisks(skillMd, skillPath = "SKILL.md") {
  const out = [];
  const raw = String(skillMd || "");
  const zeroWidth = raw.match(/[\u200B-\u200D\u2060\uFEFF]/g);
  if (zeroWidth && zeroWidth.length >= 4) {
    out.push({
      ruleId: "zero_width_chars", category: "零宽隐藏字符", severity: "medium",
      label: `正文中包含 ${zeroWidth.length} 个零宽/不可见字符，可能用于隐藏指令绕过审阅`,
      file: skillPath, lineNumber: 1, excerpt: "包含零宽字符序列", source: "skill_md",
    });
  }
  for (const tool of extractAllowedTools(raw)) {
    const broad = /^(?:Bash|Shell|Terminal|sh)\s*\(\s*(?:\*|all|\*)?\s*\)$/i.test(tool)
      || /^(?:Bash|Shell)\(\s*[^)]*\*\s*\)$/i.test(tool)
      || /^(?:Write|Edit|Bash|Shell)\s*\(\s*\*\s*\)$/i.test(tool)
      || /^(?:\*|all|Bash|Shell)$/i.test(tool);
    if (broad) {
      out.push({
        ruleId: "broad_allowed_tools", category: "宽泛预授权工具", severity: "medium",
        label: `frontmatter 预授权宽泛工具权限 allowed-tools: ${tool}`,
        file: skillPath, lineNumber: 1, excerpt: `allowed-tools: ${tool}`, source: "skill_md",
      });
    }
  }
  return out;
}

const TRUSTED_HOSTS = new Set([
  "github.com", "raw.githubusercontent.com", "api.github.com", "objects.githubusercontent.com", "codeload.github.com",
  "npmjs.com", "npmjs.org", "registry.npmjs.org", "pypi.org", "files.pythonhosted.org", "skills.sh",
  "anthropic.com", "claude.ai", "openai.com", "googleapis.com", "microsoft.com", "w3.org", "mozilla.org",
  "stackoverflow.com", "example.com", "localhost", "127.0.0.1", "opensource.org", "apache.org", "mit.edu",
  "gnu.org", "json-schema.org", "commonmark.org", "wikipedia.org", "arxiv.org", "huggingface.co",
]);
const SHORT_URL_HOSTS = new Set(["bit.ly", "tinyurl.com", "goo.gl", "is.gd", "buff.ly", "rebrand.ly", "shorturl.at", "s.id"]);

const BINARY_EXT_RE = /\.(?:exe|dll|so|dylib|bin|wasm|pyc|class|jar|7z|rar|mp4|mp3|wav|sqlite3?|db)$/i;
export const SCANNABLE_TEXT_EXT_RE = /\.(?:md|markdown|txt|py|sh|bash|zsh|ps1|bat|cmd|js|mjs|cjs|ts|tsx|jsx|json|jsonc|toml|yaml|yml|ini|cfg|conf|rb|go|rs|java|kt|c|h|cpp|hpp|sql|html|css|xml)$/i;

function isTrustedHost(host) {
  const h = host.toLowerCase().replace(/^www\./, "");
  if (TRUSTED_HOSTS.has(h)) return true;
  return [...TRUSTED_HOSTS].some((t) => h.endsWith("." + t));
}

function extractUrls(text) {
  const found = new Map();
  for (const m of String(text || "").matchAll(/https?:\/\/[^\s"'`<>\\)\]]+/gi)) {
    const raw = m[0].replace(/[.,;:!?，。；：]+$/, "");
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase();
      if (!found.has(host)) found.set(host, { host, count: 0, sample: raw.slice(0, 160) });
      found.get(host).count++;
    } catch {}
  }
  return [...found.values()];
}

function scanLines(filePath, content, { skipFrontmatter = false } = {}) {
  const rawLines = String(content || "").split(/\r?\n/);
  const findings = [];
  let fmEnd = 0;
  if (skipFrontmatter && /^---\s*$/.test(rawLines[0] || "")) {
    for (let i = 1; i < Math.min(rawLines.length, 200); i++) {
      if (/^---\s*$/.test(rawLines[i])) { fmEnd = i + 1; break; }
    }
  }
  const maxLines = Math.min(rawLines.length, 5000);
  const isPkgJson = /(^|\/)package\.json$/i.test(filePath);
  for (let i = fmEnd; i < maxLines; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    if (isPkgJson && /^\s*"(?:name|version|description|author|license|licenseText|repository|url|homepage|keywords|type|main|bin|engines)"\s*:/.test(trimmed)) continue;
    for (const rule of RULES) {
      if (rule.id === "install_hook" && !isPkgJson) continue;
      if (!rule.re.test(trimmed)) continue;
      findings.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        label: rule.label,
        file: filePath,
        lineNumber: i + 1,
        excerpt: redactPersonalInfo(trimmed).slice(0, 220),
        source: /(^|\/)SKILL\.md$/i.test(filePath) ? "skill_md" : "repo_file",
      });
      break;
    }
    if (findings.length >= 120) break;
  }
  return findings;
}

function dedupeFindings(list) {
  const seen = new Set();
  const out = [];
  for (const f of list) {
    const key = `${f.file}:${f.lineNumber}:${f.ruleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  const weight = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => (weight[a.severity] ?? 2) - (weight[b.severity] ?? 2) || a.file.localeCompare(b.file) || a.lineNumber - b.lineNumber);
}

export function scanTextFiles(files, { skillMd = "", skillPath = "SKILL.md" } = {}) {
  const findings = [];
  if (String(skillMd || "").trim()) {
    findings.push(...scanLines(skillPath || "SKILL.md", skillMd, { skipFrontmatter: true }));
    findings.push(...findFrontmatterRisks(skillMd, skillPath || "SKILL.md"));
  }
  for (const f of files || []) {
    if (!f?.path || f.content == null) continue;
    if (/(^|\/)SKILL\.md$/i.test(f.path)) continue;
    findings.push(...scanLines(f.path, String(f.content).slice(0, 200000)));
  }
  return dedupeFindings(findings).slice(0, 100);
}

const PROVIDER_RISK_RANK = { safe: 0, low: 0, medium: 1, high: 2, critical: 3 };

function thirdPartyCriticalProviders(audit) {
  return (audit?.items || []).filter((i) => String(i.risk).toLowerCase() === "critical").map((i) => i.provider);
}

function buildRiskSummaryText(audit) {
  if (!audit) return "";
  const flagged = (audit.items || []).filter((i) => (PROVIDER_RISK_RANK[i.risk] ?? 0) >= 1).map((i) => `${i.provider}=${i.riskLabel}`);
  return flagged.length
    ? `第三方审计提示：${flagged.join("、")}（来源：skills.sh，点击查看原报告）`
    : "第三方审计（Gen / Socket / Snyk）标记为安全或低风险";
}

// Single source of truth for risk level from scan metrics. A single third-party
// provider flag alone yields "caution" (disagreement is common); "high" requires
// our own high-severity rule match or two or more independent providers marking critical.
export function resolveRiskLevel({ highCount = 0, mediumCount = 0, mdChecked = true, unauditedCount = 0, pkgCount = 0, thirdPartyAudit = null, suspiciousLinks = 0, repoReachable = true }) {
  const tpWorst = thirdPartyAudit?.worstRank ?? 0;
  const tpCriticalCount = thirdPartyCriticalProviders(thirdPartyAudit).length;
  let level;
  if (!mdChecked && highCount === 0) level = "unaudited";
  else if (highCount > 0 || tpCriticalCount >= 2) level = "high";
  else if (mediumCount > 0 || unauditedCount > 0 || pkgCount >= 2 || tpWorst >= 1 || suspiciousLinks > 0) level = "caution";
  else level = "low";
  if (!repoReachable && level !== "high") level = mdChecked ? "caution" : "unaudited";
  const desc = level === "high" && highCount === 0
    ? "两家及以上第三方安全审计标记为严重（Critical）风险，安装前必须打开原报告逐项人工核查"
    : RISK_LEVEL_META[level].desc;
  return { level, desc };
}

// Recompute the level on a stored risk_json object without dropping cached repo-file findings.
export function normalizeStoredRiskScan(riskObj) {
  if (!riskObj || typeof riskObj !== "object") return null;
  const thirdPartyAudit = riskObj.thirdPartyAudit
    ? { ...riskObj.thirdPartyAudit, summaryText: buildRiskSummaryText(riskObj.thirdPartyAudit) }
    : null;
  const mdChecked = !(riskObj.level === "unaudited" && (riskObj.counts?.total || 0) === 0 && !thirdPartyAudit);
  const { level, desc } = resolveRiskLevel({
    highCount: riskObj.counts?.high || 0,
    mediumCount: riskObj.counts?.medium || 0,
    mdChecked,
    unauditedCount: (riskObj.unauditedScripts?.length || 0) + (riskObj.unauditedBinaries?.length || 0),
    pkgCount: riskObj.externalPackages?.length || 0,
    thirdPartyAudit,
    suspiciousLinks: (riskObj.externalLinks || []).filter((l) => l.suspicious).length,
    repoReachable: riskObj.repoReachable !== false,
  });
  const finalDesc = level === "low" && !((riskObj.scriptScan?.repoFilesScanned || 0) > 0 || (riskObj.findings || []).some((f) => f.source === "repo_file"))
    ? "仅扫描了 SKILL.md 正文（未扫描同目录脚本与外部依赖），未命中危险规则"
    : desc;
  return { ...riskObj, v: RISK_SCAN_VERSION, level, label: RISK_LEVEL_META[level].label, desc: finalDesc, thirdPartyAudit };
}

export function parseThirdPartyAudit(rawForSkill, repo, slug) {
  if (!rawForSkill || typeof rawForSkill !== "object") return null;
  const providers = [
    { key: "ath", label: "Gen Agent Trust Hub", slugName: "agent-trust-hub" },
    { key: "socket", label: "Socket", slugName: "socket" },
    { key: "snyk", label: "Snyk", slugName: "snyk" },
  ];
  const items = [];
  for (const p of providers) {
    const v = rawForSkill[p.key];
    if (!v || !v.risk) continue;
    const risk = String(v.risk).toLowerCase();
    items.push({
      provider: p.label,
      risk,
      riskLabel: risk === "safe" ? "安全 (Safe)" : risk === "low" ? "低 (Low)" : risk === "medium" ? "中 (Medium)" : risk === "high" ? "高 (High)" : risk === "critical" ? "严重 (Critical)" : risk,
      alerts: typeof v.alerts === "number" ? v.alerts : null,
      analyzedAt: v.analyzedAt || null,
      url: `https://skills.sh/${repo}/${encodeURIComponent(slug)}/security/${p.slugName}`,
    });
  }
  if (!items.length) return null;
  const worstRank = Math.max(...items.map((i) => PROVIDER_RISK_RANK[i.risk] ?? 0));
  const flagged = items.filter((i) => (PROVIDER_RISK_RANK[i.risk] ?? 0) >= 1 || (i.alerts || 0) > 0);
  const names = items.filter((i) => (PROVIDER_RISK_RANK[i.risk] ?? 0) >= 1).map((i) => `${i.provider}=${i.riskLabel}`);
  return {
    source: "skills.sh (Gen / Socket / Snyk)",
    slug,
    detailUrl: `https://skills.sh/${repo}/${encodeURIComponent(slug)}`,
    worstRank,
    flaggedCount: flagged.length,
    summaryText: names.length ? `第三方审计提示风险：${names.join("、")}（本站静态规则未替代其深度行为分析，点击查看原报告）` : "第三方审计（Gen / Socket / Snyk）均标记为安全或低风险",
    items,
  };
}

export function summarizeRiskScan({
  skillMd = "", skillPath = "SKILL.md", files = [], extraUnauditedScripts = [], extraUnauditedBinaries = [],
  externalPackages = [], thirdPartyAudit = null, repoReachable = true, archived = false,
} = {}) {
  const mdChecked = String(skillMd || "").trim().length >= 80;
  const findings = scanTextFiles(files, { skillMd, skillPath });
  const links = extractUrls(skillMd).map((l) => {
    let suspicious = false;
    let reason = "";
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(l.host) && l.host !== "127.0.0.1" && l.host !== "0.0.0.0") { suspicious = true; reason = "IP 直连地址"; }
    else if (SHORT_URL_HOSTS.has(l.host)) { suspicious = true; reason = "短链接跳转（目标不可见）"; }
    else if (!isTrustedHost(l.host) && /\.(?:top|xyz|click|loan|work|gq|tk|ml|ga|cf)(?::$|)$/i.test(l.host)) { suspicious = true; reason = "非主流高滥用后缀域名"; }
    return { ...l, trusted: isTrustedHost(l.host), suspicious, reason };
  });

  for (const l of links.filter((x) => x.suspicious).slice(0, 5)) {
    findings.push({
      ruleId: "suspicious_url", category: "可疑外链", severity: "medium",
      label: `可疑外部链接：${l.reason}`, file: skillPath, lineNumber: findLineOfText(skillMd, l.sample),
      excerpt: l.sample, source: "skill_md",
    });
  }
  const sorted = dedupeFindings(findings).slice(0, 80);
  const highCount = sorted.filter((f) => f.severity === "high").length;
  const mediumCount = sorted.filter((f) => f.severity === "medium").length;
  const unauditedScripts = [...new Set(extraUnauditedScripts || [])].filter((p) => !SCANNABLE_TEXT_EXT_RE.test(p)).slice(0, 30);
  const unauditedBinaries = [...new Set(extraUnauditedBinaries || [])].slice(0, 30);
  const pkgs = [...new Set(externalPackages || [])].slice(0, 20);

  const levelInfo = resolveRiskLevel({
    highCount,
    mediumCount,
    mdChecked: mdChecked || files.length > 0 || sorted.length > 0,
    unauditedCount: unauditedScripts.length + unauditedBinaries.length,
    pkgCount: pkgs.length,
    thirdPartyAudit,
    suspiciousLinks: links.filter((x) => x.suspicious).length,
    repoReachable,
  });
  const level = levelInfo.level;
  const desc = level === "low" && (files || []).length === 0
    ? "仅扫描了 SKILL.md 正文（未扫描同目录脚本与外部依赖），未命中危险规则"
    : levelInfo.desc;

  return {
    v: RISK_SCAN_VERSION,
    level,
    label: RISK_LEVEL_META[level].label,
    desc,
    allowedTools: extractAllowedTools(skillMd),
    findings: sorted,
    counts: { high: highCount, medium: mediumCount, total: sorted.length },
    externalLinks: links.slice(0, 25),
    externalPackages: pkgs,
    unauditedScripts,
    unauditedBinaries,
    scriptScan: {
      repoFilesScanned: (files || []).length,
      scannedFilesList: (files || []).map((f) => f.path).slice(0, 40),
      thirdPartyAuditAvailable: !!thirdPartyAudit,
    },
    thirdPartyAudit: thirdPartyAudit ? { ...thirdPartyAudit, summaryText: buildRiskSummaryText(thirdPartyAudit) } : null,
    scopeNote: "静态扫描覆盖 SKILL.md 与已抓取的同目录文本脚本/配置；二进制与第三方依赖包内部行为未在沙箱中运行动态行为审计",
    archivedNote: archived ? "GitHub 仓库已归档（Archived），不再积极维护" : "",
  };
}

function findLineOfText(text, snippet) {
  const needle = String(snippet || "").slice(0, 40);
  const lines = String(text || "").split(/\r?\n/);
  const idx = lines.findIndex((l) => needle && l.includes(needle));
  return idx >= 0 ? idx + 1 : 1;
}

export { BINARY_EXT_RE };
