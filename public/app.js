(function () {
  const $ = (id) => document.getElementById(id);
  const icon = (name, size = 16) => (window.neatIcon ? window.neatIcon(name, size) : "");
  const esc = (s) => String(s == null ? "" : s)
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{20E3}\u{200D}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}]/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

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
    categories: [],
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
    return state.categories.find((c) => c.key === key) || { key, label: key || "其他", color: "#4f46e5", icon: "package" };
  }

  function renderCoverArt(skill) {
    const cat = catByKey(skill.category);
    const color = cat.color;
    let hash = 0;
    for (let i = 0; i < skill.id.length; i++) hash = (hash * 31 + skill.id.charCodeAt(i)) >>> 0;
    const variant = hash % 4;
    const bg = variant === 1 ? "#f3f3f7" : "#f8f8fa";
    const soft = color + "14";
    const mid = color + "26";
    const patternId = "g-" + skill.id + "-" + (hash % 97);
    const commonGrid = `<defs><pattern id="${patternId}" width="20" height="20" patternUnits="userSpaceOnUse"><path d="M20 0H0V20" fill="none" stroke="#e9e9ef" stroke-width="0.8"/></pattern></defs><rect width="320" height="112" fill="${bg}"/><rect width="320" height="112" fill="url(#${patternId})"/>`;

    let inner = "";
    switch (skill.category) {
      case "dev":
        inner = variant % 2 === 0
          ? `<rect x="76" y="18" width="200" height="78" rx="8" fill="#1b1b20"/><circle cx="88" cy="28" r="3" fill="#52525b"/><circle cx="98" cy="28" r="3" fill="#52525b"/><circle cx="108" cy="28" r="3" fill="#52525b"/><rect x="92" y="40" width="46" height="5" rx="2.5" fill="${color}"/><rect x="142" y="40" width="88" height="5" rx="2.5" fill="#3f3f46"/><rect x="92" y="51" width="24" height="5" rx="2.5" fill="#71717a"/><rect x="120" y="51" width="104" height="5" rx="2.5" fill="#52525b"/><rect x="92" y="62" width="120" height="5" rx="2.5" fill="${color}" opacity=".75"/><rect x="92" y="73" width="66" height="5" rx="2.5" fill="#a1a1aa"/><rect x="162" y="73" width="8" height="8" fill="${color}"/>`
          : `<rect x="22" y="24" width="120" height="62" rx="6" fill="#1e1b2e"/><rect x="34" y="38" width="34" height="5" rx="2.5" fill="${color}"/><rect x="72" y="38" width="52" height="5" rx="2.5" fill="#52525b"/><rect x="34" y="50" width="80" height="5" rx="2.5" fill="#4c1d95"/><rect x="34" y="62" width="58" height="5" rx="2.5" fill="#a1a1aa"/><path d="M164 55 L210 55" stroke="${color}" stroke-width="2"/><polygon points="206,49 218,55 206,61" fill="${color}"/><rect x="226" y="20" width="70" height="70" rx="10" fill="${soft}" stroke="${color}" stroke-width="1.2"/><text x="261" y="63" text-anchor="middle" font-family="Georgia,serif" font-size="24" font-weight="700" fill="${color}">&lt;/&gt;</text>`;
        break;
      case "office":
        inner = variant % 3 === 0
          ? `<rect x="76" y="14" width="66" height="86" rx="5" fill="#fff" stroke="#e4e4e7"/><rect x="94" y="26" width="80" height="86" rx="5" fill="#fff" stroke="#d4d4d8"/><rect x="106" y="38" width="48" height="9" rx="3" fill="${mid}"/><rect x="106" y="55" width="56" height="4" rx="2" fill="#d4d4d8"/><rect x="106" y="65" width="52" height="4" rx="2" fill="#d4d4d8"/><rect x="106" y="75" width="56" height="4" rx="2" fill="#d4d4d8"/><rect x="106" y="85" width="38" height="4" rx="2" fill="${color}" opacity=".6"/><rect x="192" y="26" width="82" height="74" rx="6" fill="${soft}" stroke="${mid}"/><text x="233" y="69" text-anchor="middle" font-family="Georgia,serif" font-size="16" font-weight="700" fill="${color}">DOC</text>`
          : (variant % 3 === 1
            ? `<rect x="42" y="18" width="236" height="76" rx="6" fill="#fff" stroke="#d4d4d8"/><line x1="42" y1="40" x2="278" y2="40" stroke="#e4e4e7"/><line x1="42" y1="58" x2="278" y2="58" stroke="#e4e4e7"/><line x1="42" y1="76" x2="278" y2="76" stroke="#e4e4e7"/><line x1="96" y1="18" x2="96" y2="94" stroke="#e4e4e7"/><line x1="164" y1="18" x2="164" y2="94" stroke="#e4e4e7"/><rect x="42" y="18" width="236" height="22" rx="6" fill="${color}" opacity=".16"/><rect x="52" y="46" width="30" height="6" rx="3" fill="${color}"/><rect x="106" y="46" width="40" height="6" rx="3" fill="#d4d4d8"/><rect x="174" y="46" width="60" height="6" rx="3" fill="${mid}"/><rect x="52" y="64" width="34" height="6" rx="3" fill="${color}" opacity=".5"/>`
            : `<rect x="74" y="14" width="110" height="86" rx="6" fill="#fff" stroke="#d4d4d8"/><rect x="90" y="28" width="62" height="7" rx="3.5" fill="${color}"/><rect x="90" y="44" width="76" height="4" rx="2" fill="#d4d4d8"/><rect x="90" y="54" width="70" height="4" rx="2" fill="#d4d4d8"/><rect x="196" y="26" width="72" height="72" rx="12" fill="${color}"/><polygon points="224,48 250,62 224,76" fill="#fff"/>`);
        break;
      case "data":
        inner = `<rect x="28" y="20" width="176" height="74" rx="6" fill="#fff" stroke="#e4e4e7"/><line x1="42" y1="80" x2="190" y2="80" stroke="#e4e4e7"/><rect x="50" y="58" width="16" height="22" rx="2" fill="${mid}"/><rect x="76" y="44" width="16" height="36" rx="2" fill="${color}" opacity=".45"/><rect x="102" y="52" width="16" height="28" rx="2" fill="${mid}"/><rect x="128" y="32" width="16" height="48" rx="2" fill="${color}" opacity=".75"/><rect x="154" y="26" width="16" height="54" rx="2" fill="${color}"/><polyline points="58,52 84,38 110,46 136,24 162,20" fill="none" stroke="${color}" stroke-width="2"/><rect x="220" y="24" width="76" height="70" rx="6" fill="${color}"/><text x="258" y="56" text-anchor="middle" font-family="Georgia,serif" font-size="16" font-weight="700" fill="#fff">DATA</text><rect x="238" y="68" width="40" height="4" rx="2" fill="rgba(255,255,255,.5)"/>`;
        break;
      case "design":
        inner = variant === 0
          ? `<circle cx="108" cy="54" r="34" fill="${soft}" stroke="${color}" stroke-width="1.4"/><circle cx="138" cy="54" r="34" fill="none" stroke="${color}" stroke-width="1.4" stroke-dasharray="4 3"/><rect x="182" y="24" width="46" height="64" rx="6" fill="#fff" stroke="${mid}"/><circle cx="197" cy="41" r="6" fill="${color}"/><circle cx="213" cy="41" r="6" fill="${color}" opacity=".55"/><rect x="190" y="58" width="30" height="5" rx="2.5" fill="${mid}"/><rect x="190" y="70" width="22" height="5" rx="2.5" fill="#d4d4d8"/><rect x="240" y="34" width="50" height="44" rx="22" fill="${color}"/><circle cx="265" cy="56" r="10" fill="#fff" opacity=".9"/>`
          : (variant === 1
            ? `<rect x="34" y="18" width="252" height="76" rx="8" fill="#fff" stroke="${mid}"/><circle cx="66" cy="40" r="10" fill="${color}"/><circle cx="66" cy="66" r="10" fill="${color}" opacity=".55"/><circle cx="92" cy="53" r="10" fill="${color}" opacity=".3"/><rect x="122" y="30" width="72" height="52" rx="6" fill="${soft}" stroke="${color}" stroke-width="1.2"/><path d="M134 70 L152 50 L164 62 L178 44 L188 70 Z" fill="${color}" opacity=".8"/><rect x="210" y="32" width="60" height="8" rx="4" fill="${color}"/><rect x="210" y="48" width="48" height="6" rx="3" fill="#d4d4d8"/><rect x="210" y="62" width="54" height="6" rx="3" fill="#e4e4e7"/>`
            : (variant === 2
              ? `<path d="M56 20 H96 V42 A12 12 0 0 1 72 42 V20 Z" fill="${color}"/><path d="M96 20 H136 V62 H96 Z" fill="${color}" opacity=".55"/><path d="M136 20 H176 V50 A12 12 0 0 1 152 50 V20 Z" fill="${color}" opacity=".25"/><circle cx="218" cy="42" r="22" fill="none" stroke="${color}" stroke-width="3"/><circle cx="248" cy="74" r="14" fill="${color}"/><circle cx="204" cy="78" r="8" fill="${color}" opacity=".45"/>`
              : `<rect x="30" y="20" width="120" height="74" rx="6" fill="#fff" stroke="${mid}"/><rect x="42" y="32" width="44" height="24" rx="4" fill="${color}"/><rect x="92" y="32" width="46" height="24" rx="4" fill="${mid}"/><rect x="42" y="64" width="96" height="6" rx="3" fill="#d4d4d8"/><rect x="42" y="76" width="64" height="6" rx="3" fill="${color}" opacity=".5"/><rect x="168" y="20" width="120" height="74" rx="6" fill="${color}"/><circle cx="228" cy="57" r="22" fill="#fff" opacity=".92"/><circle cx="228" cy="57" r="9" fill="${color}"/>`));
        break;
      case "media":
        inner = `<rect x="28" y="28" width="168" height="56" rx="8" fill="#fff" stroke="#e4e4e7"/>` +
          Array.from({ length: 34 }, (_, i) => {
            const h = 6 + Math.abs(Math.sin(i * 0.55 + hash)) * 32;
            return `<rect x="${38 + i * 4.6}" y="${56 - h / 2}" width="2.6" height="${h.toFixed(1)}" rx="1.3" fill="${color}" opacity="${0.35 + (i % 5) * 0.13}"/>`;
          }).join("") +
          `<circle cx="248" cy="56" r="28" fill="${color}"/><polygon points="242,44 262,56 242,68" fill="#fff"/>`;
        break;
      case "security":
        inner = `<path d="M92 22 L132 34 L132 62 C132 82 112 92 92 98 C72 92 52 82 52 62 L52 34 Z" fill="${soft}" stroke="${color}" stroke-width="1.6"/><path d="M76 58 L88 70 L110 46" fill="none" stroke="${color}" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/><rect x="158" y="26" width="128" height="60" rx="6" fill="#fff" stroke="#e4e4e7"/><rect x="170" y="38" width="44" height="6" rx="3" fill="#e4e4e7"/><rect x="222" y="38" width="26" height="6" rx="3" fill="#dc2626" opacity=".65"/><rect x="170" y="52" width="60" height="6" rx="3" fill="#e4e4e7"/><rect x="238" y="52" width="30" height="6" rx="3" fill="${color}" opacity=".6"/><rect x="170" y="66" width="36" height="6" rx="3" fill="${color}" opacity=".8"/>`;
        break;
      default:
        inner = variant % 3 === 0
          ? `<rect x="24" y="22" width="132" height="68" rx="8" fill="#fff" stroke="${mid}"/><rect x="38" y="34" width="36" height="6" rx="3" fill="${color}"/><rect x="38" y="48" width="94" height="5" rx="2.5" fill="#e4e4e7"/><rect x="38" y="60" width="80" height="5" rx="2.5" fill="#e4e4e7"/><rect x="38" y="72" width="56" height="5" rx="2.5" fill="${mid}"/><path d="M176 56 H218" stroke="${color}" stroke-width="1.6" stroke-dasharray="3 3"/><circle cx="252" cy="56" r="28" fill="${soft}" stroke="${color}" stroke-width="1.5"/><circle cx="252" cy="56" r="16" fill="none" stroke="${color}" stroke-width="1.4"/><circle cx="252" cy="56" r="4.5" fill="${color}"/>`
          : (variant % 3 === 1
            ? `<circle cx="64" cy="54" r="22" fill="#fff" stroke="${color}" stroke-width="1.5"/><circle cx="160" cy="30" r="16" fill="${soft}" stroke="${color}" stroke-width="1.5"/><circle cx="162" cy="82" r="16" fill="${soft}" stroke="${color}" stroke-width="1.5"/><circle cx="256" cy="54" r="26" fill="${color}"/><path d="M86 54 L142 32 M86 54 L144 80 M178 32 L230 50 M178 80 L230 58" stroke="${color}" stroke-width="1.4" opacity=".55"/>`
            : `<rect x="36" y="18" width="248" height="24" rx="5" fill="#fff" stroke="${mid}"/><rect x="48" y="27" width="46" height="6" rx="3" fill="${color}"/><rect x="36" y="46" width="248" height="24" rx="5" fill="#fff" stroke="${mid}"/><rect x="48" y="55" width="86" height="6" rx="3" fill="${mid}"/><rect x="212" y="54" width="58" height="8" rx="4" fill="${color}" opacity=".7"/><rect x="36" y="74" width="248" height="24" rx="5" fill="${soft}" stroke="${mid}"/><rect x="48" y="83" width="62" height="6" rx="3" fill="${color}"/>`);
    }
    return `<svg class="cover-art" viewBox="0 0 320 112" preserveAspectRatio="xMidYMid slice" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${commonGrid}${inner}</svg>`;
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
        state.category = b.dataset.cat;
        exitSearchIfNeeded();
        switchView("skills");
        renderSidebar();
        loadSkills();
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
        exitSearchIfNeeded();
        switchView("skills");
        renderSidebar();
        loadSkills();
      };
    });

    $("runtimeList").innerHTML = RUNTIME_META.map((r) => `<button class="side-item ${state.runtime === r.key ? "active" : ""}" data-rt="${r.key}"><span class="si-label">${esc(r.label)}</span></button>`).join("");
    $("runtimeList").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        state.runtime = b.dataset.rt;
        exitSearchIfNeeded();
        switchView("skills");
        renderSidebar();
        loadSkills();
      };
    });
  }

  function exitSearchIfNeeded() {
    if (state.searchMode) {
      state.searchMode = false;
      state.searchQuery = "";
      $("searchBanner").classList.add("hidden");
      $("hotNeeds").classList.remove("hidden");
      $("topSearchInput").value = "";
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
    if (!chips.length && !state.keyword && !state.searchMode) chips.push(`<span class="muted-inline">全部分类 · 社交平台推荐出处的技能优先展示</span>`);
    $("activeFiltersBar").innerHTML = chips.join("");
    $("activeFiltersBar").querySelectorAll("button[data-clear]").forEach((b) => {
      b.onclick = () => {
        state[b.dataset.clear] = "";
        renderSidebar();
        loadSkills();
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
        <div class="card-tags">${tags || esc(cat.en.toUpperCase())}</div>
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
        if (!state.upvoted.has(id)) {
          state.upvoted.add(id);
          el.classList.add("active");
          try { await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "up", delta: 1 }) }); } catch {}
          showToast("已标记为「有用」");
        } else {
          showToast("已点赞过这个技能");
        }
        saveSets();
      };
    });
    container.querySelectorAll("[data-save]").forEach((el) => {
      el.onclick = async (e) => {
        e.stopPropagation();
        const id = el.dataset.save;
        const has = state.saved.has(id);
        if (has) state.saved.delete(id);
        else state.saved.add(id);
        el.classList.toggle("active", !has);
        try { await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind: "save", delta: has ? -1 : 1 }) }); } catch {}
        showToast(has ? "已取消收藏" : "已收藏这个技能");
        saveSets();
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
      extra.innerHTML = `<div class="ser-head"><span class="ser-title">相近分类技能</span><span class="ser-sub">点击技能名查看详情与社交平台推荐出处</span></div>` +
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

  async function loadSkills() {
    if (state.searchMode) {
      renderActiveFilterBar();
      renderSkillGrid(state.searchItems, true);
      updateInlineTitle();
      return;
    }
    $("cardGrid").innerHTML = Array.from({ length: 8 }, () => `<div class="skeleton-card"></div>`).join("");
    $("emptyState").classList.add("hidden");
    renderActiveFilterBar();
    updateInlineTitle();
    const params = new URLSearchParams({ sort: state.sort, limit: "90" });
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
      $("cardGrid").innerHTML = `<div style="padding:20px;color:#b91c1c">加载失败：${esc(e.message)}</div>`;
    }
  }

  function updateInlineTitle() {
    if (state.searchMode) {
      $("feedInlineTitle").textContent = `需求检索结果 (${state.searchItems.length})`;
      $("feedEyebrowText").textContent = "AI SEARCH";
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
    $("hotNeeds").classList.add("hidden");
    $("searchBanner").classList.remove("hidden");
    $("sbQuery").textContent = "「" + q + "」";
    $("sbModeBadge").textContent = "检索中";
    $("sbMeta").innerHTML = `<span>正在理解需求、召回候选并由模型精排匹配理由…</span>`;
    $("cardGrid").innerHTML = Array.from({ length: 4 }, () => `<div class="skeleton-card"></div>`).join("");
    $("emptyState").classList.add("hidden");
    const btn = $("aiSearchBtn");
    btn.classList.add("loading");
    btn.textContent = "分析中";
    updateInlineTitle();

    try {
      const res = await api("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q }),
      });
      state.searchItems = res.items || [];
      const isAi = res.mode === "ai";
      $("sbModeBadge").textContent = isAi ? "AI 需求匹配" : "关键词召回";
      const kwChips = (res.queryInfo?.keywords || []).slice(0, 7).map((k) => `<button class="meta-chip" data-kw="${esc(k)}">${esc(k)}</button>`).join("");
      $("sbMeta").innerHTML = `
        <span>从 ${res.searchedCount || 0} 个已核验技能中精选 ${state.searchItems.length} 个</span>
        ${kwChips ? `<span>·</span><span>关联意图：</span>${kwChips}` : ""}
        ${!isAi ? `<span>·</span><span>已自动切换本地索引排序</span>` : ""}
      `;
      $("sbMeta").querySelectorAll("[data-kw]").forEach((el) => {
        el.onclick = () => {
          $("topSearchInput").value = el.dataset.kw;
          runNaturalSearch(el.dataset.kw);
        };
      });
      updateInlineTitle();
      renderSkillGrid(state.searchItems, true);
    } catch (e) {
      state.searchItems = [];
      $("sbMeta").innerHTML = `<span>检索出错：${esc(e.message)}</span>`;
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
      renderSkillDetail(data);
    } catch (e) {
      $("drawerHead").innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><span>加载失败</span><button class="icon-btn" id="dhClose">${icon("close", 16)}</button></div>`;
      $("drawerBody").innerHTML = `<div class="d-section">${esc(e.message)}</div>`;
      $("dhClose").onclick = closeDrawer;
    }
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
        <a class="pill-btn ghost" href="${esc(s.githubUrl)}" target="_blank" rel="noopener">${icon("external-link", 14)} 打开 GitHub</a>
        <button class="pill-btn ghost" id="dhUpBtn">${icon("thumbs-up", 14)} 有用</button>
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
            <h4 class="mi-title"><a href="${esc(m.url)}" target="_blank" rel="noopener">${esc(m.title || m.url)}</a></h4>
            ${m.note ? `<p class="mi-note">推荐理由：${esc(m.note)}</p>` : ""}
          </div>`;
        }).join("")}
      </div>` : `<div class="muted-inline">来自 GitHub 代码检索的 SKILL.md 本体，未关联到具体社交推荐帖。</div>`;

    const needsHtml = (s.needs || []).map((n) => `<button class="need-chip" data-need="${esc(n)}">${esc(n)} ${icon("chevron-right", 13)}</button>`).join("");
    const depsHtml = (s.deps || []).map((d) => `<span class="tag-chip">${esc(d)}</span>`).join("");
    const clientsHtml = (s.clients || []).map((c) => `<span class="tag-chip">${esc(c)}</span>`).join("");

    $("drawerBody").innerHTML = `
      <div class="d-section" style="padding-top:18px">
        <p class="d-summary">${esc(s.summary)}</p>
        ${s.reason ? `<div class="d-reason">匹配理由：${esc(s.reason)}</div>` : ""}
        <div class="tag-row">${(s.tags || []).map((t) => `<span class="tag-chip">${esc(t)}</span>`).join("")}</div>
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
      state.upvoted.add(s.id);
      saveSets();
      try { await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: s.id, kind: "up", delta: 1 }) }); } catch {}
      showToast("已标记为有用");
      if (!state.searchMode) loadSkills();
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
          <h3 class="pi-title"><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.title || p.url)}</a></h3>
          <p class="pi-body">${esc(cleanBody)}</p>
          ${links.length ? `<div class="pi-gh-links">${links.map((l) => `<a href="https://${esc(l)}" target="_blank" rel="noopener" class="gh-pill">${icon("git-branch", 11)} ${esc(l)}</a>`).join("")}</div>` : ""}
          ${chips ? `<div class="pi-skills">${chips}</div>` : ""}
          <div class="pi-foot">
            <span>${fmtNum(p.score)} 互动 · 提炼出 ${(p.skills || []).length} 个技能</span>
            <a class="pi-link" href="${esc(p.url)}" target="_blank" rel="noopener">查看原帖 ${icon("arrow-up-right", 12)}</a>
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

  async function triggerCrawl() {
    try {
      await api("/api/crawl", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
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
        const kw = state.keyword.toLowerCase();
        if (!kw) renderSkillGrid(state.searchItems, true);
        else renderSkillGrid(state.searchItems.filter((s) => `${s.name} ${s.summary} ${(s.tags || []).join(" ")}`.toLowerCase().includes(kw)), true);
        return;
      }
      clearTimeout(init._kwT);
      init._kwT = setTimeout(loadSkills, 240);
    });

    document.querySelectorAll("#sortTabs .sort-btn").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll("#sortTabs .sort-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        state.sort = b.dataset.sort;
        if (state.searchMode) {
          const sorted = [...state.searchItems];
          if (state.sort === "stars") sorted.sort((a, b) => b.stars - a.stars);
          else if (state.sort === "mentions") sorted.sort((a, b) => (b.mentionsCount || 0) - (a.mentionsCount || 0));
          else if (state.sort === "recent") sorted.sort((a, b) => String(b.pushedAt || "").localeCompare(String(a.pushedAt || "")));
          renderSkillGrid(sorted, true);
        } else loadSkills();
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
      await api("/api/crawl/stop", { method: "POST" });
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
