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
      /```(?:bash|sh|shell|zsh|powershell|ps1)\b/i,
      /\b(bash |sh -c|subprocess\.(run|popen)|os\.system|execSync|spawnSync|child_process|powershell|npx |npm run |python3? )/i,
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

const CREDENTIAL_FALSE_POSITIVE = /无需.{0,6}(api key|密钥|token)|不需要.{0,6}(api key|密钥|token)|不要.{0,8}(api key|密钥|token)|泄露.{0,6}(key|token|密钥)|without (an )?api key|no api key required/i;
const NETWORK_FALSE_POSITIVE = /纯本地|完全离线|无需联网|不联网运行|offline[- ]only/i;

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

export function extractCapabilities(skillMd, deps = [], modelSecurity = "") {
  const lines = String(skillMd || "").split(/\r?\n/);
  const checked = String(skillMd || "").trim().length >= 80;
  const found = {};
  const evidence = [];

  for (const def of CAP_DEFS) {
    const hits = [];
    for (let i = 0; i < lines.length && hits.length < 3; i++) {
      const line = lines[i].trim();
      if (!line || line.length < 4 || line.startsWith("description:")) continue;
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

  const networkBlocked = items.network.present || items.credentials.present || /联网|API Key/i.test(depsText);
  return {
    checked,
    basis: checked ? "SKILL.md 静态扫描 + 模型依赖标签" : "仅模型依赖标签（未读取到完整 SKILL.md）",
    offlineSafe: !networkBlocked,
    offlineBasis: items.network.status === "checked" || items.credentials.status === "checked"
      ? "checked"
      : (networkBlocked ? "inferred" : "unchecked"),
    network: items.network.present,
    shell: items.shell.present,
    fs: items.fs.present,
    browser: items.browser.present,
    credentials: items.credentials.present,
    items,
    evidence: evidence.slice(0, 12),
    uncheckedNote: "仅静态检查 SKILL.md 文本，未执行或逐行审计仓库内其他脚本与二进制文件",
    modelSecurityNote: redactPersonalInfo(modelSecurity || ""),
  };
}
