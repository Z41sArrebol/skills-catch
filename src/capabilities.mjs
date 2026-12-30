// Static capability extraction from real SKILL.md evidence lines.
// Separates "checked in SKILL.md" facts from "model-inferred" dependency tags and "unchecked" script files.

const CAP_DEFS = [
  {
    key: "network",
    label: "网络访问",
    patterns: [
      /https?:\/\/(?:api\.[a-z0-9-]+\.[a-z.]+|[^\s)"'`]*\/(?:v1|api|graphql)(?:\/|\b))/i,
      /\b(curl\s+(?:-|[a-z]|https?:)|wget\s+https?:|axios\.|requests\.(get|post|put|request)|httpx\.|urllib\.request|Invoke-WebRequest|Invoke-RestMethod|fetch\(['"`]https?)\b/i,
      /(api[_ -]?request|webhook|rest api|联网请求|网络请求|发送请求|调用.{0,8}(?:接口|api)|抓取网页|网页抓取)/i,
    ],
  },
  {
    key: "shell",
    label: "Shell / 脚本执行",
    patterns: [
      /^\s*```(?:bash|sh|shell|zsh|powershell|ps1)\s*$/i,
      /^\s*(?:[-*]\s+)?(?:[$>]\s*)?(?:python3?|bash|node|npx|npm|pip|uv)\s+[\w./@-]{2,}/i,
      /`(?:python3?|bash|node|npx|npm|pip|uv)\s+[^`\n]{2,}`/i,
      /(subprocess\.(run|popen)|os\.system|execSync|spawnSync|child_process|powershell -Command|sh -c )/i,
      /(执行脚本|运行命令|命令行执行|执行命令|shell 命令)/i,
    ],
  },
  {
    key: "fs",
    label: "文件读写",
    patterns: [
      /(open\([^)]*['"][wa]['"]|writeFileSync|readFileSync|fs\.write|fs\.read|Path\(.*\)\.write_text|\.save\()/i,
      /(写入文件|保存到.{0,8}文件|读取本地文件|读写文件|生成.{0,6}(?:文件|报告|表格|文档|图片|视频)并(?:保存|导出)|导出为|输出到.{0,6}(?:目录|文件夹))/i,
    ],
  },
  {
    key: "browser",
    label: "浏览器控制",
    patterns: [
      /\b(playwright|puppeteer|chromium\.launch|browser\.newPage|selenium|chrome-devtools|agent-browser)\b/i,
      /(浏览器自动化|自动打开浏览器|控制浏览器|点击按钮|填写表单|填表单)/i,
    ],
  },
  {
    key: "credentials",
    label: "凭据 / 密钥读取",
    patterns: [
      /(process\.env\.[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)|os\.environ\[['"][A-Z0-9_]*(?:KEY|TOKEN|SECRET)|\$env:[A-Z0-9_]*(?:KEY|TOKEN))/i,
      /\b([A-Z][A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|SECRET_KEY|AUTH_TOKEN)|api[_ -]?key|access[_ -]?token)\b/i,
      /(密钥|凭证|访问令牌|环境变量.{0,12}(?:key|token|密钥)|keychain|钥匙串|cookie.{0,6}(?:导出|读取|同步))/i,
    ],
  },
];

export const CAPABILITIES_VERSION = 3;

const CREDENTIAL_FALSE_POSITIVE = /无需.{0,6}(api key|密钥|token)|不需要.{0,6}(api key|密钥|token)|不要.{0,8}(api key|密钥|token)|泄露.{0,6}(key|token|密钥)|without (an )?api key|no api key( required)?|does not require.{0,48}(api key|credentials|token)|no (api[_ -]?keys?|tokens?) (are )?needed/i;
const NETWORK_FALSE_POSITIVE = /纯本地|完全离线|无需联网|不联网运行|offline[- ]only|does not require.{0,48}(network|internet|api)|no network (requests?|access)|do not (make|send|perform) (any )?(network|http|api) (requests?|calls?)|without (network|internet) access/i;

export function redactPersonalInfo(text) {
  return String(text || "")
    .replace(/(C:\\+Users\\+|C:\/Users\/|\/Users\/|\/home\/)[^/\\\s"'`]+/gi, "$1<redacted>")
    .replace(/\bsk-[A-Za-z0-9]{20,}\b/g, "sk-<redacted>")
    .replace(/\b(ghp_|gho_|github_pat_)[A-Za-z0-9_]{16,}\b/g, "$1<redacted>");
}

export function redactDeep(value) {
  if (typeof value === "string") return redactPersonalInfo(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

export function extractReferencedAssets(skillMd) {
  const raw = String(skillMd || "").replace(/^---[\s\S]*?---/, "");
  const scriptSet = new Set();
  const scriptRe = /(?:^|[\s"'`>(=])((?:\.?\/)?(?:[\w.-]+\/)+[\w.-]+\.(?:py|sh|bash|mjs|cjs|js|ts)|[\w.-]+\.(?:py|sh|mjs)|(?:requirements(?:-[\w.]+)?\.txt|pyproject\.toml|package\.json|setup\.py|Pipfile))/gim;
  for (const m of raw.matchAll(scriptRe)) {
    const clean = m[1].replace(/^\.\//, "").replace(/^[(`"']+/, "");
    if (clean.length > 2 && clean.length < 120 && !clean.startsWith("http")) scriptSet.add(redactPersonalInfo(clean));
    if (scriptSet.size >= 8) break;
  }

  const pkgSet = new Set();
  const installRe = /\b(?:pip3?\s+install|uv\s+pip\s+install|npm\s+(?:install|i)|pnpm\s+(?:add|install)|bun\s+add)\s+([^\n`;&|]+)/gi;
  for (const m of raw.matchAll(installRe)) {
    for (const tok of m[1].trim().split(/\s+/).slice(0, 8)) {
      const pkg = tok.replace(/^["']|["']$/g, "").split(/[=<>~@\[]/)[0];
      if (/^[A-Za-z0-9][\w.-]{1,40}$/.test(pkg) && !["-r", "--user", "-q", "--quiet", "install"].includes(pkg)) pkgSet.add(pkg);
      if (pkgSet.size >= 8) break;
    }
    if (pkgSet.size >= 8) break;
  }
  return { referencedScripts: [...scriptSet], externalPackages: [...pkgSet] };
}

export function extractCapabilities(skillMd, deps = [], modelSecurity = "") {
  const rawMd = String(skillMd || "");
  // Strip YAML frontmatter so `name: agent-browser` is never cited as runtime evidence.
  const fmMatch = rawMd.match(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n/);
  const fmOffset = fmMatch ? fmMatch[0].split(/\r?\n/).length - 1 : 0;
  const bodyOnly = fmMatch ? rawMd.slice(fmMatch[0].length) : rawMd;
  const bodyLines = bodyOnly.split(/\r?\n/);
  const allLines = bodyOnly ? [...Array(fmOffset).fill(""), ...bodyLines] : String(skillMd || "").split(/\r?\n/);
  const checked = String(skillMd || "").trim().length >= 80;
  const found = {};
  const evidence = [];

  for (const def of CAP_DEFS) {
    const hits = [];
    for (let i = 0; i < allLines.length && hits.length < 3; i++) {
      const line = allLines[i].trim();
      // Skip code-fence markers and bare shell prompts that carry no concrete command.
      if (!line || line.length < 4 || /^(`{3,}|~{3,})(bash|sh|shell|zsh|powershell|ps1|python)?$/i.test(line)) continue;
      if (def.patterns.some((re) => re.test(line))) {
        if (def.key === "network" && NETWORK_FALSE_POSITIVE.test(line)) continue;
        if (def.key === "credentials" && CREDENTIAL_FALSE_POSITIVE.test(line)) continue;
        hits.push({ line: redactPersonalInfo(line).slice(0, 180), lineNumber: i + 1 });
      }
    }
    found[def.key] = hits.length > 0;
    for (const h of hits) evidence.push({ capability: def.key, label: def.label, ...h, source: "SKILL.md" });
  }

  const depsList = Array.isArray(deps) ? deps.map(String) : [];
  const depsText = depsList.join(" ");
  const inferred = {
    network: /联网|API Key|http/i.test(depsText),
    shell: /Shell|Python|脚本|Node\.js|命令/i.test(depsText),
    fs: /读写文件|文件/i.test(depsText),
    browser: /浏览器/i.test(depsText),
    credentials: /API Key|密钥|凭证/i.test(depsText),
  };
  const items = {};
  for (const def of CAP_DEFS) {
    const isFound = found[def.key];
    const isInferred = !isFound && inferred[def.key];
    items[def.key] = {
      label: def.label,
      present: isFound || isInferred,
      status: isFound ? "checked" : (isInferred ? "inferred" : (checked ? "not_found" : "unchecked")),
    };
  }

  const secText = String(modelSecurity || "");
  const securityImpliesNetwork = /联网|网络请求|访问\s*(?:API|接口|网络)|请求\s*(?:外部|远程)|调用\s*(?:外部|云端|API)|下载安装/i.test(secText)
    && !/无需联网|不联网|离线|纯本地/.test(secText);
  const networkBlocked = items.network.present || items.credentials.present || /联网|API Key/i.test(depsText) || securityImpliesNetwork;
  const offlineBasis = !networkBlocked && checked ? "checked" : (networkBlocked ? (found.network || found.credentials ? "checked" : "inferred") : "unchecked");
  const { referencedScripts, externalPackages } = extractReferencedAssets(skillMd);
  return {
    v: CAPABILITIES_VERSION,
    checked,
    basis: checked ? "SKILL.md 全文静态扫描 + 模型依赖标签" : "仅模型依赖标签（未读取到完整 SKILL.md）",
    offlineSafe: !networkBlocked,
    offlineBasis,
    network: items.network.present,
    shell: items.shell.present,
    fs: items.fs.present,
    browser: items.browser.present,
    credentials: items.credentials.present,
    items,
    evidence: evidence.slice(0, 12),
    referencedScripts,
    externalPackages,
    inspectionScope: {
      skillMdChecked: checked,
      repoScriptsChecked: false,
      externalDependenciesChecked: false,
      note: "仅检查 SKILL.md 文本；仓库脚本、二进制与外部依赖包内部行为尚未检查",
    },
    uncheckedNote: "未提及仅表示 SKILL.md 文本未出现相关证据，不代表仓库脚本或外部依赖包没有该行为",
    modelSecurityNote: redactPersonalInfo(modelSecurity || ""),
  };
}
