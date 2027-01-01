import { esc } from "./common.mjs";

export function pickCoverTheme(skill, hash) {
  const rules = [
    { key: "pdf", re: /\bpdfs?\b|docx|ocr|文档|pdf/i },
    { key: "excel", re: /\bexcel\b|xlsx|电子表格|spreadsheet/i },
    { key: "ppt", re: /\bpptx?\b|幻灯片|演示文稿|slides?\b/i },
    { key: "video", re: /\bvideo\b|视频|剪辑|remotion|动画|字幕|motion/i },
    { key: "audio", re: /\baudio\b|音频|tts|语音|配音|音乐/i },
    { key: "git", re: /git|commit|branch|worktree/ },
    { key: "test", re: /test|测试|qa\b|tdd|playwright|cypress|e2e|unit/ },
    { key: "api", re: /api|mcp|接口|sdk|rest|webhook|graphql/ },
    { key: "browser", re: /browser|浏览器|网页|web 抓取|crawl|scrape|爬虫/ },
    { key: "image", re: /image|图片|海报|插画|绘图|logo|ui\b|界面|视觉|封面/ },
    { key: "data", re: /sql|database|数据|db\b|analytics|chart|可视化|统计|金融|量化/ },
    { key: "search", re: /search|检索|搜索|论文|paper|research|文献|调研|研究/ },
    { key: "security", re: /security|安全|漏洞|vuln|audit|审计|渗透|加密/ },
    { key: "deploy", re: /docker|deploy|部署|k8s|kubernetes|cloud|ci\/cd|infra/ },
    { key: "write", re: /writ|写作|文案|文章|博客|翻译|translate|小说|润色|邮件/ },
    { key: "agent", re: /agent|智能体|prompt|提示词|skill|workflow|工作流|brainstorm|plan|规划/ },
  ];
  // Match by name first, then tags, then summary so stray words in long summaries
  // (e.g. a PDF skill mentioning "database" or "test") never override the core format.
  const nameHay = String(skill.name || "").toLowerCase();
  const tagHay = (skill.tags || []).join(" ").toLowerCase();
  const sumHay = String(skill.summary || "").toLowerCase();
  for (const hay of [nameHay, tagHay, sumHay]) {
    for (const r of rules) if (r.re.test(hay)) return r.key;
  }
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

export function renderCoverArt(skill, cat) {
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
  const fitTag = (txt) => {
    const charW = (ch) => (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 8.5 : 5.2);
    let out = "";
    for (const ch of String(txt)) {
      const next = out + ch;
      const w = [...next].reduce((sum, c) => sum + charW(c), 0);
      if (w > 264) break;
      out = next;
    }
    return `<rect x="0" y="93" width="320" height="23" fill="${bg}" fill-opacity="0.96"/><line x1="0" y1="93" x2="320" y2="93" stroke="${line}" stroke-opacity="0.75"/><text x="26" y="107.5" font-family="'Cormorant Garamond', Georgia, 'Noto Serif SC', serif" font-size="9.5" font-weight="600" letter-spacing="0.4" fill="${color}">${esc(out)}</text>`;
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
  return `<svg class="cover-art" viewBox="0 0 320 116" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${defs}${bgLayer}${art}${fitTag(footTag)}</svg>`;
}


