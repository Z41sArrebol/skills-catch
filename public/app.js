(function () {
  const $ = (id) => document.getElementById(id);
  const icon = (name, size = 16) => (window.neatIcon ? window.neatIcon(name, size) : "");
  const esc = (s) => String(s == null ? "" : s)
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{20E3}\u{200D}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}]/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "#");

  const PLATFORM_META = {
    x: { label: "X (Twitter)", short: "X", mark: "X" },
    reddit: { label: "Reddit", short: "Reddit", mark: "R/" },
    github: { label: "GitHub", short: "GitHub", mark: "GH" },
    hackernews: { label: "Hacker News", short: "HN", mark: "Y" },
    devto: { label: "dev.to", short: "dev.to", mark: "D" },
    v2ex: { label: "V2EX", short: "V2EX", mark: "V2" },
    juejin: { label: "掘金", short: "掘金", mark: "掘" },
  };

  const RUN_STATUS_META = {
    ok: { label: "已完成", cls: "ok" },
    running: { label: "运行中", cls: "running" },
    interrupted: { label: "已中断", cls: "muted" },
    cancelled: { label: "已中止", cls: "muted" },
    error: { label: "出错", cls: "error" },
  };

  const RUNTIME_META = [
    { key: "", label: "全部形态" },
    { key: "prompt", label: "纯提示词" },
    { key: "hybrid", label: "提示词 + 脚本" },
    { key: "script", label: "脚本驱动" },
  ];

  const HOT_NEEDS = [
    "把 PDF 里的表格提取成 Excel",
    "审查代码里的安全漏洞",
    "写一份结构清晰的 PPT 演示稿",
    "帮我写高质量的中文技术文章",
    "自动化操作网页抓取信息",
    "把视频音频转成带时间轴的字幕",
  ];

  const state = {
    view: "skills",
    category: "",
    platform: "",
    runtime: "",
    sort: "hot",
    keyword: "",
    searchMode: false,
    searchQuery: "",
    searchItems: [],
    searchPool: [],
    scoreCache: {},
    minStars: 0,
    minScore: 0,
    safeDeps: false,
    searchMeta: null,
    adminEnabled: true,    categories: [],
    stats: { skills: 0, posts: 0, mentions: 0, byPlatform: {}, postPlatforms: {} },
    modelConfigured: false,
    upvoted: new Set(JSON.parse(localStorage.getItem("sc_upvoted") || "[]")),
    saved: new Set(JSON.parse(localStorage.getItem("sc_saved") || "[]")),
    postsOffset: 0,
    postsPlatform: "",
    postsLinkedOnly: true,
    postsCache: [],
    crawlTimer: null,
  };

  function saveSets() {
    localStorage.setItem("sc_upvoted", JSON.stringify([...state.upvoted]));
    localStorage.setItem("sc_saved", JSON.stringify([...state.saved]));
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2200);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function fmtNum(n) {
    n = Number(n || 0);
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "w";
    if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
    return String(n);
  }

  function fmtDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const days = Math.floor((Date.now() - d.getTime()) / 86400000);
    if (days === 0) return "今天";
    if (days === 1) return "昨天";
    if (days < 30) return days + " 天前";
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function catByKey(key) {
    return state.categories.find((c) => c.key === key) || { key, label: key || "其他", color: "#5b6ee1", icon: "package" };
  }

  function pickCoverTheme(skill, hash) {
    const hay = ((skill.name || "") + " " + (skill.tags || []).join(" ") + " " + (skill.summary || "")).toLowerCase();
    const rules = [
      { key: "git", re: /git|commit|branch|worktree/ },
      { key: "test", re: /test|测试|qa\b|tdd|playwright|cypress|e2e|unit/ },
      { key: "api", re: /api|mcp|接口|sdk|rest|webhook|graphql/ },
      { key: "browser", re: /browser|浏览器|网页|web 抓取|crawl|scrape|爬虫/ },
      { key: "pdf", re: /pdf|word|docx|ocr|文档/ },
      { key: "excel", re: /excel|xlsx|表格|spreadsheet|csv/ },
      { key: "ppt", re: /ppt|pptx|幻灯片|演示|slide/ },
      { key: "video", re: /video|视频|剪辑|remotion|动画|motion|film|reel/ },
      { key: "audio", re: /audio|音频|tts|语音|配音|字幕|transcri|音乐|sound/ },
      { key: "image", re: /image|图片|海报|插画|绘图|logo|ui\b|界面|视觉|封面/ },
      { key: "data", re: /sql|database|数据|db\b|analytics|chart|可视化|统计|金融|量化/ },
      { key: "search", re: /search|检索|搜索|论文|paper|research|文献|调研|研究/ },
      { key: "security", re: /security|安全|漏洞|vuln|audit|审计|渗透|加密/ },
      { key: "deploy", re: /docker|deploy|部署|k8s|kubernetes|cloud|ci\/cd|infra/ },
      { key: "write", re: /writ|写作|文案|文章|博客|翻译|translate|小说|润色|邮件/ },
      { key: "agent", re: /agent|智能体|prompt|提示词|skill|workflow|工作流|brainstorm|plan|规划/ },
    ];
    for (const r of rules) if (r.re.test(hay)) return r.key;
    const byCat = {
      dev: ["code", "api", "git", "test", "agent"],
      office: ["pdf", "excel", "ppt", "write"],
      data: ["data", "excel", "search"],
      design: ["image", "design"],
      media: ["video", "audio", "image"],
      security: ["security", "test", "code"],
      automation: ["agent", "api", "browser", "deploy"],
      research: ["search", "write", "data"],
      writing: ["write", "translate"],
      learning: ["search", "write", "code"],
    };
    const list = byCat[skill.category] || ["code", "write", "agent"];
    return list[hash % list.length];
  }

  function renderCoverArt(skill) {
    const cat = catByKey(skill.category);
    const color = cat.color;
    let hash = 0;
    const seedStr = (skill.id || "") + (skill.name || "");
    for (let i = 0; i < seedStr.length; i++) hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
    const theme = pickCoverTheme(skill, hash);
    const v = (hash >>> 2) % 2;
    const bgs = ["#f6f4ee", "#f3f4f0", "#f7f3ee", "#f2f5f4", "#f5f2ef"];
    const bg = bgs[hash % bgs.length];
    const card = "#fffdf9";
    const line = "#ded9cf";
    const lineSoft = "#e9e4da";
    const muteSoft = "#d3cdc1";
    const c2 = "#c46a4a";
    const c2Soft = "rgba(196,106,74,0.13)";
    const accentSoft = color + "20";
    const accentMid = color + "44";
    const gridId = "cg-" + (skill.id || "x").replace(/[^a-z0-9]/gi, "") + "-" + (hash % 997);
    const defs = `<defs><pattern id="${gridId}" width="22" height="22" patternUnits="userSpaceOnUse"><path d="M22 0H0V22" fill="none" stroke="#e8e3d9" stroke-width="0.7" opacity=".75"/></pattern></defs>`;
    const bgLayer = `<rect width="320" height="116" fill="${bg}"/><rect width="320" height="116" fill="url(#${gridId})"/><circle cx="${hash % 2 ? 278 : 64}" cy="96" r="62" fill="${accentSoft}" opacity=".5"/>`;

    const badge = (label, x, y, fillC, textC) => `<rect x="${x}" y="${y}" width="${Math.max(30, label.length * 6.4 + 14)}" height="18" rx="5" fill="${fillC}" stroke="${textC}" stroke-opacity=".25"/><text x="${x + Math.max(30, label.length * 6.4 + 14) / 2}" y="${y + 12.5}" text-anchor="middle" font-family="Georgia,serif" font-size="10" font-weight="700" fill="${textC}">${label}</text>`;
    const tagW = (t) => Math.min(176, t.length * 6 + 14);
    const tagLabel = (txt) => {
      const w = tagW(txt);
      return `<rect x="9" y="94" width="${w}" height="16" rx="4" fill="rgba(255,253,249,.92)" stroke="${lineSoft}"/><text x="${9 + w / 2}" y="105" text-anchor="middle" font-family="Georgia, 'Noto Serif SC', serif" font-size="9.5" font-weight="600" fill="${color}">${txt.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</text>`;
    };

    let art = "";
    let label = cat.en || "SKILL";

    switch (theme) {
      case "git":
        label = "GIT WORKFLOW";
        art = v === 0
          ? `<rect x="64" y="32" width="192" height="60" rx="10" fill="${card}" stroke="${line}"/>
             <path d="M108 80 V54 M108 54 H196 V70 H150 V46 H236" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round"/>
             <circle cx="108" cy="80" r="5.5" fill="${card}" stroke="${color}" stroke-width="2"/>
             <circle cx="108" cy="54" r="5" fill="${color}"/>
             <circle cx="108" cy="46" r="4.5" fill="${c2}"/>
             <circle cx="236" cy="46" r="5.5" fill="${card}" stroke="${c2}" stroke-width="2"/>
             <circle cx="196" cy="70" r="5" fill="${color}"/>
             <circle cx="196" cy="54" r="5" fill="${card}" stroke="${color}" stroke-width="2"/>
             ${badge("main", 218, 30, accentSoft, color)}`
          : `<rect x="56" y="32" width="106" height="62" rx="8" fill="${card}" stroke="${line}"/><text x="66" y="48" font-family="Consolas,monospace" font-size="10.5" font-weight="700" fill="${color}">+ feat: ui</text><rect x="66" y="54" width="70" height="4" rx="2" fill="${color}" opacity=".55"/><rect x="66" y="62" width="52" height="4" rx="2" fill="${color}" opacity=".4"/><text x="66" y="81" font-family="Consolas,monospace" font-size="10.5" font-weight="700" fill="${c2}">- old: css</text>
             <path d="M168 62 H190" stroke="${color}" stroke-width="2"/><polygon points="186,57 196,62 186,67" fill="${color}"/>
             <circle cx="238" cy="62" r="28" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><path d="M225 62 L234 71 L252 52" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`;
        break;
      case "test":
        label = "TEST & QA";
        art = v === 0
          ? `<rect x="62" y="26" width="196" height="72" rx="9" fill="${card}" stroke="${line}"/>
             ${[0, 1, 2].map((i) => `<rect x="76" y="${34 + i * 20}" width="14" height="14" rx="4" fill="${color}"/><path d="M79 ${41 + i * 20} l3.5 3.5 l5.5 -6" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/><rect x="100" y="${38 + i * 20}" width="${84 + (i * 23) % 36}" height="6" rx="3" fill="${i === 1 ? accentMid : muteSoft}"/>`).join("")}
             ${badge("PASS", 210, 34, "rgba(77,138,90,.12)", "#3f7a4c")}`
          : (() => {
            const pct = 86 + (hash % 13);
            const dash = Math.round(169.6 * pct / 100);
            return `<circle cx="116" cy="60" r="27" fill="none" stroke="${line}" stroke-width="6"/><circle cx="116" cy="60" r="27" fill="none" stroke="${color}" stroke-width="6" stroke-dasharray="${dash} 170" stroke-linecap="round" transform="rotate(-90 116 60)"/><text x="116" y="65" text-anchor="middle" font-family="Georgia,serif" font-size="15" font-weight="700" fill="${color}">${pct}%</text>
             <rect x="162" y="34" width="104" height="52" rx="8" fill="${card}" stroke="${line}"/><rect x="174" y="45" width="${42 + (hash % 26)}" height="6" rx="3" fill="${color}"/><rect x="174" y="58" width="${60 + (hash % 22)}" height="5" rx="2.5" fill="${muteSoft}"/><rect x="174" y="69" width="${48 + (hash % 20)}" height="5" rx="2.5" fill="${accentMid}"/>`;
          })();
        break;
      case "api":
        label = "API / MCP";
        art = v === 0
          ? `<rect x="56" y="38" width="64" height="44" rx="8" fill="${card}" stroke="${color}" stroke-width="1.2"/>${badge("GET", 66, 50, accentSoft, color)}
             <path d="M126 60 H166" stroke="${color}" stroke-width="2" stroke-dasharray="4 3"/><polygon points="162,55 172,60 162,65" fill="${color}"/>
             <rect x="178" y="32" width="96" height="62" rx="9" fill="${card}" stroke="${line}"/><rect x="190" y="43" width="44" height="6" rx="3" fill="${color}"/><rect x="190" y="55" width="70" height="5" rx="2.5" fill="${muteSoft}"/><rect x="190" y="66" width="56" height="5" rx="2.5" fill="${muteSoft}"/><rect x="190" y="78" width="44" height="6" rx="3" fill="${c2}" opacity=".65"/>`
          : `<circle cx="96" cy="60" r="23" fill="${card}" stroke="${color}" stroke-width="1.6"/><text x="96" y="64" text-anchor="middle" font-family="Georgia,serif" font-size="11" font-weight="700" fill="${color}">MCP</text>
             ${[0, 1, 2].map((i) => { const ys = [36, 62, 88]; const x = 182 + (i === 1 ? 14 : 0); return `<path d="M119 60 C140 60 ${x - 20} ${ys[i]} ${x - 2} ${ys[i]}" fill="none" stroke="${color}" stroke-width="1.5" opacity=".6"/><rect x="${x}" y="${ys[i] - 10}" width="60" height="20" rx="5" fill="${i === 1 ? color : card}" ${i !== 1 ? `stroke="${line}"` : ""}/><rect x="${x + 10}" y="${ys[i] - 2}" width="40" height="4" rx="2" fill="${i === 1 ? "#fff" : muteSoft}"/>`; }).join("")}`;
        break;
      case "browser":
        label = "WEB BROWSER";
        art = v === 0
          ? `<rect x="64" y="28" width="196" height="74" rx="9" fill="${card}" stroke="${line}"/><path d="M64 45 H260" stroke="${line}"/><rect x="96" y="34" width="118" height="6" rx="3" fill="#fff" stroke="${line}"/><circle cx="75" cy="37" r="2.5" fill="${c2}" opacity=".8"/>
             <rect x="76" y="53" width="78" height="38" rx="5" fill="${accentSoft}"/><circle cx="108" cy="71" r="10" fill="none" stroke="${color}" stroke-width="2.8"/><line x1="115" y1="78" x2="125" y2="88" stroke="${color}" stroke-width="3.2" stroke-linecap="round"/>
             <rect x="166" y="55" width="80" height="7" rx="3.5" fill="${color}" opacity=".8"/><rect x="166" y="69" width="66" height="5" rx="2.5" fill="${muteSoft}"/><rect x="166" y="80" width="46" height="5" rx="2.5" fill="${accentMid}"/>`
          : `<rect x="78" y="30" width="166" height="72" rx="8" fill="${card}" stroke="${line}"/><rect x="78" y="30" width="166" height="18" rx="8" fill="${accentSoft}"/><rect x="92" y="58" width="58" height="7" rx="3.5" fill="${color}"/><rect x="162" y="58" width="58" height="7" rx="3.5" fill="${muteSoft}"/><rect x="92" y="74" width="130" height="5" rx="2.5" fill="${line}"/><rect x="92" y="85" width="104" height="5" rx="2.5" fill="${line}"/><circle cx="224" cy="86" r="12" fill="${color}"/><path d="M218 86 L222 90 L230 82" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"/>`;
        break;
      case "pdf":
        label = "PDF / DOCS";
        art = v === 0
          ? `<rect x="64" y="28" width="66" height="78" rx="7" fill="${card}" stroke="${line}"/><rect x="74" y="40" width="38" height="14" rx="4" fill="${c2Soft}"/><text x="93" y="50.5" text-anchor="middle" font-family="Georgia,serif" font-size="10" font-weight="700" fill="${c2}">PDF</text><rect x="74" y="62" width="44" height="4" rx="2" fill="${muteSoft}"/><rect x="74" y="71" width="38" height="4" rx="2" fill="${muteSoft}"/><rect x="74" y="80" width="42" height="4" rx="2" fill="${muteSoft}"/>
             <path d="M138 66 H162" stroke="${color}" stroke-width="2"/><polygon points="158,61 168,66 158,71" fill="${color}"/>
             <rect x="176" y="28" width="76" height="74" rx="7" fill="${card}" stroke="${color}" stroke-width="1.3"/><line x1="176" y1="46" x2="252" y2="46" stroke="${line}"/><line x1="176" y1="62" x2="252" y2="62" stroke="${line}"/><line x1="176" y1="78" x2="252" y2="78" stroke="${line}"/><line x1="204" y1="38" x2="204" y2="92" stroke="${line}"/><line x1="228" y1="38" x2="228" y2="92" stroke="${line}"/><rect x="176" y="28" width="76" height="18" rx="6" fill="${accentSoft}"/>`
          : `<rect x="72" y="28" width="176" height="78" rx="8" fill="${card}" stroke="${line}"/><rect x="86" y="40" width="54" height="7" rx="3" fill="${c2}"/><rect x="86" y="55" width="140" height="4.5" rx="2" fill="${muteSoft}"/><rect x="86" y="65" width="126" height="4.5" rx="2" fill="${muteSoft}"/><rect x="84" y="72" width="88" height="9" rx="3" fill="${accentMid}" opacity=".6"/><rect x="86" y="88" width="72" height="9" rx="4" fill="${color}" opacity=".85"/>`;
        break;
      case "excel":
        label = "TABLE / XLSX";
        art = `<rect x="60" y="28" width="200" height="76" rx="8" fill="${card}" stroke="${line}"/><rect x="60" y="28" width="200" height="20" rx="8" fill="${accentSoft}"/><rect x="60" y="40" width="200" height="8" fill="${accentSoft}"/>
          <line x1="60" y1="66" x2="260" y2="66" stroke="${lineSoft}"/><line x1="60" y1="83" x2="260" y2="83" stroke="${lineSoft}"/>
          <line x1="114" y1="28" x2="114" y2="104" stroke="${line}"/><line x1="178" y1="28" x2="178" y2="104" stroke="${line}"/><line x1="226" y1="28" x2="226" y2="104" stroke="${line}"/>
          <rect x="68" y="35" width="32" height="5" rx="2.5" fill="${color}"/><rect x="122" y="35" width="40" height="5" rx="2.5" fill="${color}" opacity=".7"/>
          <rect x="68" y="53" width="34" height="5" rx="2" fill="${muteSoft}"/><rect x="124" y="53" width="40" height="5" rx="2" fill="${muteSoft}"/><rect x="188" y="52" width="26" height="6" rx="2" fill="${color}" opacity=".55"/>
          <rect x="68" y="72" width="38" height="5" rx="2" fill="${muteSoft}"/><rect x="124" y="72" width="30" height="5" rx="2" fill="${muteSoft}"/><rect x="186" y="71" width="30" height="6" rx="2" fill="${c2}" opacity=".6"/>
          <rect x="112" y="64" width="68" height="17" fill="none" stroke="${color}" stroke-width="2"/>`;
        break;
      case "ppt":
        label = "SLIDES";
        art = `<rect x="82" y="40" width="150" height="64" rx="8" fill="${card}" stroke="${line}" transform="rotate(-5 157 72)"/><rect x="88" y="30" width="154" height="74" rx="9" fill="${card}" stroke="${color}" stroke-width="1.3"/><rect x="102" y="43" width="66" height="7" rx="3.5" fill="${color}"/><rect x="102" y="56" width="88" height="5" rx="2.5" fill="${muteSoft}"/><rect x="102" y="67" width="58" height="5" rx="2.5" fill="${muteSoft}"/><rect x="196" y="40" width="32" height="32" rx="6" fill="${accentSoft}"/><circle cx="212" cy="56" r="8" fill="${color}" opacity=".75"/><rect x="102" y="83" width="120" height="9" rx="3" fill="${accentSoft}"/>`;
        break;
      case "video":
        label = "VIDEO";
        art = v === 0
          ? `<rect x="54" y="30" width="212" height="60" rx="9" fill="${card}" stroke="${line}"/><rect x="64" y="39" width="50" height="34" rx="5" fill="${accentSoft}"/><polygon points="82,48 98,56 82,64" fill="${color}"/><rect x="124" y="41" width="68" height="9" rx="4.5" fill="${color}" opacity=".75"/><rect x="124" y="56" width="46" height="5" rx="2.5" fill="${muteSoft}"/><rect x="200" y="41" width="56" height="9" rx="4.5" fill="${c2}" opacity=".7"/><rect x="200" y="56" width="38" height="5" rx="2.5" fill="${muteSoft}"/>
             <rect x="54" y="93" width="212" height="8" rx="4" fill="${card}" stroke="${line}"/><rect x="58" y="95" width="118" height="4" rx="2" fill="${color}" opacity=".65"/>`
          : (() => {
            const shift = hash % 22;
            return `<rect x="50" y="26" width="220" height="68" rx="8" fill="${card}" stroke="${line}"/>
             ${[0, 1, 2].map((i) => `<rect x="${62 + i * 46}" y="34" width="40" height="26" rx="4" fill="${i === 1 ? color : accentMid}" opacity="${i === 1 ? 0.9 : 0.6}"/>`).join("")}
             <rect x="204" y="34" width="56" height="26" rx="4" fill="${c2Soft}" stroke="${c2}" stroke-opacity=".4"/>
             <rect x="62" y="68" width="192" height="10" rx="3" fill="#efece4"/>
             <rect x="62" y="68" width="${64 + shift}" height="10" rx="3" fill="${color}" opacity=".8"/><rect x="${130 + shift}" y="68" width="${50 - shift / 2}" height="10" fill="${c2}" opacity=".55"/>
             <line x1="${98 + shift}" y1="30" x2="${98 + shift}" y2="90" stroke="${c2}" stroke-width="2"/><circle cx="${98 + shift}" cy="30" r="3" fill="${c2}"/>`;
          })();
        break;
      case "audio":
        label = "AUDIO / TTS";
        art = `<rect x="56" y="32" width="208" height="56" rx="10" fill="${card}" stroke="${line}"/>` +
          Array.from({ length: 34 }, (_, i) => {
            const h = 6 + Math.abs(Math.sin(i * 0.52 + (hash % 17))) * 34;
            const x = 66 + i * 5.8;
            return `<rect x="${x.toFixed(1)}" y="${(60 - h / 2).toFixed(1)}" width="2.8" height="${h.toFixed(1)}" rx="1.4" fill="${i > 13 && i < 21 ? c2 : color}" opacity="${(0.4 + (i % 5) * 0.13).toFixed(2)}"/>`;
          }).join("");
        break;
      case "image":
      case "design":
        label = "DESIGN";
        art = v === 0
          ? `<circle cx="122" cy="58" r="30" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><circle cx="150" cy="58" r="30" fill="none" stroke="${c2}" stroke-width="1.4" stroke-dasharray="4 3"/><rect x="198" y="30" width="66" height="66" rx="9" fill="${card}" stroke="${line}"/>${[0, 1, 2, 3].map((i) => `<circle cx="${213 + (i % 2) * 34}" cy="${46 + Math.floor(i / 2) * 32}" r="10" fill="${i === 0 ? color : i === 1 ? c2 : i === 2 ? "#d8b26a" : "#7ea984"}" opacity="${i === 0 ? 1 : 0.8}"/>`).join("")}`
          : `<rect x="64" y="30" width="114" height="74" rx="9" fill="${card}" stroke="${line}"/><rect x="75" y="40" width="92" height="38" rx="6" fill="${accentSoft}"/><circle cx="144" cy="52" r="7" fill="${c2}" opacity=".8"/><path d="M80 74 L100 58 L114 67 L128 55 L158 74 Z" fill="${color}" opacity=".8"/><rect x="75" y="87" width="60" height="5" rx="2.5" fill="${muteSoft}"/><rect x="190" y="32" width="68" height="70" rx="9" fill="${card}" stroke="${line}"/><rect x="200" y="42" width="48" height="24" rx="5" fill="${color}" opacity=".22"/><rect x="200" y="73" width="38" height="5" rx="2.5" fill="${color}"/><rect x="200" y="85" width="48" height="5" rx="2.5" fill="${muteSoft}"/>`;
        break;
      case "data":
        label = "DATA & SQL";
        art = `<rect x="58" y="32" width="136" height="68" rx="8" fill="${card}" stroke="${line}"/><line x1="70" y1="88" x2="184" y2="88" stroke="${line}"/><rect x="78" y="68" width="13" height="20" rx="2" fill="${accentMid}"/><rect x="100" y="58" width="13" height="30" rx="2" fill="${color}" opacity=".5"/><rect x="122" y="63" width="13" height="25" rx="2" fill="${accentMid}"/><rect x="144" y="48" width="13" height="40" rx="2" fill="${color}" opacity=".8"/><rect x="166" y="44" width="13" height="44" rx="2" fill="${color}"/>
          <ellipse cx="232" cy="40" rx="27" ry="8" fill="${card}" stroke="${color}" stroke-width="1.4"/><path d="M205 40 V88 A27 8 0 0 0 259 88 V40" fill="${card}" stroke="${color}" stroke-width="1.4"/><path d="M205 64 A27 8 0 0 0 259 64" fill="none" stroke="${color}" stroke-width="1.2"/>`;
        break;
      case "search":
        label = "RESEARCH";
        art = `<circle cx="118" cy="54" r="24" fill="${card}" stroke="${color}" stroke-width="2"/><path d="M136 71 L155 90" stroke="${color}" stroke-width="5.5" stroke-linecap="round"/><circle cx="118" cy="54" r="17" fill="${accentSoft}"/><rect x="108" y="48" width="20" height="3.5" rx="1.7" fill="${color}"/><rect x="111" y="56" width="14" height="3.5" rx="1.7" fill="${color}" opacity=".7"/>
          <rect x="164" y="32" width="102" height="17" rx="5" fill="${card}" stroke="${line}"/><rect x="174" y="38.5" width="58" height="4" rx="2" fill="${muteSoft}"/><rect x="164" y="54" width="102" height="17" rx="5" fill="${accentSoft}"/><rect x="174" y="60.5" width="76" height="4" rx="2" fill="${color}"/><rect x="164" y="76" width="102" height="17" rx="5" fill="${card}" stroke="${line}"/><rect x="174" y="82.5" width="52" height="4" rx="2" fill="${muteSoft}"/>`;
        break;
      case "security":
        label = "SECURITY";
        art = `<path d="M112 28 L148 39 V62 C148 80 130 90 112 96 C94 90 76 80 76 62 V39 Z" fill="${card}" stroke="${color}" stroke-width="1.5"/><path d="M112 34 L141 43 V62 C141 75 127 83 112 88 C97 83 83 75 83 62 V43 Z" fill="${accentSoft}"/><path d="M99 61 L108 70 L126 51" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
          <rect x="166" y="34" width="102" height="58" rx="8" fill="${card}" stroke="${line}"/><rect x="177" y="45" width="40" height="6" rx="3" fill="${muteSoft}"/><rect x="223" y="45" width="28" height="6" rx="3" fill="${c2}" opacity=".75"/><rect x="177" y="60" width="50" height="6" rx="3" fill="${muteSoft}"/><rect x="233" y="60" width="18" height="6" rx="3" fill="${color}"/><rect x="177" y="75" width="34" height="6" rx="3" fill="${color}" opacity=".7"/>`;
        break;
      case "deploy":
        label = "DEPLOY";
        art = [[0, 0.5, 44], [1, 0.75, 62], [2, 1, 80]].map(([i, op, y]) => `<path d="M96 ${y} L150 ${y - 16} L204 ${y} L150 ${y + 16} Z" fill="${color}" opacity="${op}"/>`).join("") +
          `<path d="M234 52 V82 M227 75 L234 82 L241 75" fill="none" stroke="${c2}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="234" cy="40" r="5.5" fill="${c2}" opacity=".75"/>`;
        break;
      case "write":
      case "translate":
        label = theme === "translate" ? "TRANSLATE" : "WRITING";
        art = `<rect x="62" y="28" width="124" height="76" rx="8" fill="${card}" stroke="${line}"/><rect x="75" y="40" width="54" height="7" rx="3" fill="${color}"/>${[0, 1, 2, 3].map((i) => `<rect x="75" y="${54 + i * 10}" width="${94 - (i % 2) * 20}" height="4" rx="2" fill="${muteSoft}"/>`).join("")}<rect x="73" y="73" width="52" height="9" rx="2" fill="${accentMid}" opacity=".55"/>
          <circle cx="226" cy="64" r="28" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><path d="M210 59 H242 M226 49 V59 M216 59 C218 71 233 73 237 61" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"/>`;
        break;
      case "code":
        label = "CODE";
        art = v === 0
          ? `<rect x="72" y="28" width="176" height="74" rx="8" fill="${card}" stroke="${line}"/><rect x="72" y="28" width="176" height="16" rx="8" fill="#efece4"/><circle cx="84" cy="36" r="2.4" fill="${c2}" opacity=".7"/><circle cx="92" cy="36" r="2.4" fill="#d8b26a"/><circle cx="100" cy="36" r="2.4" fill="#7ea984"/>
             ${[[0, 26, 58, 1], [1, 34, 44, 0], [1, 20, 64, 2], [1, 48, 28, 0], [0, 18, 46, 1]].map(([ind, w1, w2, tone], i) => `<rect x="${86 + ind * 12}" y="${50 + i * 10}" width="${w1}" height="4.5" rx="2.2" fill="${tone === 1 ? color : tone === 2 ? c2 : muteSoft}"/><rect x="${86 + ind * 12 + w1 + 5}" y="${50 + i * 10}" width="${w2}" height="4.5" rx="2.2" fill="${muteSoft}" opacity=".75"/>`).join("")}<rect x="216" y="84" width="6" height="10" fill="${color}" opacity=".8"/>`
          : `<rect x="58" y="32" width="114" height="66" rx="8" fill="${card}" stroke="${line}"/><text x="70" y="58" font-family="Consolas,monospace" font-size="19" font-weight="700" fill="${color}">&lt;/&gt;</text><rect x="70" y="70" width="78" height="5" rx="2.5" fill="${muteSoft}"/><rect x="70" y="82" width="54" height="5" rx="2.5" fill="${accentMid}"/>
             <path d="M180 66 H202" stroke="${color}" stroke-width="1.8" stroke-dasharray="3 3"/><circle cx="236" cy="66" r="27" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><path d="M224 59 L215 66 L224 73 M248 59 L257 66 L248 73 M240 53 L232 79" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"/>`;
        break;
      default:
        label = "WORKFLOW";
        art = v === 0
          ? `<rect x="46" y="42" width="54" height="34" rx="8" fill="${card}" stroke="${line}"/><rect x="58" y="56" width="30" height="6" rx="3" fill="${color}"/><path d="M104 59 H132" stroke="${color}" stroke-width="1.8"/><polygon points="128,54 137,59 128,64" fill="${color}"/><rect x="142" y="36" width="52" height="46" rx="9" fill="${accentSoft}" stroke="${color}" stroke-width="1.3"/><circle cx="168" cy="53" r="7" fill="${color}" opacity=".7"/><rect x="155" y="68" width="26" height="4" rx="2" fill="${color}"/><path d="M198 59 H226" stroke="${color}" stroke-width="1.8"/><polygon points="222,54 231,59 222,64" fill="${color}"/><circle cx="258" cy="59" r="21" fill="${card}" stroke="${c2}" stroke-width="1.6"/><path d="M250 59 L256 65 L266 54" fill="none" stroke="${c2}" stroke-width="2.4" stroke-linecap="round"/>`
          : `<circle cx="86" cy="60" r="16" fill="${card}" stroke="${color}" stroke-width="1.6"/><circle cx="160" cy="36" r="13" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><circle cx="162" cy="86" r="13" fill="${accentSoft}" stroke="${color}" stroke-width="1.4"/><circle cx="238" cy="60" r="20" fill="${card}" stroke="${c2}" stroke-width="1.6"/><path d="M102 60 L145 38 M102 60 L147 82 M172 40 L217 56 M175 82 L218 64" stroke="${color}" stroke-width="1.4" opacity=".55"/>`;
    }

    const rawTag = String((skill.tags && skill.tags[0]) || "").toUpperCase().replace(/[^A-Z0-9一-龥+#/ .&-]/g, "").trim().slice(0, 14);
    const footTag = (rawTag ? rawTag + " · " : "") + label;
    const tagShort = footTag.length > 24 ? footTag.slice(0, 23) : footTag;
    return `<svg class="cover-art" viewBox="0 0 320 116" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${defs}${bgLayer}${art}${tagLabel(tagShort)}</svg>`;
  }

  function renderInlineMetrics() {
    const s = state.stats || {};
    const bp = s.postPlatforms || {};
    const busy = $("sideStatusDot").classList.contains("busy");
    $("inlineMetrics").innerHTML = [
      `<span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 个已核验 Skill</span>`,
      `<span class="fm-item"><span class="fm-num">${s.posts || 0}</span> 篇原始帖</span>`,
      `<span class="fm-item">X <span class="fm-num">${bp.x || 0}</span></span>`,
      `<span class="fm-item">Reddit <span class="fm-num">${bp.reddit || 0}</span></span>`,
      busy ? `<span class="fm-badge">正在抓取中</span>` : `<span class="fm-badge">每日自动同步</span>`,
    ].join("");
    $("sideLastSync").textContent = s.lastUpdated ? "更新于 " + fmtDate(s.lastUpdated) : (s.posts ? "已抓取帖子" : "尚未同步");
  }

  function renderSidebar() {
    const total = state.stats.skills || 0;
    $("categoryList").innerHTML = [
      `<button class="side-item ${state.category === "" ? "active" : ""}" data-cat=""><span class="si-icon">${icon("layers", 16)}</span><span class="si-label">全部技能</span><span class="si-count">${total}</span></button>`,
      ...state.categories.map((c) => `
        <button class="side-item ${state.category === c.key ? "active" : ""} ${c.count ? "" : "zero"}" data-cat="${esc(c.key)}">
          <span class="si-icon">${icon(c.icon, 16)}</span><span class="si-label">${esc(c.label)}</span><span class="si-count">${c.count}</span>
        </button>`),
    ].join("");
    $("categoryList").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        state.category = state.category === b.dataset.cat ? "" : b.dataset.cat;
        switchView("skills");
        renderSidebar();
        if (state.searchMode) renderSearchResults(); else loadSkills();
      };
    });

    const plats = [{ key: "", label: "全部来源" }, ...Object.entries(PLATFORM_META).map(([k, v]) => ({ key: k, label: v.short }))];
    $("platformList").innerHTML = plats.map((p) => {
      const cnt = p.key === "" ? total : ((state.stats.byPlatform || {})[p.key]?.skills || 0);
      const iconWrap = p.key === "" ? `<span class="si-icon">${icon("compass", 16)}</span>` : `<span class="platform-mark ${p.key}">${PLATFORM_META[p.key].mark}</span>`;
      return `<button class="side-item ${state.platform === p.key ? "active" : ""}" data-plat="${p.key}" title="${esc(p.label)}：${cnt} 个技能">${iconWrap}<span class="si-label">${esc(p.label)}</span><span class="si-count">${cnt}</span></button>`;
    }).join("");
    $("platformList").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        state.platform = b.dataset.plat;
        switchView("skills");
        renderSidebar();
        if (state.searchMode) renderSearchResults(); else loadSkills();
      };
    });

    $("runtimeList").innerHTML = RUNTIME_META.map((r) => `<button class="side-item ${state.runtime === r.key ? "active" : ""}" data-rt="${r.key}"><span class="si-label">${esc(r.label)}</span></button>`).join("");
    $("runtimeList").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        state.runtime = b.dataset.rt;
        switchView("skills");
        renderSidebar();
        if (state.searchMode) renderSearchResults(); else loadSkills();
      };
    });
  }

  function syncSortTabs() {
    const semanticBtn = $("sortSemanticBtn");
    if (semanticBtn) semanticBtn.classList.toggle("hidden", !state.searchMode);
    const hotBtn = $("sortHotBtn");
    if (hotBtn) hotBtn.textContent = state.searchMode ? "综合推荐" : "推荐";
    document.querySelectorAll("#sortTabs .sort-btn").forEach((x) => {
      x.classList.toggle("active", x.dataset.sort === state.sort);
    });
  }

  function resetSearchFilters() {
    state.category = "";
    state.platform = "";
    state.runtime = "";
    state.minStars = 0;
    state.minScore = 0;
    state.safeDeps = false;
    state.keyword = "";
    $("keywordFilterInput").value = "";
    state.sort = "hot";
    renderSidebar();
    renderActiveFilterBar();
    syncSortTabs();
  }

  function exitSearchIfNeeded() {
    if (state.searchMode) {
      state.searchMode = false;
      state.searchQuery = "";
      state.searchPool = [];
      state.searchMeta = null;
      $("searchBanner").classList.add("hidden");
      $("hotNeeds").classList.remove("hidden");
      $("topSearchInput").value = "";
      resetSearchFilters();
    }
  }

  function renderActiveFilterBar() {
    const chips = [];
    if (state.category) {
      const c = catByKey(state.category);
      chips.push(`<button class="chip-filter active" data-clear="category"><span class="cat-dot" style="background:${c.color}"></span>${esc(c.label)} <span class="cf-close">${icon("close", 12)}</span></button>`);
    }
    if (state.platform) chips.push(`<button class="chip-filter active" data-clear="platform">来源：${esc(PLATFORM_META[state.platform]?.short || state.platform)} <span class="cf-close">${icon("close", 12)}</span></button>`);
    if (state.runtime) {
      const r = RUNTIME_META.find((x) => x.key === state.runtime);
      chips.push(`<button class="chip-filter active" data-clear="runtime">${esc(r ? r.label : state.runtime)} <span class="cf-close">${icon("close", 12)}</span></button>`);
    }
    $("activeFiltersBar").innerHTML = chips.join("");
    $("activeFiltersBar").querySelectorAll("button[data-clear]").forEach((b) => {
      b.onclick = () => {
        state[b.dataset.clear] = "";
        renderSidebar();
        if (state.searchMode) renderSearchResults(); else loadSkills();
      };
    });
  }

  function renderHotNeeds() {
    $("hotNeeds").innerHTML = `<span class="hot-label">热门需求</span>` + HOT_NEEDS.map((h) => `<button class="hot-need" data-need="${esc(h)}">${esc(h)}</button>`).join("");
    $("hotNeeds").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        $("topSearchInput").value = b.dataset.need;
        runNaturalSearch(b.dataset.need);
      };
    });
  }

  function scorePillHtml(skill, isSearch) {
    if (isSearch && skill.scores) {
      const sc = skill.scores;
      const tier = sc.total >= 78 ? "high" : sc.total >= 64 ? "mid" : "";
      const tip = "综合分 " + sc.total + " = 语义 " + sc.relevance + "×65% + 信誉 " + sc.trust + "×14% + 社区推荐 " + sc.social + "×10% + 活跃 " + sc.maintain + "×6% + 质量 " + sc.quality + "×5%";
      return `<span class="score-pill ${tier}" title="${esc(tip)}">综合 <b>${sc.total}</b></span>`;
    }
    if (!isSearch && typeof skill.baseScore === "number") {
      const tier = skill.baseScore >= 72 ? "high" : skill.baseScore >= 52 ? "mid" : "";
      const q = skill.qualityScores || {};
      const tip = `信誉 ${q.trust}×25% + 社区推荐 ${q.social}×35% + 活跃 ${q.maintain}×20% + 质量 ${q.quality}×20%`;
      return `<span class="score-pill ${tier}" title="${esc(tip)}">评分 <b>${skill.baseScore}</b></span>`;
    }
    return "";
  }

  function skillCardHtml(skill, idx, isSearch) {
    const cat = catByKey(skill.category);
    const plats = (skill.platforms || []).slice(0, 3).map((p) => `<span title="${esc(PLATFORM_META[p]?.label || p)}">${esc(PLATFORM_META[p]?.mark || p.slice(0, 2).toUpperCase())}</span>`).join("");
    const tags = (skill.tags || []).slice(0, 3).map((t) => esc(String(t).toUpperCase())).join(" · ");
    const deps = (skill.deps || []).slice(0, 3).map((d) => {
      const isRisk = /API|联网|脚本|文件|浏览器|Shell/i.test(d);
      return `<span class="dep-chip ${isRisk ? "risk" : ""}">${esc(d)}</span>`;
    }).join("");
    const reason = isSearch && skill.reason ? `<div class="card-reason">${esc(skill.reason)}</div>` : "";
    const upActive = state.upvoted.has(skill.id) ? "active" : "";
    const svActive = state.saved.has(skill.id) ? "active" : "";

    return `<article class="skill-card" data-id="${esc(skill.id)}">
      <div class="card-cover" data-open="${esc(skill.id)}">
        ${renderCoverArt(skill)}
        <div class="cover-num"><i style="background:${cat.color}"></i>#${String(idx + 1).padStart(2, "0")}</div>
        <div class="cover-src">${plats}</div>
        <div class="cover-quick"><button class="cq-btn" data-copy="${esc(skill.installCmd)}" title="复制安装命令">${icon("copy", 13)} 复制命令</button></div>
      </div>
      <div class="card-body">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
          <div class="card-tags" style="margin-bottom:0">${tags || esc(cat.en.toUpperCase())}</div>
          ${scorePillHtml(skill, isSearch)}
        </div>
        <h3 class="card-title" data-open="${esc(skill.id)}" title="${esc(skill.name)}">${esc(skill.name)}</h3>
        <p class="card-summary">${esc(skill.summary)}</p>
        ${reason}
        <div class="card-deps">${deps}</div>
      </div>
      <div class="card-foot">
        <div class="foot-left">
          <span title="${esc(cat.label)}"><span class="cat-dot" style="background:${cat.color}"></span>${esc(cat.label)}</span>
          <span class="foot-meta" title="GitHub Stars">${icon("star", 12)} ${fmtNum(skill.stars)}</span>
        </div>
        <div class="foot-actions">
          <button class="mini-act ${upActive}" data-up="${esc(skill.id)}" title="有用">${icon("thumbs-up", 14)}</button>
          <button class="mini-act ${svActive}" data-save="${esc(skill.id)}" title="收藏">${icon("bookmark", 14)}</button>
          <button class="detail-pill" data-open="${esc(skill.id)}">详情 ${icon("arrow-right", 12)}</button>
        </div>
      </div>
    </article>`;
  }

  function bindCardEvents(container) {
    container.querySelectorAll("[data-open]").forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        openSkillDetail(el.dataset.open);
      };
    });
    container.querySelectorAll("[data-copy]").forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        copyText(el.dataset.copy);
      };
    });
    container.querySelectorAll("[data-up]").forEach((el) => {
      el.onclick = async (e) => {
        e.stopPropagation();
        const id = el.dataset.up;
        try {
          const r = await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "up" }) });
          if (r.active) state.upvoted.add(id); else state.upvoted.delete(id);
          document.querySelectorAll('[data-up="' + CSS.escape(id) + '"]').forEach((b) => b.classList.toggle("active", r.active));
          saveSets();
          showToast(r.active ? "已标记为「有用」" : "已取消「有用」");
        } catch (err) { showToast(err.message); }
      };
    });
    container.querySelectorAll("[data-save]").forEach((el) => {
      el.onclick = async (e) => {
        e.stopPropagation();
        const id = el.dataset.save;
        try {
          const r = await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "save" }) });
          if (r.active) state.saved.add(id); else state.saved.delete(id);
          document.querySelectorAll('[data-save="' + CSS.escape(id) + '"]').forEach((b) => b.classList.toggle("active", r.active));
          saveSets();
          showToast(r.active ? "已收藏这个技能" : "已取消收藏");
        } catch (err) { showToast(err.message); }
      };
    });
  }
  function renderSkillGrid(items, isSearch) {
    const grid = $("cardGrid");
    if (!items.length) {
      grid.innerHTML = "";
      $("emptyState").classList.remove("hidden");
      return;
    }
    $("emptyState").classList.add("hidden");
    grid.innerHTML = items.map((s, i) => skillCardHtml(s, i, isSearch)).join("");
    bindCardEvents(grid);
    const extra = $("searchExtraRow");
    if (!extra) return;
    if (isSearch && items.length > 0 && items.length < 5) {
      const shownIds = new Set(items.map((s) => s.id));
      const cats = [...new Set(items.map((s) => s.category))];
      extra.classList.remove("hidden");
      extra.innerHTML = `<div class="ser-head"><span class="ser-title">相近分类技能</span></div>` +
        cats.map((ck) => {
          const c = catByKey(ck);
          return `<div class="ser-group"><div class="ser-cat"><span class="cat-dot" style="background:${c.color}"></span>${esc(c.label)}</div><div class="ser-chips" data-ser-cat="${esc(ck)}"></div></div>`;
        }).join("");
      extra.querySelectorAll("[data-ser-cat]").forEach((box) => {
        api(`/api/skills?category=${encodeURIComponent(box.dataset.serCat)}&sort=mentions&limit=6`).then((res) => {
          const list = (res.items || []).filter((s) => !shownIds.has(s.id)).slice(0, 5);
          box.innerHTML = list.map((s) => `<button class="ser-pill" data-open="${esc(s.id)}" title="${esc(s.summary)}"><b>${esc(s.name)}</b><span>${esc(s.summary.slice(0, 38))}…</span></button>`).join("");
          box.querySelectorAll("[data-open]").forEach((b) => { b.onclick = () => openSkillDetail(b.dataset.open); });
        });
      });
    } else {
      extra.classList.add("hidden");
      extra.innerHTML = "";
    }
  }

  function filterAndSortPool(pool, f) {
    let r = [...pool];
    if (f.category) r = r.filter((s) => s.category === f.category);
    if (f.platform) r = r.filter((s) => (s.platforms || []).includes(f.platform));
    if (f.runtime) r = r.filter((s) => s.runtime === f.runtime);
    if (f.minStars) r = r.filter((s) => (s.stars || 0) >= f.minStars);
    if (f.minScore) r = r.filter((s) => ((s.scores && s.scores.total) || 0) >= f.minScore);
    if (f.safeDeps) r = r.filter((s) => !(s.deps || []).some((d) => /API Key|联网/.test(d)));
    const kw = (f.keyword || "").trim().toLowerCase();
    if (kw) {
      const toks = kw.split(/\s+/).filter(Boolean);
      r = r.filter((s) => {
        const hay = (s.name + " " + s.summary + " " + (s.tags || []).join(" ") + " " + (s.needs || []).join(" ")).toLowerCase();
        return toks.every((t) => hay.includes(t));
      });
    }
    if (f.sort === "semantic") r.sort((a, b) => (b.scores?.relevance || 0) - (a.scores?.relevance || 0) || (b.scores?.total || 0) - (a.scores?.total || 0));
    else if (f.sort === "stars") r.sort((a, b) => (b.stars || 0) - (a.stars || 0) || (b.scores?.total || 0) - (a.scores?.total || 0));
    else if (f.sort === "mentions") r.sort((a, b) => (b.mentionsCount || 0) - (a.mentionsCount || 0) || (b.scores?.social || 0) - (a.scores?.social || 0));
    else if (f.sort === "recent") r.sort((a, b) => String(b.pushedAt || "").localeCompare(String(a.pushedAt || "")));
    else r.sort((a, b) => (b.scores?.total || 0) - (a.scores?.total || 0) || (b.scores?.relevance || 0) - (a.scores?.relevance || 0));
    if (!f.sort || f.sort === "hot" || f.sort === "composite") {
      const picked = [];
      const deferred = [];
      const counts = new Map();
      for (const s of r) {
        if (counts.get(s.repo) >= 2) { deferred.push(s); continue; }
        counts.set(s.repo, (counts.get(s.repo) || 0) + 1);
        picked.push(s);
      }
      r = [...picked, ...deferred];
    }
    return r;
  }

  function searchFilters() {
    return {
      category: state.category, platform: state.platform, runtime: state.runtime,
      minStars: state.minStars, minScore: state.minScore, safeDeps: state.safeDeps,
      keyword: state.keyword, sort: state.sort,
    };
  }

  function renderSearchFilterPanel() {
    const el = $("searchFilterPanel");
    if (!el || !state.searchMode || !state.searchPool.length) {
      if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
      return;
    }
    el.classList.remove("hidden");
    const pool = state.searchPool;
    const base = pool.filter((s) =>
      (!state.platform || (s.platforms || []).includes(state.platform)) &&
      (!state.runtime || s.runtime === state.runtime)
    );
    const catCounts = {};
    for (const s of base) catCounts[s.category] = (catCounts[s.category] || 0) + 1;
    const catPills = Object.entries(catCounts).sort((a, b) => b[1] - a[1]).map(([ck, n]) => {
      const c = catByKey(ck);
      return `<button class="sf-pill ${state.category === ck ? "active" : ""}" data-sf="category" data-val="${esc(ck)}"><span class="cat-dot" style="background:${c.color}"></span>${esc(c.label)} ${n}</button>`;
    }).join("");
    const platPills = Object.keys(PLATFORM_META).filter((pk) => pool.some((s) => (s.platforms || []).includes(pk))).map((pk) =>
      `<button class="sf-pill ${state.platform === pk ? "active" : ""}" data-sf="platform" data-val="${pk}">${PLATFORM_META[pk].short}</button>`
    ).join("");
    const starOpts = [[0, "不限"], [100, "≥100"], [1000, "≥1k"], [10000, "≥1w"]].map(([v, l]) =>
      `<button class="sf-pill ${state.minStars === v ? "active" : ""}" data-sf="minStars" data-val="${v}">${l}</button>`
    ).join("");
    const scoreOpts = [[0, "不限"], [55, "≥55"], [65, "≥65"], [75, "≥75"]].map(([v, l]) =>
      `<button class="sf-pill ${state.minScore === v ? "active" : ""}" data-sf="minScore" data-val="${v}">${l}</button>`
    ).join("");
    el.innerHTML = `
      ${catPills ? `<div class="sf-group"><span>分类</span><button class="sf-pill ${!state.category ? "active" : ""}" data-sf="category" data-val="">全部</button>${catPills}</div>` : ""}
      ${platPills ? `<div class="sf-group"><span>来源</span><button class="sf-pill ${!state.platform ? "active" : ""}" data-sf="platform" data-val="">全部</button>${platPills}</div>` : ""}
      <div class="sf-group"><span>Stars</span>${starOpts}</div>
      <div class="sf-group"><span>评分</span>${scoreOpts}</div>
      <div class="sf-group"><button class="sf-pill ${state.safeDeps ? "active" : ""}" data-sf="safeDeps" data-val="1">免 API / 联网</button></div>
      <button class="sf-reset" id="sfResetBtn">重置</button>`;

    el.querySelectorAll("[data-sf]").forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.sf;
        if (key === "safeDeps") state.safeDeps = !state.safeDeps;
        else if (key === "category") state.category = state.category === b.dataset.val ? "" : b.dataset.val;
        else if (key === "platform") state.platform = state.platform === b.dataset.val ? "" : b.dataset.val;
        else state[key] = Number(b.dataset.val) || 0;
        renderSidebar();
        renderSearchResults();
      };
    });
    $("sfResetBtn").onclick = () => { resetSearchFilters(); renderSearchResults(); };
  }

  function renderSearchResults() {
    const filtered = filterAndSortPool(state.searchPool, searchFilters());
    state.searchItems = filtered;
    renderActiveFilterBar();
    renderSearchFilterPanel();
    syncSortTabs();
    updateInlineTitle();
    renderSkillGrid(filtered, true);
  }

  async function loadSkills() {
    if (state.searchMode) {
      renderSearchResults();
      return;
    }
    $("cardGrid").innerHTML = Array.from({ length: 8 }, () => `<div class="skeleton-card"></div>`).join("");
    $("emptyState").classList.add("hidden");
    renderActiveFilterBar();
    updateInlineTitle();
    syncSortTabs();
    const params = new URLSearchParams({ sort: state.sort === "semantic" ? "hot" : state.sort, limit: "90" });
    if (state.category) params.set("category", state.category);
    if (state.platform) params.set("platform", state.platform);
    if (state.runtime) params.set("runtime", state.runtime);
    if (state.keyword) params.set("q", state.keyword);
    try {
      const data = await api("/api/skills?" + params.toString());
      renderSkillGrid(data.items, false);
      const titleParts = [];
      if (state.category) titleParts.push(catByKey(state.category).label);
      if (state.platform) titleParts.push(PLATFORM_META[state.platform]?.short || state.platform + " 推荐");
      $("feedInlineTitle").textContent = titleParts.length ? titleParts.join(" · ") : "全部技能";
      $("feedEyebrowText").textContent = `SKILL FEED — 显示 ${data.total} 个`;
    } catch (e) {
      $("cardGrid").innerHTML = `<div style="padding:20px;color:#b3402a">加载失败：${esc(e.message)}</div>`;
    }
  }

  function updateInlineTitle() {
    if (state.searchMode) {
      $("feedInlineTitle").textContent = `需求检索结果 (${state.searchItems.length})`;
      $("feedEyebrowText").textContent = "SEARCH";
    } else {
      $("feedEyebrowText").textContent = "SKILL FEED";
    }
  }

  async function runNaturalSearch(query) {
    const q = String(query || "").trim();
    if (!q) return;
    switchView("skills");
    state.searchMode = true;
    state.searchQuery = q;
    resetSearchFilters();
    $("hotNeeds").classList.add("hidden");
    $("searchBanner").classList.remove("hidden");
    $("searchFilterPanel").classList.add("hidden");
    $("sbQuery").textContent = "「" + q + "」";
    $("sbModeBadge").textContent = "检索中";
    $("sbMeta").innerHTML = `<span>正在解析意图、召回候选并进行多维评分…</span>`;
    $("cardGrid").innerHTML = Array.from({ length: 4 }, () => `<div class="skeleton-card"></div>`).join("");
    $("emptyState").classList.add("hidden");
    const btn = $("aiSearchBtn");
    btn.classList.add("loading");
    btn.textContent = "分析中";
    updateInlineTitle();
    syncSortTabs();

    try {
      const res = await api("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q }),
      });
      if (q !== state.searchQuery) return;
      state.searchPool = res.items || [];
      for (const s of state.searchPool) if (s.scores) state.scoreCache[s.id] = s.scores;
      state.searchMeta = res;
      const isAi = res.mode === "ai";
      $("sbModeBadge").textContent = isAi ? "AI 需求匹配" : "本地索引召回";
      const kwChips = (res.queryInfo?.keywords || []).slice(0, 6).map((k) => `<button class="meta-chip" data-kw="${esc(k)}">${esc(k)}</button>`).join("");
      $("sbMeta").innerHTML = `
        <span>从 ${res.searchedCount || 0} 个技能中筛出 ${res.poolSize || state.searchPool.length} 个候选</span>
        ${kwChips ? `<span>·</span><span>意图：</span>${kwChips}` : ""}
        ${!isAi ? `<span>·</span><span>模型暂不可用或已限流，已按本地多维分数排序</span>` : (res.fromCache ? `<span>·</span><span>已命中缓存</span>` : "")}
      `;
      $("sbMeta").querySelectorAll("[data-kw]").forEach((el) => {
        el.onclick = () => {
          $("topSearchInput").value = el.dataset.kw;
          runNaturalSearch(el.dataset.kw);
        };
      });
      renderSearchResults();
    } catch (e) {
      state.searchPool = [];
      state.searchItems = [];
      $("sbModeBadge").textContent = "未执行模型";
      $("sbMeta").innerHTML = `<span>${esc(e.message)}</span>`;
      renderActiveFilterBar();
      renderSkillGrid([], true);
    } finally {
      btn.classList.remove("loading");
      btn.textContent = "检索";
    }
  }
  async function openSkillDetail(id) {
    $("drawerBackdrop").classList.remove("hidden");
    $("skillDrawer").classList.remove("hidden");
    $("drawerHead").innerHTML = `<div style="font-size:15px;color:var(--muted)">正在加载详情…</div>`;
    $("drawerBody").innerHTML = "";
    document.body.style.overflow = "hidden";

    try {
      const data = await api("/api/skills/" + encodeURIComponent(id));
      if (data.skill.myVotes) {
        if (data.skill.myVotes.up) state.upvoted.add(id); else state.upvoted.delete(id);
        if (data.skill.myVotes.save) state.saved.add(id); else state.saved.delete(id);
        saveSets();
      }
      renderSkillDetail(data);
    } catch (e) {
      $("drawerHead").innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><span>加载失败</span><button class="icon-btn" id="dhClose">${icon("close", 16)}</button></div>`;
      $("drawerBody").innerHTML = `<div class="d-section">${esc(e.message)}</div>`;
      $("dhClose").onclick = closeDrawer;
    }
  }

  function renderScoreBreakdown(s) {
    const fromSearch = state.scoreCache[s.id];
    const q = s.qualityScores || {};
    const pick = (k) => q[k] ?? fromSearch?.[k] ?? 0;
    const bars = [];
    if (fromSearch) bars.push(["语义相关度", fromSearch.relevance]);
    bars.push(["社区信誉", pick("trust")], ["社交推荐", pick("social")], ["维护活跃", pick("maintain")], ["文档质量", pick("quality")]);
    const total = fromSearch ? fromSearch.total : (s.baseScore || 0);
    const label = fromSearch ? "综合评分（语义65% · 信誉14% · 社交10% · 活跃6% · 质量5%）" : "质量与热度分项（信誉25% · 社交35% · 活跃20% · 质量20%）";
    return `<div class="score-breakdown">
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted);margin-bottom:2px">
        <span>${label}</span><span class="score-pill high"><b>${total}</b></span>
      </div>
      ${bars.map(([name, v]) => `<div class="sb-row"><span>${name}</span><div class="sb-track"><i style="width:${Math.max(0, Math.min(100, v))}%"></i></div><b>${v}</b></div>`).join("")}
    </div>`;
  }

  function renderSkillDetail(data) {
    const s = data.skill;
    const cat = catByKey(s.category);
    $("drawerHead").innerHTML = `
      <div class="dh-top">
        <div style="min-width:0;flex:1">
          <div style="font-size:12px;color:${cat.color};font-weight:700;margin-bottom:4px">${esc(cat.label)} · ${esc(cat.en)}</div>
          <h2 class="dh-title">${esc(s.name)}</h2>
          <div class="dh-repo">
            <span>${icon("git-branch", 13)} ${esc(s.repo)}</span>
            ${s.path && s.path !== "SKILL.md" ? `<span>/ ${esc(s.path)}</span>` : ""}
            <span>${icon("star", 13)} ${fmtNum(s.stars)}</span>
          </div>
        </div>
        <button class="icon-btn" id="dhClose" title="关闭">${icon("close", 17)}</button>
      </div>
      <div class="dh-actions">
        <button class="pill-btn" id="dhCopyMain">${icon("copy", 14)} 复制安装命令</button>
        <a class="pill-btn ghost" href="${esc(safeUrl(s.githubUrl))}" target="_blank" rel="noopener noreferrer">${icon("external-link", 14)} 打开 GitHub</a>
        <button class="pill-btn ghost" id="dhUpBtn">${icon("thumbs-up", 14)} ${state.upvoted.has(s.id) ? "已标记有用" : "有用"}</button>
        <button class="pill-btn ghost" id="dhSearchSimilar">搜同类需求</button>
      </div>`;

    const mentionsHtml = data.mentions && data.mentions.length ? `
      <div class="mention-list">
        ${data.mentions.map((m) => {
          const pm = PLATFORM_META[m.platform] || { short: m.platform, mark: "S" };
          return `<div class="mention-item">
            <div class="mi-top">
              <span class="platform-mark ${esc(m.platform)}">${esc(pm.mark)}</span>
              <span>${esc(pm.short)}</span>
              ${m.author ? `<span>@${esc(m.author)}</span>` : ""}
              <span class="mi-score">${fmtNum(m.score)} 互动 · ${fmtDate(m.created_at)}</span>
            </div>
            <h4 class="mi-title"><a href="${esc(safeUrl(m.url))}" target="_blank" rel="noopener noreferrer">${esc(m.title || m.url)}</a></h4>
            ${m.note ? `<p class="mi-note">推荐理由：${esc(m.note)}</p>` : ""}
          </div>`;
        }).join("")}
      </div>` : "";

    const needsHtml = (s.needs || []).map((n) => `<button class="need-chip" data-need="${esc(n)}">${esc(n)} ${icon("chevron-right", 13)}</button>`).join("");
    const depsHtml = (s.deps || []).map((d) => `<span class="tag-chip">${esc(d)}</span>`).join("");
    const clientsHtml = (s.clients || []).map((c) => `<span class="tag-chip">${esc(c)}</span>`).join("");

    $("drawerBody").innerHTML = `
      <div class="d-section" style="padding-top:18px">
        <p class="d-summary">${esc(s.summary)}</p>
        ${s.reason ? `<div class="d-reason">匹配理由：${esc(s.reason)}</div>` : ""}
        <div class="tag-row">${(s.tags || []).map((t) => `<span class="tag-chip">${esc(t)}</span>`).join("")}</div>
        ${renderScoreBreakdown(s)}
      </div>

      <div class="d-section">
        <div class="d-label">安装与来源路径</div>
        <div class="install-box">
          <span class="install-cmd">$ ${esc(s.installCmd)}</span>
          <button class="copy-btn" id="dInstallCopy">${icon("copy", 13)} 复制</button>
        </div>
        <div class="kv-grid">
          <div class="kv-item"><span class="kv-k">客户端兼容</span><div class="tag-row">${clientsHtml}</div></div>
          <div class="kv-item"><span class="kv-k">运行依赖</span><div class="tag-row">${depsHtml}</div></div>
          <div class="kv-item" style="grid-column:1 / -1"><span class="kv-k">仓库路径</span><span class="path-break" style="font-family:var(--mono);font-size:12px">${esc(s.repo)} / ${s.path.split("/").map((seg) => `<span class="path-seg">${esc(seg)}</span>`).join('<span class="path-slash">/</span>')}</span></div>
          <div class="kv-item"><span class="kv-k">最近提交</span>${esc(fmtDate(s.pushedAt) || "未知")}</div>
        </div>
        ${s.security ? `<div class="sec-note">${icon("alert-triangle", 15)}<span>安全提示：${esc(s.security)}</span></div>` : ""}
      </div>

      <div class="d-section">
        <div class="d-label">适合解决的需求（点击可直接检索）</div>
        <div class="tag-row">${needsHtml}</div>
      </div>

      <div class="d-section">
        <div class="d-label">社交平台推荐证据 (${(data.mentions || []).length})</div>
        ${mentionsHtml}
      </div>

      <div class="d-section">
        <div class="d-label">SKILL.md 原文预览</div>
        <pre class="md-box">${esc((s.skillMd || "").slice(0, 5000))}</pre>
      </div>

      ${data.related && data.related.length ? `<div class="d-section">
        <div class="d-label">同类技能</div>
        <div class="rel-list">${data.related.map((r) => `
          <button class="rel-item" data-rel="${esc(r.id)}">
            <div class="rel-name">${esc(r.name)}</div>
            <div class="rel-sum">${esc(r.summary)}</div>
          </button>`).join("")}
        </div>
      </div>` : ""}
    `;

    $("dhCopyMain").onclick = () => copyText(s.installCmd);
    $("dInstallCopy").onclick = () => copyText(s.installCmd);
    $("dhClose").onclick = closeDrawer;
    $("dhUpBtn").onclick = async () => {
      try {
        const r = await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: s.id, kind: "up" }) });
        if (r.active) state.upvoted.add(s.id); else state.upvoted.delete(s.id);
        saveSets();
        $("dhUpBtn").innerHTML = icon("thumbs-up", 14) + (r.active ? " 已标记有用" : " 有用");
        document.querySelectorAll('[data-up="' + CSS.escape(s.id) + '"]').forEach((b) => b.classList.toggle("active", r.active));
        showToast(r.active ? "已标记为有用" : "已取消标记");
      } catch (e) { showToast(e.message); }
    };
    $("dhSearchSimilar").onclick = () => {
      closeDrawer();
      $("topSearchInput").value = s.summary;
      runNaturalSearch(s.summary);
    };
    $("drawerBody").querySelectorAll("[data-need]").forEach((b) => {
      b.onclick = () => {
        const q = b.dataset.need;
        closeDrawer();
        $("topSearchInput").value = q;
        runNaturalSearch(q);
      };
    });
    $("drawerBody").querySelectorAll("[data-rel]").forEach((b) => {
      b.onclick = () => openSkillDetail(b.dataset.rel);
    });
    $("skillDrawer").querySelector(".drawer-body").scrollTop = 0;
  }

  function closeDrawer() {
    $("drawerBackdrop").classList.add("hidden");
    $("skillDrawer").classList.add("hidden");
    document.body.style.overflow = "";
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast("已复制：" + (text.length > 34 ? text.slice(0, 34) + "…" : text));
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("已复制命令");
    }
  }

  function switchView(view) {
    state.view = view;
    document.querySelectorAll("#mainNav .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
    if (view === "posts") loadPosts(true);
    if (view === "sources") renderSourcesView();
  }

  async function loadPosts(reset = false) {
    if (reset) {
      state.postsOffset = 0;
      state.postsCache = [];
    }
    const bar = $("postPlatformBar");
    bar.innerHTML = [{ key: "", label: "全部平台" }, ...Object.entries(PLATFORM_META).map(([k, v]) => ({ key: k, label: v.label }))]
      .map((p) => `<button class="chip-filter ${state.postsPlatform === p.key ? "active" : ""}" data-p="${p.key}">${esc(p.label)}</button>`).join("") +
      `<button class="chip-filter linked-toggle ${state.postsLinkedOnly ? "active" : ""}" id="postLinkedToggle">只看已关联技能</button>`;
    bar.querySelectorAll("button").forEach((b) => {
      if (b.id === "postLinkedToggle") return;
      b.onclick = () => {
        state.postsPlatform = b.dataset.p;
        loadPosts(true);
      };
    });
    $("postLinkedToggle").onclick = () => {
      state.postsLinkedOnly = !state.postsLinkedOnly;
      loadPosts(true);
    };

    const params = new URLSearchParams({ limit: "24", offset: String(state.postsOffset) });
    if (state.postsPlatform) params.set("platform", state.postsPlatform);
    if (state.postsLinkedOnly) params.set("linked", "1");
    try {
      const data = await api("/api/posts?" + params.toString());
      state.postsCache = reset ? data.items : [...state.postsCache, ...data.items];
      state.postsOffset += data.items.length;
      $("postsTotalLabel").textContent = `共 ${data.total} 篇帖子 · 当前显示 ${state.postsCache.length}`;
      $("postsInlineMetrics").innerHTML = `<span class="fm-item"><span class="fm-num">${data.total}</span> 篇已采集</span>`;
      $("postsMoreBtn").style.display = state.postsCache.length >= data.total ? "none" : "";
      $("postList").innerHTML = state.postsCache.map((p) => {
        const pm = PLATFORM_META[p.platform] || { label: p.platform, short: p.platform, mark: "S" };
        const chips = (p.skills || []).slice(0, 5).map((s) => `<button class="pi-skill-chip" data-open="${esc(s.id)}" title="${esc(s.note)}">${icon("package", 12)} ${esc(s.name)}</button>`).join("");
        let cleanBody = (p.content || "").replace(/\n{3,}/g, "\n\n");
        const normTitle = (p.title || "").replace(/\s+/g, "");
        const normBody = cleanBody.replace(/\s+/g, "");
        if (normTitle && normBody.startsWith(normTitle)) {
          cleanBody = cleanBody.replace(/^\s*/, "");
          let count = 0;
          let i = 0;
          while (i < cleanBody.length && count < normTitle.length) {
            if (!/\s/.test(cleanBody[i])) count++;
            i++;
          }
          cleanBody = cleanBody.slice(i).replace(/^[\s:：—-]+/, "").trim();
        }
        else {
          const lines = cleanBody.split("\n");
          if (lines.length > 1 && lines[0].trim() && lines[1].includes(lines[0].trim().slice(0, 24))) cleanBody = lines.slice(1).join("\n").trim();
        }
        cleanBody = cleanBody.replace(/^https?:\/\/t\.co\/\S+\s*/i, "").trim();
        cleanBody = cleanBody.slice(0, 480);
        const links = [...new Set(((p.content || "") + " " + (p.url || "")).match(/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/g) || [])].slice(0, 4);
        return `<article class="post-item">
          <div class="pi-head">
            <span class="platform-mark ${esc(p.platform)}">${esc(pm.mark)}</span>
            <span>${esc(pm.short)}</span>
            ${p.author ? `<span class="pi-author">@${esc(p.author)}</span>` : ""}
            <span class="pi-time">${esc(fmtDate(p.createdAt))}</span>
          </div>
          <h3 class="pi-title"><a href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer">${esc(p.title || p.url)}</a></h3>
          <p class="pi-body">${esc(cleanBody)}</p>
          ${links.length ? `<div class="pi-gh-links">${links.map((l) => `<a href="https://${esc(l)}" target="_blank" rel="noopener noreferrer" class="gh-pill">${icon("git-branch", 11)} ${esc(l)}</a>`).join("")}</div>` : ""}
          ${chips ? `<div class="pi-skills">${chips}</div>` : ""}
          <div class="pi-foot">
            <span>${fmtNum(p.score)} 互动 · 提炼出 ${(p.skills || []).length} 个技能</span>
            <a class="pi-link" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer">查看原帖 ${icon("arrow-up-right", 12)}</a>
          </div>
        </article>`;
      }).join("");
      $("postList").querySelectorAll("[data-open]").forEach((el) => {
        el.onclick = () => openSkillDetail(el.dataset.open);
      });
    } catch (e) {
      showToast("加载帖子失败：" + e.message);
    }
  }

  function renderSourcesView() {
    const s = state.stats;
    const srcs = [
      { key: "x", label: "X (Twitter)", crawl: "Jina+DDG / Yahoo JP / README 外链 + FxTwitter 全文与主页时间线", mark: "X" },
      { key: "reddit", label: "Reddit", crawl: "Redlib 开源实例（自动过验证），全站检索 + 相关板块热帖与评论", mark: "R/" },
      { key: "github", label: "GitHub", crawl: "官方 Issues / Topics / SKILL.md 代码检索", mark: "GH" },
      { key: "hackernews", label: "Hacker News", crawl: "Algolia HN 开放 API", mark: "Y" },
      { key: "devto", label: "dev.to", crawl: "官方 Articles API", mark: "D" },
      { key: "v2ex", label: "V2EX", crawl: "SOV2EX 公开检索 + V2EX 官方话题与回帖 API", mark: "V2" },
      { key: "juejin", label: "掘金", crawl: "掘金公开搜索接口 + 文章正文与仓库外链解析", mark: "掘" },
    ];
    const bp = s.postPlatforms || {};
    const bSkill = s.byPlatform || {};
    const labels = { x: "X (Twitter)", reddit: "Reddit", github: "GitHub Issues & Topics", hackernews: "Hacker News", devto: "dev.to", v2ex: "V2EX", juejin: "掘金" };
    $("sourceSummaryGrid").innerHTML = srcs.map((src) => `
      <div class="src-cell">
        <div class="src-cell-top">
          <div class="src-name"><span class="platform-mark ${src.key}">${src.mark}</span> ${esc(src.label)}</div>
          <span class="src-state ${bp[src.key] ? "ok" : ""}">${bp[src.key] ? "已接入" : "待采集"}</span>
        </div>
        <div class="src-nums"><span>帖子 <b>${bp[src.key] || 0}</b></span><span>关联 Skill <b>${bSkill[src.key]?.skills || 0}</b></span></div>
        <div style="font-size:12px;color:var(--muted);margin-top:5px">${esc(src.crawl)}</div>
      </div>`).join("") +
      `<div class="src-cell">
        <div class="src-cell-top"><div class="src-name">模型处理</div><span class="src-state ${state.modelConfigured ? "ok" : ""}">${state.modelConfigured ? "已配置" : "未配置"}</span></div>
        <div class="src-nums"><span>分析 Skill <b>${s.skills || 0}</b></span><span>推荐关系 <b>${s.mentions || 0}</b></span></div>
        <div style="font-size:12px;color:var(--muted);margin-top:5px">Kimi 去重提炼 + 阅读 SKILL.md 实现分类</div>
      </div>`;
    $("sourceInlineMetrics").innerHTML = `<span class="fm-item"><span class="fm-num">${s.posts || 0}</span> 原始帖</span><span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 技能</span><span class="fm-item"><span class="fm-num">${s.mentions || 0}</span> 推荐关系</span>`;

    api("/api/crawl/status").then((st) => {
      $("sourceRunLabel").textContent = st.stageLabel || (st.running ? "正在抓取…" : "每日定时任务自动执行，也可手动立即抓取");
      $("sourceRunBtn").textContent = st.running ? "正在抓取…" : "立即抓取";
      $("sourceRunBtn").disabled = st.running;
      const logs = st.logs || [];
      const logHtml = logs.map((l) => `<div class="log-line"><span class="log-time">${String(l.time || "").slice(11, 19)}</span>${esc(l.text)}</div>`).join("");
      if (logHtml) $("sourceLogBox").innerHTML = logHtml;
      else if (!$("sourceLogBox").dataset.filled) $("sourceLogBox").innerHTML = `<div class="log-line" style="color:#71717a">暂无运行日志，点击「立即抓取」启动流水线</div>`;
      $("sourceLogBox").scrollTop = $("sourceLogBox").scrollHeight;
    });
    api("/api/bootstrap").then((b) => {
      const runs = b.recentRuns || [];
      if ($("runsTableBody")) {
        $("runsTableBody").innerHTML = runs.length ? runs.map((r) => {
          const sec = r.finishedAt ? Math.max(1, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000)) : null;
          const dur = r.status === "ok" && sec != null ? (sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec} 秒`) : (r.status === "running" ? "进行中" : "-");
          const sm = RUN_STATUS_META[r.status] || { label: r.status, cls: "muted" };
          const st = r.stats || {};
          return `<tr><td>#${r.id}</td><td>${new Date(r.startedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</td><td>${dur}</td><td><span class="run-badge ${sm.cls}">${sm.label}</span></td><td>${st.postsFetched ?? "-"}</td><td>${st.skillsAnalyzed ?? "-"}</td><td>${st.duplicatesMerged ?? "-"}</td><td>${st.totalSkills || "-"}</td></tr>`;
        }).join("") : `<tr><td colspan="8" style="color:var(--muted)">暂无批次记录</td></tr>`;
      }
      const lastLogs = runs[0] && runs[0].log ? runs[0].log : [];
      if (lastLogs.length) {
        const lb = $("sourceLogBox");
        if (lb.textContent.includes("暂无运行日志")) {
          lb.dataset.filled = "1";
          lb.innerHTML = lastLogs.map((t) => `<div class="log-line">${esc(t)}</div>`).join("");
        }
      }
    });
  }

  function openCrawlModal() {
    $("crawlModalBackdrop").classList.remove("hidden");
    pollCrawlModal();
    clearInterval(state.crawlTimer);
    state.crawlTimer = setInterval(pollCrawlModal, 2500);
  }

  function closeCrawlModal() {
    $("crawlModalBackdrop").classList.add("hidden");
    clearInterval(state.crawlTimer);
  }

  async function pollCrawlModal() {
    try {
      const st = await api("/api/crawl/status");
      const doneStages = { idle: 0, crawling: 15, extracting: 35, code_search: 52, resolving: 64, analyzing: 80, dedup: 94, done: 100, error: 100 };
      let stageKey = st.stage;
      let pct = doneStages[stageKey] || 0;
      let label = st.stageLabel || "空闲";
      if (st.running && stageKey === "running") {
        const tail = (st.logs || []).slice(-6).map((l) => l.text).join(" | ");
        const lastProgress = (st.logs || []).slice().reverse().find((l) => /progress:\s*(\d+)\/(\d+)/i.test(l.text));
        const m = lastProgress && lastProgress.text.match(/progress:\s*(\d+)\/(\d+)/i);
        const frac = m ? Number(m[1]) / Number(m[2]) : 0;
        if (/==\s*模型语义去重|Semantic dedup/.test(tail)) { stageKey = "dedup"; label = "模型语义去重与来源归并"; }
        else if (/阅读 SKILL\.md 并生成档案|Skill analysis progress/.test(tail)) { stageKey = "analyzing"; label = "阅读 SKILL.md 并生成档案"; }
        else if (/==\s*GitHub 代码检索|Code search/.test(tail)) { stageKey = "code_search"; label = "GitHub 代码检索补充 SKILL.md"; }
        else if (/模型去重提炼帖子链接|Kimi post analysis/.test(tail)) { stageKey = "extracting"; label = "模型去重提炼帖子链接"; }
        else { stageKey = "crawling"; label = "正在抓取各平台帖子"; }
        const base = doneStages[stageKey] || 15;
        const nextStage = { crawling: "extracting", extracting: "code_search", code_search: "resolving", resolving: "analyzing", analyzing: "dedup", dedup: "done" }[stageKey];
        const span = (doneStages[nextStage] || 100) - base;
        pct = Math.min(99, Math.round(base + span * frac));
      }
      $("cmStage").innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span style="font-weight:700">${esc(label)}</span>
          <span style="font-family:var(--mono);font-size:12px;color:var(--muted)">${pct}%</span>
        </div>
        <div class="cm-bar"><i style="width:${pct}%"></i></div>`;
      const srcs = st.sources || [];
      $("cmSources").innerHTML = srcs.map((s) => {
        const label = { ok: s.count + " 篇", error: "失败", running: "抓取中" }[s.status] || s.status;
        return `<div class="cm-src"><div class="cm-src-name">${esc(s.label)}</div><div class="cm-src-info">${esc(label)}</div></div>`;
      }).join("") || `<div class="muted-inline">尚无本次运行的来源统计（也可看「数据源状态」查看历史数据）</div>`;

      const logs = st.logs || [];
      const lb = $("cmLogs");
      const atBottom = lb.scrollTop + lb.clientHeight >= lb.scrollHeight - 40;
      lb.innerHTML = logs.map((l) => `<div class="log-line"><span style="color:#71717a">${l.time.slice(11, 19)}</span> ${esc(l.text)}</div>`).join("");
      if (atBottom) lb.scrollTop = lb.scrollHeight;

      $("cmRunBtn").textContent = st.running ? "正在运行…" : "立即运行";
      $("cmRunBtn").style.pointerEvents = st.running ? "none" : "auto";
      $("cmRunBtn").style.opacity = st.running ? "0.6" : "1";
      $("cmStopBtn").style.display = st.running ? "inline-flex" : "none";

      if (st.running) {
        $("openCrawlBtn").classList.add("running");
        $("crawlBtnIcon").innerHTML = icon("refresh", 14);
        $("crawlBtnText").textContent = "抓取中";
        $("sideStatusDot").className = "status-dot busy";
      } else {
        $("openCrawlBtn").classList.remove("running");
        $("crawlBtnIcon").innerHTML = icon("clock", 14);
        $("crawlBtnText").textContent = "抓取状态";
        $("sideStatusDot").className = "status-dot ok";
        if (pollCrawlModal._wasRunning && !st.running) {
          pollCrawlModal._wasRunning = false;
          await refreshBootstrap();
          if (state.view === "skills") loadSkills();
          if (state.view === "sources") renderSourcesView();
        }
      }
      if (st.running) pollCrawlModal._wasRunning = true;
    } catch {}
  }

  async function adminPost(url, body = "{}") {
    const headers = { "content-type": "application/json" };
    const saved = sessionStorage.getItem("sc_admin_token");
    if (saved) headers.authorization = "Bearer " + saved;
    try {
      return await api(url, { method: "POST", headers, body });
    } catch (e) {
      if (/无权限/.test(e.message)) {
        const token = window.prompt("需要管理口令（ADMIN_TOKEN）才能执行抓取操作，请输入：");
        if (!token) throw e;
        sessionStorage.setItem("sc_admin_token", token.trim());
        return adminPost(url, body);
      }
      throw e;
    }
  }

  async function triggerCrawl() {
    try {
      await adminPost("/api/crawl", "{}");
      openCrawlModal();
      showToast("抓取流水线已启动");
    } catch (e) {
      if (e.message.includes("Already")) openCrawlModal();
      else showToast(e.message);
    }
  }

  async function refreshBootstrap() {
    const b = await api("/api/bootstrap");
    state.categories = b.categories;
    state.stats = b.stats;
    state.modelConfigured = b.modelConfigured;
    state.adminEnabled = b.adminEnabled !== false;
    for (const id of ["cmRunBtn", "cmStopBtn", "sideCrawlBtn"]) {
      const el = $(id);
      if (el && !state.adminEnabled) el.style.display = "none";
    }
    renderInlineMetrics();
    renderSidebar();
  }

  async function init() {
    $("brandIcon").innerHTML = icon("compass", 18);
    $("tsIcon").innerHTML = icon("search", 16);
    $("ghLinkBtn").innerHTML = icon("git-branch", 16);
    $("crawlBtnIcon").innerHTML = icon("clock", 14);
    $("cmIcon").innerHTML = icon("compass", 17);
    $("cmCloseBtn").innerHTML = icon("close", 16);
    $("emptyIcon").innerHTML = icon("search", 30);

    renderHotNeeds();

    $("brandHome").onclick = () => {
      state.category = "";
      state.platform = "";
      state.runtime = "";
      state.keyword = "";
      $("keywordFilterInput").value = "";
      exitSearchIfNeeded();
      renderSidebar();
      switchView("skills");
      loadSkills();
    };
    document.querySelectorAll("#mainNav .seg-btn").forEach((b) => {
      b.onclick = () => switchView(b.dataset.view);
    });

    $("topSearchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const v = $("topSearchInput").value.trim();
        if (!v) { exitSearchIfNeeded(); loadSkills(); return; }
        runNaturalSearch(v);
      }
      if (e.key === "Escape" && state.searchMode) {
        exitSearchIfNeeded();
        loadSkills();
      }
    });
    $("topSearchInput").addEventListener("input", () => {
      if (!$("topSearchInput").value.trim() && state.searchMode) {
        exitSearchIfNeeded();
        loadSkills();
      }
    });
    $("aiSearchBtn").onclick = () => {
      const v = $("topSearchInput").value.trim();
      if (v) runNaturalSearch(v);
      else $("topSearchInput").focus();
    };
    $("tsKbd").onclick = () => $("topSearchInput").focus();

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        $("topSearchInput").focus();
        $("topSearchInput").select();
      }
      if (e.key === "Escape") {
        if (!$("crawlModalBackdrop").classList.contains("hidden")) closeCrawlModal();
        else if (!$("skillDrawer").classList.contains("hidden")) closeDrawer();
      }
    });

    $("keywordFilterInput").addEventListener("input", (e) => {
      state.keyword = e.target.value.trim();
      if (state.searchMode) {
        renderSearchResults();
        return;
      }
      clearTimeout(init._kwT);
      init._kwT = setTimeout(loadSkills, 240);
    });

    document.querySelectorAll("#sortTabs .sort-btn").forEach((b) => {
      b.onclick = () => {
        state.sort = b.dataset.sort;
        syncSortTabs();
        if (state.searchMode) renderSearchResults();
        else loadSkills();
      };
    });
    $("sbClearBtn").onclick = () => {
      exitSearchIfNeeded();
      loadSkills();
    };
    $("resetFiltersBtn").onclick = () => $("brandHome").click();

    $("drawerBackdrop").onclick = closeDrawer;
    $("openCrawlBtn").onclick = openCrawlModal;
    $("sideCrawlBtn").onclick = triggerCrawl;
    $("cmCloseBtn").onclick = closeCrawlModal;
    $("crawlModalBackdrop").onclick = (e) => { if (e.target === $("crawlModalBackdrop")) closeCrawlModal(); };
    $("cmRunBtn").onclick = triggerCrawl;
    $("sourceRunBtn").onclick = triggerCrawl;
    $("cmStopBtn").onclick = async () => {
      await adminPost("/api/crawl/stop", "{}");
      showToast("已发送中止信号");
    };
    $("cmRefreshDataBtn").onclick = async () => {
      closeCrawlModal();
      await refreshBootstrap();
      loadSkills();
    };
    $("postsMoreBtn").onclick = () => loadPosts(false);

    try {
      await refreshBootstrap();
      await loadSkills();
      pollCrawlModal();
      setInterval(() => pollCrawlModal(), 8000);
    } catch (e) {
      showToast("初始化失败：" + e.message);
    }
  }

  init();
})();
