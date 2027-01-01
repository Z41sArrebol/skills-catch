import {
  icon, esc, safeUrl, fmtDate, fmtDateTime, fmtNum,
  PLATFORM_META, RUNTIME_META, RUN_STATUS_META, HOT_NEEDS,
} from "./js/common.mjs";
import { skillCardHtml as renderCardHtml } from "./js/render.mjs";
import { renderDetailView, renderDetailSkeleton, renderDetailError } from "./js/detail.mjs";
import { createReportModal } from "./js/report-modal.mjs";
import { postCardHtml } from "./js/post-card.mjs";

function readStorageText(key, session = false) {
  try {
    return (session ? sessionStorage : localStorage).getItem(key);
  } catch {
    return null;
  }
}

function writeStorageText(key, value, session = false) {
  try {
    (session ? sessionStorage : localStorage).setItem(key, value);
  } catch {}
}

function readStorageArray(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function shouldSendAdminToken(url) {
  const path = String(url || "").split("?")[0];
  return path.startsWith("/api/admin/") || path === "/api/crawl" || path.startsWith("/api/crawl/")
    || path === "/api/bootstrap" || path === "/api/health" || path === "/api/sources";
}

const HOME_TITLE = "skills.catch - 按需求查找 Agent Skills";
const HOME_DESC = "按需求查找、核验并一键安装 Agent Skills（SKILL.md），支持 Claude Code、Codex、Cursor 等客户端。";

function upsertHeadMeta(attr, key, content) {
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
  if (!el.hasAttribute("data-base-seo")) el.dataset.pageSeo = "1";
}

  const $ = (id) => document.getElementById(id);
  const skillCardHtml = (skill, idx, isSearch) => renderCardHtml(skill, idx, isSearch, {
    catByKey, upvoted: state.upvoted, saved: state.saved, sort: state.sort,
  });
  const state = {
    view: "skills",
    category: "",
    platform: "",
    runtime: "",
    sort: "hot",
    keyword: "",
    searchMode: false,
    searchQuery: "",
    searchPending: false,
    searchItems: [],
    referenceItems: [],
    searchPool: [],
    searchTotal: 0,
    searchFacets: null,
    searchPageAbort: null,
    searchPageSeq: 0,
    searchKwTimer: null,
    llmBudget: null,
    scoreCache: {},
    minStars: 0,
    minScore: 0,
    safeDeps: false,
    tier: "",
    listVerifiedOnly: false,
    searchFilterExpanded: false,
    searchError: null,
    searchMeta: null,
    adminEnabled: false,    categories: [],
    stats: { skills: 0, posts: 0, mentions: 0, byPlatform: {}, postPlatforms: {} },
    modelConfigured: false,
    upvoted: new Set(readStorageArray("sc_upvoted")),
    saved: new Set(readStorageArray("sc_saved")),
    postsOffset: 0,
    postsPlatform: "",
    postsLinkedOnly: true,
    postsSort: "default",
    postsTime: "",
    postsQuery: "",
    postsQueryDraft: "",
    postsTotal: 0,
    postsLoading: false,
    postsCache: [],
    postExpanded: new Set(),
    postsKwTimer: null,
    crawlTimer: null,
    skillsOffset: 0,
    skillsTotal: 0,
    skillsPageItems: [],
    skillsAbort: null,
    skillsSeq: 0,
    postsAbort: null,
    postsSeq: 0,
    searchAbort: null,
    searchSeq: 0,
    detailAbort: null,
    detailSeq: 0,
    detailId: null,
    detailData: null,
    detailClient: "claude-code",
    detailCache: new Map(),
    listReturnUrl: "/",
    listLastFocus: null,
    healthTimer: null,
    schedule: null,
    sourceOverview: null,
    eventTokens: {},
  };

  const TRACK_QUEUE = [];
  let trackTimer = null;
  const EVENT_SCOPE_MAP = {
    result_click: "click", detail_open: "detail", copy_install: "copy",
    open_github: "click", download_skill: "detail", download_bundle: "detail", export_config: "detail",
  };
  function rememberEventTokens(tokens) {
    if (!tokens || typeof tokens !== "object") return;
    for (const [id, scopes] of Object.entries(tokens)) {
      state.eventTokens[id] = { ...(state.eventTokens[id] || {}), ...(scopes || {}) };
    }
    const keys = Object.keys(state.eventTokens);
    if (keys.length > 2000) {
      for (const k of keys.slice(0, keys.length - 1500)) delete state.eventTokens[k];
    }
  }
  function trackEvent(event, extra = {}) {
    const skillId = extra.skillId || undefined;
    const scope = EVENT_SCOPE_MAP[event];
    TRACK_QUEUE.push({
      event,
      eventId: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + "-" + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, ""),
      skillId,
      eventToken: scope && skillId ? state.eventTokens[skillId]?.[scope] : undefined,
      position: Number.isInteger(extra.position) ? extra.position : undefined,
      page: extra.page || (state.detailId ? "detail" : state.view),
      device: window.innerWidth < 768 ? "mobile" : "desktop",
      query: extra.query || (state.searchMode ? state.searchQuery : (state.keyword || "")),
    });
    if (TRACK_QUEUE.length >= 10) flushTrackEvents();
    else if (!trackTimer) trackTimer = setTimeout(() => { trackTimer = null; flushTrackEvents(); }, 3000);
  }
  function flushTrackEvents(useBeacon = false) {
    if (trackTimer) { clearTimeout(trackTimer); trackTimer = null; }
    if (!TRACK_QUEUE.length) return;
    const batch = TRACK_QUEUE.splice(0, 30);
    const payload = JSON.stringify({ events: batch });
    if (useBeacon && navigator.sendBeacon) {
      navigator.sendBeacon("/api/events", new Blob([payload], { type: "application/json" }));
      return;
    }
    fetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: payload,
      keepalive: useBeacon,
    }).catch(() => {});
  }

  function currentSkillQuery() {
    return state.searchMode ? state.searchQuery : (state.keyword || "");
  }

  function readUrlState() {
    const u = new URL(location.href);
    const p = u.searchParams;
    const skillMatch = u.pathname.match(/^\/skill\/([A-Za-z0-9_-]{1,80})\/?$/);
    state.detailId = skillMatch ? decodeURIComponent(skillMatch[1]) : null;
    state.view = ["skills", "posts", "sources"].includes(p.get("view")) ? p.get("view") : "skills";
    state.category = p.get("cat") || "";
    state.platform = p.get("plat") || "";
    state.runtime = p.get("rt") || "";
    state.sort = p.get("sort") || "hot";
    state.keyword = p.get("kw") || "";
    state.safeDeps = p.get("safe") === "1";
    state.tier = p.get("tier") || "";
    state.listVerifiedOnly = p.get("vonly") === "1";
    state.minStars = Math.max(0, Number(p.get("ms")) || 0);
    state.minScore = Math.max(0, Number(p.get("msc")) || 0);
    const ppSorts = ["default", "hot", "comments", "recent", "skills"];
    state.postsSort = ppSorts.includes(p.get("ps")) ? p.get("ps") : "default";
    state.postsTime = ["7d", "30d"].includes(p.get("pt")) ? p.get("pt") : "";
    state.postsQuery = (p.get("pq") || "").slice(0, 60);
    state.postsQueryDraft = state.postsQuery;
    state.postsLinkedOnly = p.get("pl") !== "0";
    state.searchFilterExpanded = false;
    state.searchError = null;
    state.postsPlatform = p.get("pp") || "";
    state.searchQuery = p.get("q") || "";
    state.searchMode = !!state.searchQuery;
    $("keywordFilterInput").value = state.keyword;
    $("topSearchInput").value = state.searchQuery;
    syncVerifiedBtn();
  }

  function syncVerifiedBtn() {
    const vBtn = $("verifiedOnlyToggleBtn");
    if (!vBtn) return;
    vBtn.classList.toggle("active", !!state.listVerifiedOnly);
    vBtn.setAttribute("aria-pressed", state.listVerifiedOnly ? "true" : "false");
  }

  function setMobileFiltersOpen(open) {
    const side = $("sidebarListWrap");
    if (!side) return;
    const next = !!open && !state.detailId;
    side.classList.toggle("mobile-open", next);
    document.body.classList.toggle("filter-open", next);
    $("mobileFilterBackdrop")?.classList.toggle("hidden", !next);
    $("mobileFilterBtn")?.setAttribute("aria-expanded", String(next));
  }

  function isFilterDrawerOpen() {
    return $("sidebarListWrap")?.classList.contains("mobile-open");
  }

  function setNavMenuOpen(open) {
    $("navMenuPop")?.classList.toggle("hidden", !open);
    $("navToggleBtn")?.setAttribute("aria-expanded", String(!!open));
  }

  function syncRunsScrollHint() {
    const hint = $("runsScrollHint");
    const wrap = $("runsTableWrap");
    if (!hint || !wrap) return;
    const visible = !!wrap.offsetParent;
    const overflow = visible && wrap.scrollWidth > wrap.clientWidth + 4;
    hint.classList.toggle("hidden", !overflow);
  }

  function syncUrl({ push = false } = {}) {
    if (state.detailId || state.view === "detail") {
      state.listReturnUrl = buildListReturnUrl();
      return;
    }
    const u = new URL(location.href);
    if (/^\/skill\//.test(u.pathname)) u.pathname = "/";
    const p = u.searchParams;
    const setOrDel = (k, v, def = "") => { if (v && v !== def) p.set(k, String(v)); else p.delete(k); };
    setOrDel("view", state.view, "skills");
    setOrDel("cat", state.category);
    setOrDel("plat", state.platform);
    setOrDel("rt", state.runtime);
    setOrDel("sort", state.sort, "hot");
    setOrDel("kw", state.keyword);
    setOrDel("safe", state.safeDeps ? "1" : "", "");
    setOrDel("ms", state.minStars || "", "");
    setOrDel("msc", state.minScore || "", "");
    setOrDel("pp", state.postsPlatform);
    setOrDel("pl", state.postsLinkedOnly ? "1" : "0", "1");
    setOrDel("ps", state.postsSort, "default");
    setOrDel("pt", state.postsTime);
    setOrDel("pq", state.postsQuery);
    setOrDel("q", state.searchMode ? state.searchQuery : "");
    setOrDel("tier", state.tier || "");
    setOrDel("vonly", state.listVerifiedOnly ? "1" : "", "");
    history[push ? "pushState" : "replaceState"]({}, "", u.pathname + (p.toString() ? "?" + p.toString() : ""));
  }

  function buildListReturnUrl() {
    const u = new URL(location.href);
    u.pathname = "/";
    const p = u.searchParams;
    p.delete("view");
    if (state.view !== "skills") p.set("view", state.view);
    const setP = (k, v, def = "") => { if (v && v !== def) p.set(k, String(v)); else p.delete(k); };
    setP("cat", state.category);
    setP("plat", state.platform);
    setP("rt", state.runtime);
    setP("sort", state.sort, "hot");
    setP("kw", state.keyword);
    setP("q", state.searchMode ? state.searchQuery : "");
    setP("tier", state.tier);
    setP("vonly", state.listVerifiedOnly ? "1" : "");
    setP("pp", state.postsPlatform);
    setP("pl", state.postsLinkedOnly ? "1" : "0", "1");
    setP("ps", state.postsSort, "default");
    setP("pt", state.postsTime);
    setP("pq", state.postsQuery);
    return "/" + (p.toString() ? "?" + p.toString() : "");
  }

  function skeletonGridCols() {
    const grid = $("cardGrid");
    if (!grid || !grid.clientWidth) return 1;
    const tracks = getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean);
    return Math.max(1, tracks.length);
  }

  function renderSkillSkeletons() {
    const cols = skeletonGridCols();
    const count = cols * (cols === 1 ? 4 : 2);
    $("cardGrid").innerHTML = Array.from({ length: count }, () =>
      `<div class="skeleton-card" aria-hidden="true">
        <div class="sk-cover"></div>
        <div class="sk-body">
          <div class="sk-line sk-tag"></div>
          <div class="sk-line sk-title"></div>
          <div class="sk-line sk-text"></div>
          <div class="sk-line sk-text short"></div>
          <div class="sk-line sk-text short"></div>
          <div class="sk-reason"></div>
          <div class="sk-foot"><span class="sk-pill"></span><span class="sk-pill"></span></div>
        </div>
      </div>`
    ).join("");
  }

  function renderPostSkeletons() {
    const list = $("postList");
    const tracks = list && list.clientWidth ? getComputedStyle(list).gridTemplateColumns.split(" ").filter(Boolean) : [];
    const cols = Math.max(1, tracks.length);
    const count = cols * (cols === 1 ? 3 : 2);
    list.setAttribute("aria-busy", "true");
    list.innerHTML = Array.from({ length: count }, () =>
      `<article class="post-item skeleton-card sk-post" aria-hidden="true">
        <div class="pi-head"><span class="sk-bar w80"></span><span class="sk-bar w120"></span><span class="sk-bar w56 sk-push"></span></div>
        <div class="pi-title"><div class="sk-bar w-full h18"></div><div class="sk-bar w72 h18 sk-mt6"></div></div>
        <div class="pi-body-slot"><div class="sk-bar w-full"></div><div class="sk-bar w92 sk-mt6"></div><div class="sk-bar w60 sk-mt6"></div></div>
        <div class="pi-links-slot sk-chip-row"><span class="sk-pill w140"></span><span class="sk-pill w110"></span></div>
        <div class="pi-skills-slot sk-chip-row"><span class="sk-pill w110"></span><span class="sk-pill w130"></span><span class="sk-pill w70"></span></div>
        <div class="pi-foot sk-foot-row"><span class="sk-bar w140"></span><span class="sk-bar w80"></span></div>
      </article>`
    ).join("");
  }

  function resetCanonical() {
    document.title = HOME_TITLE;
    const link = $("canonicalLink");
    if (link) link.href = location.origin + "/";
    document.querySelectorAll('meta[name="description"], meta[property^="og:"], meta[name^="twitter:"], meta[data-page-seo="1"]').forEach((el) => el.remove());
    document.querySelectorAll('script[type="application/ld+json"]:not([data-base-seo])').forEach((el) => el.remove());
    const baseMetas = [
      ["name", "description", HOME_DESC],
      ["property", "og:type", "website"],
      ["property", "og:site_name", "skills.catch"],
      ["property", "og:title", HOME_TITLE],
      ["property", "og:description", HOME_DESC],
      ["name", "twitter:card", "summary"],
      ["name", "twitter:title", HOME_TITLE],
      ["name", "twitter:description", HOME_DESC],
    ];
    const anchor = link || null;
    for (const [attr, key, value] of baseMetas) {
      const el = document.createElement("meta");
      el.setAttribute(attr, key);
      el.setAttribute("content", value);
      el.setAttribute("data-base-seo", "1");
      if (anchor) anchor.before(el);
      else document.head.appendChild(el);
    }
  }

  function saveSets() {
    writeStorageText("sc_upvoted", JSON.stringify([...state.upvoted]));
    writeStorageText("sc_saved", JSON.stringify([...state.saved]));
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2200);
    announce(msg);
  }

  function announce(msg) {
    const el = $("liveAnnouncer");
    if (!el) return;
    clearTimeout(announce._t);
    el.textContent = "";
    announce._t = setTimeout(() => { el.textContent = String(msg || ""); }, 40);
  }

  async function api(url, opts = {}) {
    const savedToken = readStorageText("sc_admin_token", true);
    if (savedToken && (opts.admin === true || shouldSendAdminToken(url))) {
      opts = { ...opts, headers: { ...(opts.headers || {}), authorization: "Bearer " + savedToken } };
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ("HTTP " + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function catByKey(key) {
    return state.categories.find((c) => c.key === key) || { key, label: key || "其他", color: "#5b6ee1", icon: "package" };
  }

  function renderInlineMetrics() {
    const s = state.stats || {};
    const busy = $("sideStatusDot")?.classList.contains("busy");
    $("inlineMetrics").innerHTML = [
      `<span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 个收录 Skill</span>`,
      `<span class="fm-item"><span class="fm-num">${s.mentions || 0}</span> 条推荐</span>`,
      busy ? `<span class="fm-item"><span class="fm-num">抓取中</span></span>` : "",
    ].join("");
    if ($("sideLastSync")) $("sideLastSync").textContent = s.lastUpdated ? "更新于 " + fmtDate(s.lastUpdated) : (s.posts ? "已抓取帖子" : "尚未同步");
    syncPageChrome();
  }

  function syncPageChrome() {
    const onSkills = state.view === "skills" && !state.detailId;
    const showBrowseHero = onSkills && !state.searchMode;
    $("view-skills")?.classList.toggle("is-searching", onSkills && state.searchMode);
    $("sbAiRerankBtn")?.classList.toggle("hidden", !onSkills || !state.searchMode);
    $("sideAiRerankBtn")?.classList.toggle("hidden", !onSkills || !state.searchMode);
    document.querySelector(".search-hero")?.classList.toggle("hidden", !showBrowseHero);
    $("categoryStrip")?.classList.toggle("hidden", !showBrowseHero);
    if ($("inlineMetrics")) $("inlineMetrics").style.display = (state.view === "skills" || state.detailId) ? "none" : "";
    renderCategoryStrip();
    syncDrawerControls();
  }

  function renderCategoryStrip() {
    const el = $("categoryStrip");
    if (!el || !state.categories?.length) return;
    const items = [{ key: "", label: "全部", count: state.stats.skills || 0 }, ...state.categories.filter((c) => c.count !== 0)];
    el.innerHTML = items.map((c) => `<button type="button" class="cat-pill ${state.category === c.key ? "active" : ""}" data-strip-cat="${esc(c.key)}">${esc(c.label)}<i>${c.count}</i></button>`).join("");
  }

  function syncDrawerControls() {
    if ($("sideVerifiedCheck")) $("sideVerifiedCheck").checked = !!state.listVerifiedOnly;
    if ($("sideMinStars")) $("sideMinStars").value = String(state.minStars || 0);
    $("sideResetBtn")?.classList.toggle("hidden", !hasActiveFilterConditions());
  }

  function hasActiveFilterConditions() {
    return !!(state.category || state.platform || state.runtime || state.minStars || state.minScore || state.safeDeps || state.tier || state.listVerifiedOnly);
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
    const applySidebarChoice = (fn) => {
      fn();
      switchView("skills", { fromSidebar: true });
      renderSidebar();
      renderActiveFilterBar();
      if (state.searchMode) renderSearchResults(); else loadSkills();
      syncUrl();
    };

    const plats = [{ key: "", label: "全部来源" }, ...Object.entries(PLATFORM_META).map(([k, v]) => ({ key: k, label: v.short }))];
    $("platformList").innerHTML = plats.map((p) => {
      const cnt = p.key === "" ? total : ((state.stats.byPlatform || {})[p.key]?.skills || 0);
      const iconWrap = p.key === "" ? `<span class="si-icon">${icon("compass", 16)}</span>` : `<span class="platform-mark ${p.key}">${PLATFORM_META[p.key].mark}</span>`;
      return `<button class="side-item ${state.platform === p.key ? "active" : ""}" data-plat="${p.key}" title="${esc(p.label)}：${cnt} 个技能">${iconWrap}<span class="si-label">${esc(p.label)}</span><span class="si-count">${cnt}</span></button>`;
    }).join("");


    $("runtimeList").innerHTML = RUNTIME_META.map((r) => `<button class="side-item ${state.runtime === r.key ? "active" : ""}" data-rt="${r.key}"><span class="si-label">${esc(r.label)}</span></button>`).join("");
    if (!$("categoryList").dataset.delegated) {
      $("sidebarListWrap").addEventListener("click", (e) => {
        const b = e.target.closest(".side-item");
        if (!b) return;
        if (b.dataset.cat !== undefined) applySidebarChoice(() => { state.category = state.category === b.dataset.cat ? "" : b.dataset.cat; });
        else if (b.dataset.plat !== undefined) applySidebarChoice(() => { state.platform = b.dataset.plat; });
        else if (b.dataset.rt !== undefined) applySidebarChoice(() => { state.runtime = state.runtime === b.dataset.rt ? "" : b.dataset.rt; });
      });
      $("categoryList").dataset.delegated = "1";
    }
    renderCategoryStrip();
    syncDrawerControls();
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
    state.tier = "";
    state.keyword = "";
    state.listVerifiedOnly = false;
    state.searchFilterExpanded = false;
    $("keywordFilterInput").value = "";
    state.sort = "hot";
    renderSidebar();
    renderActiveFilterBar();
    syncSortTabs();
    syncVerifiedBtn();
  }

  function exitSearchIfNeeded() {
    if (state.searchMode) {
      state.searchMode = false;
      state.searchQuery = "";
      state.searchPool = [];
      state.searchItems = [];
      state.searchTotal = 0;
      state.searchFacets = null;
      state.searchMeta = null;
      state.searchPageSeq++;
      $("searchBanner").classList.add("hidden");
      $("topSearchInput").value = "";
      if ($("resultSearchInput")) $("resultSearchInput").value = "";
      resetSearchFilters();
    }
    syncPageChrome();
  }

  function renderActiveFilterBar() {
    const chips = [];
    if (state.category) {
      const c = catByKey(state.category);
      chips.push(`<button type="button" class="chip-filter active" data-clear="category">${esc(c.label)} <span class="cf-close">${icon("close", 11)}</span></button>`);
    }
    if (state.platform) chips.push(`<button type="button" class="chip-filter active" data-clear="platform">${esc(PLATFORM_META[state.platform]?.short || state.platform)} <span class="cf-close">${icon("close", 11)}</span></button>`);
    if (state.runtime) {
      const r = RUNTIME_META.find((x) => x.key === state.runtime);
      chips.push(`<button type="button" class="chip-filter active" data-clear="runtime">${esc(r ? r.label : state.runtime)} <span class="cf-close">${icon("close", 11)}</span></button>`);
    }
    if (state.minStars) chips.push(`<button type="button" class="chip-filter active" data-clear="minStars">Stars ≥${state.minStars} <span class="cf-close">${icon("close", 11)}</span></button>`);
    if (state.minScore) chips.push(`<button type="button" class="chip-filter active" data-clear="minScore">评分 ≥${state.minScore} <span class="cf-close">${icon("close", 11)}</span></button>`);
    if (state.safeDeps) chips.push(`<button type="button" class="chip-filter active" data-clear="safeDeps">免联网 <span class="cf-close">${icon("close", 11)}</span></button>`);
    $("activeFiltersBar").classList.toggle("hidden", chips.length === 0);
    $("activeFiltersBar").innerHTML = chips.join("");
    $("activeFiltersBar").querySelectorAll("button[data-clear]").forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.clear;
        if (k === "minStars" || k === "minScore") state[k] = 0;
        else if (k === "safeDeps") state[k] = false;
        else state[k] = "";
        renderSidebar();
        if (state.searchMode) renderSearchResults(); else loadSkills();
        syncUrl();
      };
    });
    syncFilterButtonState();
    syncDrawerControls();
  }

  function syncFilterButtonState() {
    const btn = $("mobileFilterBtn");
    if (!btn) return;
    const n = [state.category, state.platform, state.runtime, state.minStars, state.minScore, state.safeDeps, state.tier, state.listVerifiedOnly].filter(Boolean).length;
    btn.innerHTML = `${icon("sliders", 13)}<span>筛选${n ? ` ${n}` : ""}</span>`;
    btn.classList.toggle("active", n > 0);
    btn.setAttribute("aria-label", n ? `筛选，已选 ${n} 个条件` : "筛选");
  }

  function renderHotNeeds() {
    $("hotNeeds").innerHTML = HOT_NEEDS.map((h) => `<button type="button" class="hot-need" data-need="${esc(h)}" title="试试：${esc(h)}">${esc(h)}</button>`).join("");
    $("hotNeeds").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        $("topSearchInput").value = b.dataset.need;
        runNaturalSearch(b.dataset.need);
      };
    });
    renderRecentNeeds();
  }

  function readRecentSearches() {
    try {
      const list = JSON.parse(localStorage.getItem("sc_recent_searches") || "[]");
      return Array.isArray(list) ? list.filter((x) => typeof x === "string" && x.trim().length >= 2).slice(0, 6) : [];
    } catch { return []; }
  }

  function saveRecentSearch(q) {
    const text = String(q || "").trim();
    if (text.length < 2 || text.length > 120) return;
    const next = [text, ...readRecentSearches().filter((x) => x !== text)].slice(0, 6);
    try { localStorage.setItem("sc_recent_searches", JSON.stringify(next)); } catch {}
    renderRecentNeeds();
  }

  function renderRecentNeeds() {
    const box = $("recentNeeds");
    if (!box) return;
    const list = readRecentSearches();
    if (!list.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    box.classList.remove("hidden");
    box.innerHTML = `<span class="recent-label">${icon("clock", 13)} 最近</span>` +
      list.map((q) => `<button type="button" class="hot-need recent-need" data-recent="${esc(q)}" title="再次搜索：${esc(q)}">${esc(q)}</button>`).join("") +
      `<button type="button" class="recent-clear" id="recentClearBtn" title="清空最近搜索">清空</button>`;
    box.querySelectorAll("[data-recent]").forEach((b) => {
      b.onclick = () => {
        $("topSearchInput").value = b.dataset.recent;
        runNaturalSearch(b.dataset.recent);
      };
    });
    $("recentClearBtn").onclick = () => {
      try { localStorage.removeItem("sc_recent_searches"); } catch {}
      renderRecentNeeds();
    };
  }

  async function sendFeedback(id, kind) {
    try {
      const r = await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind }) });
      const set = kind === "up" ? state.upvoted : state.saved;
      if (r.active) set.add(id); else set.delete(id);
      const attr = kind === "up" ? "data-up" : "data-save";
      document.querySelectorAll("[" + attr + '="' + CSS.escape(id) + '"]').forEach((b) => b.classList.toggle("active", r.active));
      document.querySelectorAll("[" + attr + '="' + CSS.escape(id) + '"]').forEach((b) => b.setAttribute("aria-pressed", r.active ? "true" : "false"));
      saveSets();
      showToast(r.active ? (kind === "up" ? "已标记为「有用」" : "已收藏这个技能") : (kind === "up" ? "已取消「有用」" : "已取消收藏"));
    } catch (err) { showToast(err.message); }
  }

  function bindCardEvents() {
    if (bindCardEvents._bound) return;
    bindCardEvents._bound = true;
    document.addEventListener("click", (e) => {
      const up = e.target.closest("[data-up]");
      if (up) { e.stopPropagation(); sendFeedback(up.dataset.up, "up"); return; }
      const sv = e.target.closest("[data-save]");
      if (sv) { e.stopPropagation(); sendFeedback(sv.dataset.save, "save"); return; }
      const cp = e.target.closest("[data-copy]");
      if (cp) {
        e.stopPropagation();
        const label = cp.dataset.copyLabel || "安装命令";
        copyText(cp.dataset.copy, label);
        trackEvent(label === "安装命令" ? "copy_install" : "detail_share", { skillId: cp.closest("[data-id]")?.dataset.id || cp.dataset.id });
        return;
      }
      const op = e.target.closest("[data-open]");
      if (op) {
        e.stopPropagation();
        if (op.tagName === "A" && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)) return;
        if (op.tagName === "A") e.preventDefault();
        const card = op.closest(".skill-card");
        const idx = card && card.parentElement === $("cardGrid") ? [...$("cardGrid").children].indexOf(card) : -1;
        openSkillDetail(op.dataset.open, { pushUrl: true, position: idx >= 0 ? idx : undefined, fromCard: true });
        return;
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target.closest("button, a, input, select, textarea")) return;
      const op = e.target.closest("[data-open]");
      if (op) {
        e.preventDefault();
        const card = op.closest(".skill-card");
        const idx = card && card.parentElement === $("cardGrid") ? [...$("cardGrid").children].indexOf(card) : -1;
        openSkillDetail(op.dataset.open, { pushUrl: true, position: idx >= 0 ? idx : undefined, fromCard: true });
      }
    });
  }

  function renderBridgeItems(bridgeItems) {
    const extra = $("searchExtraRow");
    if (!extra) return;
    if (!state.searchMode || !bridgeItems || !bridgeItems.length) {
      extra.classList.add("hidden");
      extra.innerHTML = "";
      return;
    }
    extra.classList.remove("hidden");
    const trimmed = bridgeItems.slice(0, 3);
    const up = trimmed.filter((s) => s.bridgeKind === "upstream");
    const down = trimmed.filter((s) => s.bridgeKind === "downstream");
    const dir = state.searchMeta?.queryInfo?.structure?.direction || {};
    const fmtNames = { pdf: "PDF", excel: "Excel", ppt: "PPT", docx: "Word", html: "HTML", markdown: "Markdown" };
    const srcName = fmtNames[dir.src] || "源文件";
    const dstName = fmtNames[dir.dst] || "目标文件";
    const title = up.length && down.length
      ? `分步方案：先解析 ${srcName}，再生成 ${dstName}`
      : (up.length
          ? `分步第一步：用以下技能解析 ${srcName}（配合下方生成 ${dstName} 的技能）`
          : `分步第二步：用上方 ${srcName} 技能提取内容后，交给以下工具生成 ${dstName}`);
    extra.innerHTML = `<div class="ser-head"><span class="ser-title">${esc(title)}</span><span class="ser-count">${trimmed.length} 个</span></div><div class="card-grid ser-grid bridge-grid">${trimmed.map((s, i) => skillCardHtml(s, i, true)).join("")}</div>`;
  }
  function updateLoadMoreBar() {
    const wrap = $("skillsLoadMoreWrap");
    const items = state.searchMode ? state.searchItems : state.skillsPageItems;
    const total = state.searchMode ? state.searchTotal : state.skillsTotal;
    const hasMore = items.length < total && items.length > 0;
    wrap.classList.toggle("hidden", !hasMore);
    if (hasMore) {
      $("skillsShownCount").textContent = items.length;
      $("skillsTotalCount").textContent = total;
    }
  }

  function renderSkillGrid(items, isSearch, append = false) {
    bindCardEvents();
    const grid = $("cardGrid");
    if (!items.length && !append) {
      grid.innerHTML = "";
      $("emptyState").classList.remove("hidden");
      $("searchExtraRow").classList.add("hidden");
      $("searchTierNotice")?.classList.add("hidden");
      updateLoadMoreBar();
      announce(isSearch ? "未找到匹配的技能" : "当前筛选条件下暂无技能");
      return;
    }
    $("emptyState").classList.add("hidden");
    if (append) {
      const baseIdx = (state.searchMode ? state.searchItems.length : state.skillsPageItems.length) - items.length;
      grid.insertAdjacentHTML("beforeend", items.map((s, i) => skillCardHtml(s, baseIdx + i, isSearch)).join(""));
    } else {
      grid.innerHTML = items.map((s, i) => skillCardHtml(s, i, isSearch)).join("");
    }
    updateLoadMoreBar();
    const extra = $("searchExtraRow");
    if (!extra) return;
    if (!state.searchMode && isSearch && items.length > 0 && items.length < 5) {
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
        });
      });
    } else {
      extra.classList.add("hidden");
      extra.innerHTML = "";
    }
    if (!append) announce(`当前显示 ${state.searchMode ? state.searchTotal : items.length} 个技能`);
  }

  function failBoxHtml(message, retryId) {
    return `<div class="load-fail-box" role="alert"><span>加载失败：${esc(message || "网络请求异常")}</span><button type="button" id="${retryId}">重新加载</button></div>`;
  }

  function paintSearchResults(items, bridgeItems) {
    const tc = state.searchFacets?.tiers || {};
    const direct = Number(tc.direct) || 0;
    const partial = Number(tc.partial) || 0;
    const refPool = (state.referenceItems && state.referenceItems.length) ? state.referenceItems : (items || []).filter((s) => s.matchTier === "reference");
    const reference = Math.max(Number(tc.reference) || 0, refPool.length);
    const refOnly = state.searchMode && !state.tier && direct === 0 && partial === 0 && reference > 0;
    const notice = $("searchTierNotice");
    updateInlineTitle();
    if (refOnly) {
      $("emptyState").classList.add("hidden");
      renderBridgeItems(bridgeItems);
      if (notice) {
        notice.classList.remove("hidden");
        notice.innerHTML = `<div class="tn-main"><div class="tn-title">没有直接解决方案 <span class="tn-ref-n">${reference} 个相关参考</span></div></div><button type="button" class="tier-notice-btn" id="revealRefsBtn">${state.refRevealed ? "收起相关参考" : `查看相关参考（${reference}）`}</button>`;
        $("revealRefsBtn").onclick = () => { state.refRevealed = !state.refRevealed; paintSearchResults(items, bridgeItems); };
      }
      if (!state.refRevealed) {
        $("cardGrid").innerHTML = "";
        $("skillsLoadMoreWrap").classList.add("hidden");
        const extraRow = $("searchExtraRow");
        if (extraRow && (!bridgeItems || !bridgeItems.length)) {
          extraRow.classList.add("hidden");
          extraRow.innerHTML = "";
        }
        if ($("inlineTitleText")) $("inlineTitleText").textContent = `没有直接解决方案（相关参考 ${reference}）`;
        $("feedInlineTitle").textContent = `没有直接解决方案（相关参考 ${reference}）`;
        $("feedEyebrowText").textContent = "0 个直接匹配";
        announce(`没有直接解决方案，找到 ${reference} 个相关参考，已默认收起`);
        return;
      }
      // User explicitly chose to inspect weak references: render them without mixing into total.
      renderSkillGrid(refPool, true, false);
      renderBridgeItems(bridgeItems);
      return;
    } else if (direct === 0 && partial > 0 && !state.tier && notice) {
      // Honest framing: partial tools are shown immediately, with a clear explanation
      // of what is missing so users do not mistake them for one-click converters.
      notice.classList.remove("hidden");
      const partialSample = (items || []).find((s) => s.matchTier === "partial");
      const missingHint = partialSample?.unmetConstraints?.length ? `，普遍${partialSample.unmetConstraints[0].replace(/^缺\s*/, "缺少 ")}` : "";
      const fallbackHint = partialSample ? "与需求只覆盖部分能力" : "覆盖部分环节";
      notice.innerHTML = `<div class="tn-main"><div class="tn-title">暂无一步到位方案 <span class="tn-ref-n">${partial} 个部分满足</span></div><div class="tn-desc">以下技能${missingHint ? "覆盖部分环节" + esc(missingHint) : fallbackHint}，可按卡片下方提示配合分步使用${reference > 0 ? `，另有 ${reference} 个相关参考` : ""}。</div></div>`;
    } else if (notice) {
      notice.classList.add("hidden");
      notice.innerHTML = "";
      state.refRevealed = false;
    }
    renderSkillGrid(items, true, false);
    renderBridgeItems(bridgeItems);
  }

  function searchFilters() {
    return {
      category: state.category || "",
      platform: state.platform || "",
      runtime: state.runtime || "",
      minStars: state.minStars || 0,
      minScore: state.minScore || 0,
      safeDeps: !!state.safeDeps,
      keyword: state.keyword || "",
      tier: state.tier || "",
      verification: state.listVerifiedOnly ? "install_verified" : "",
    };
  }

  function buildSearchParams({ offset = 0, limit = 30 } = {}) {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    for (const [k, v] of Object.entries(searchFilters())) {
      if (v === "" || v === false || v === 0) continue;
      params.set(k, String(v));
    }
    params.set("sort", state.sort || "hot");
    if (state.searchMeta?.cacheKey) params.set("key", state.searchMeta.cacheKey);
    return params;
  }

  function paintSearchMeta(res) {
    if (!res) return;
    const isAi = res.mode === "ai";
    const sig = res.signalStats || {};
    $("sbModeBadge").textContent = isAi ? "AI 语义精排" : (sig.semanticHits > 0 || sig.historyReused > 0 ? "本地检索 · 零 Token · 语义增强" : "本地检索 · 零 Token");
    $("sbModeBadge").title = isAi ? "已调用模型对候选进行语义盲评" : "全程本地完成关键词、正文区块与向量语义匹配，不消耗模型 API Token";
    $("sbModeBadge").classList.toggle("is-ai", isAi);
    const stg = res.stages || {};
    const fbText = {
      budget_exceeded: "AI 预算已用完，展示本地结果",
      circuit_open: "模型熔断保护中，当前为零 Token 本地结果",
      llm_unavailable: "模型暂不可用，已回退零 Token 本地结果",
      aborted: "AI 请求已取消，当前为零 Token 本地结果",
      error: "AI 请求异常，已回退零 Token 本地结果",
    }[res.fallbackReason] || (res.fallbackReason ? "AI 未完成，已回退零 Token 本地结果" : "");
    const tc = res.facets?.tiers || state.searchFacets?.tiers || {};
    const direct = Number(tc.direct) || 0;
    const partial = Number(tc.partial) || 0;
    const countText = res.weakFallback
      ? "仅展示少量弱相关参考"
      : (!state.tier && direct === 0 && partial === 0 && Number(tc.reference) > 0
          ? `无直接解决项 · 相关参考 ${tc.reference} 个`
          : "");
    const relatedHtml = (res.relatedSearches && res.relatedSearches.length)
      ? `<span class="sb-related"><span class="sb-related-label">相似需求：</span>${res.relatedSearches.slice(0, 3).map((r) => `<button type="button" class="sb-related-btn" data-related-q="${esc(r.query)}">${esc(r.query)}</button>`).join("")}</span>`
      : "";
    const reuseText = sig.historyReused > 0 ? `<span class="sb-meta-group">${sig.historyReused} 项参考了历史经验</span>` : "";
    $("sbMeta").innerHTML = [
      countText ? `<span>${countText}</span>` : "",
      fbText ? `<span class="sb-meta-group">${esc(fbText)}</span>` : "",
      reuseText,
      relatedHtml,
    ].filter(Boolean).join("");
    $("sbMeta").querySelectorAll("[data-related-q]").forEach((b) => {
      b.onclick = () => {
        $("topSearchInput").value = b.dataset.relatedQ;
        runNaturalSearch(b.dataset.relatedQ);
      };
    });
  }

  function renderSearchFilterPanel() {
    const el = $("searchFilterPanel");
    if (!el || !state.searchMode || !state.searchMeta) {
      if (el) { el.classList.add("hidden"); el.innerHTML = ""; }
      return;
    }
    el.classList.remove("hidden");
    const facets = state.searchFacets || {};
    let catCounts = facets.categories;
    let platCounts = facets.platforms;
    if (!catCounts || !platCounts) {
      catCounts = {}; platCounts = {};
      for (const s of state.searchItems) {
        catCounts[s.category] = (catCounts[s.category] || 0) + 1;
        for (const p of (s.platforms || [])) platCounts[p] = (platCounts[p] || 0) + 1;
      }
    }
    const catKeys = Object.keys(catCounts).filter((k) => catCounts[k] > 0 || k === state.category).sort((a, b) => (catCounts[b] || 0) - (catCounts[a] || 0));
    const catPills = catKeys.map((ck) => {
      const c = catByKey(ck);
      return `<button class="sf-pill ${state.category === ck ? "active" : ""}" data-sf="category" data-val="${esc(ck)}"><span class="cat-dot" style="background:${c.color}"></span>${esc(c.label)} ${catCounts[ck] || 0}</button>`;
    }).join("");
    const platPills = Object.keys(PLATFORM_META).filter((pk) => (platCounts[pk] || 0) > 0 || state.platform === pk).map((pk) =>
      `<button class="sf-pill ${state.platform === pk ? "active" : ""}" data-sf="platform" data-val="${pk}">${PLATFORM_META[pk].short} ${platCounts[pk] || 0}</button>`
    ).join("");
    const starOpts = [[0, "不限"], [100, "≥100"], [1000, "≥1k"], [10000, "≥1w"]].map(([v, l]) =>
      `<button class="sf-pill ${state.minStars === v ? "active" : ""}" data-sf="minStars" data-val="${v}">${l}</button>`
    ).join("");
    const scoreOpts = [[0, "不限"], [55, "≥55"], [65, "≥65"], [75, "≥75"]].map(([v, l]) =>
      `<button class="sf-pill ${state.minScore === v ? "active" : ""}" data-sf="minScore" data-val="${v}">${l}</button>`
    ).join("");
    const tc = facets.tiers || {};
    const tierPills = [
      ["", "全部", (tc.direct || 0) + (tc.partial || 0) + (tc.reference || 0)],
      ["direct", "直接解决", tc.direct || 0],
      ["partial", "部分满足", tc.partial || 0],
      ["reference", "相关参考", tc.reference || 0],
    ].map(([k, l, n]) => `<button class="sf-pill tier-pill tier-${k || "all"} ${state.tier === k ? "active" : ""}" data-sf="tier" data-val="${k}">${l} <i>${n}</i></button>`).join("");
    el.innerHTML = `
      <div class="sf-group"><span>任务分层</span>${tierPills}</div>
      ${state.searchFilterExpanded ? `<div class="sf-group sf-adv"><span>分类</span><button class="sf-pill ${!state.category ? "active" : ""}" data-sf="category" data-val="">全部</button>${catPills}</div>` : ""}
      ${platPills ? `<div class="sf-group sf-adv"><span>来源</span><button class="sf-pill ${!state.platform ? "active" : ""}" data-sf="platform" data-val="">全部</button>${platPills}</div>` : ""}
      <div class="sf-group sf-adv"><span>运行形态</span><button class="sf-pill ${!state.runtime ? "active" : ""}" data-sf="runtime" data-val="">全部</button>${RUNTIME_META.map((r) => `<button class="sf-pill ${state.runtime === r.key ? "active" : ""}" data-sf="runtime" data-val="${r.key}">${esc(r.label)}</button>`).join("")}</div>
      <div class="sf-group sf-adv"><span>Stars</span>${starOpts}</div>
      <div class="sf-group sf-adv"><span>评分</span>${scoreOpts}</div>
      <div class="sf-group sf-adv"><button class="sf-pill ${state.safeDeps ? "active" : ""}" data-sf="safeDeps" data-val="1">免 API / 联网</button></div>
      <button class="sf-reset" id="sfResetBtn" type="button">重置条件</button>`;
    el.classList.toggle("mobile-expanded", !!state.searchFilterExpanded);
    el.querySelector("#sfResetBtn")?.insertAdjacentHTML("beforebegin", `<button type="button" class="sf-mobile-toggle-btn" id="sfMobileToggleBtn" aria-expanded="${state.searchFilterExpanded ? "true" : "false"}">${icon("sliders", 12)}${state.searchFilterExpanded ? "收起筛选" : "更多筛选"}</button>`);
    $("sfMobileToggleBtn").onclick = () => {
      state.searchFilterExpanded = !state.searchFilterExpanded;
      renderSearchFilterPanel();
    };

    el.querySelectorAll("[data-sf]").forEach((b) => {
      b.onclick = () => {
        const key = b.dataset.sf;
        if (key === "safeDeps") state.safeDeps = !state.safeDeps;
        else if (key === "tier") state.tier = state.tier === b.dataset.val ? "" : b.dataset.val;
        else if (key === "category") state.category = state.category === b.dataset.val ? "" : b.dataset.val;
        else if (key === "platform") state.platform = state.platform === b.dataset.val ? "" : b.dataset.val;
        else state[key] = Number(b.dataset.val) || 0;
        renderSidebar();
        renderSearchResults();
        syncUrl();
      };
    });
    $("sfResetBtn").onclick = () => { resetSearchFilters(); renderSearchResults(); syncUrl(); };
  }

  async function renderSearchResults({ debounce = false } = {}) {
    if (!state.searchMode) return;
    clearTimeout(state.searchKwTimer);
    if (!state.searchMeta?.cacheKey) return;
    if (debounce) {
      state.searchKwTimer = setTimeout(() => { renderSearchResults(); }, 200);
      return;
    }
    const seq = ++state.searchPageSeq;
    if (state.searchPageAbort) state.searchPageAbort.abort();
    const ac = new AbortController();
    state.searchPageAbort = ac;
    renderActiveFilterBar();
    renderSearchFilterPanel();
    syncSortTabs();
    updateInlineTitle();
    try {
      const res = await api("/api/search/results?" + buildSearchParams({ offset: 0, limit: 30 }).toString(), { signal: ac.signal });
      rememberEventTokens(res.eventTokens);
      if (seq !== state.searchPageSeq || !state.searchMode) return;
      state.searchMeta = { ...state.searchMeta, ...res, cacheKey: res.cacheKey || state.searchMeta.cacheKey };
      state.searchItems = res.items || [];
      if (res.referenceItems) state.referenceItems = res.referenceItems;
      state.searchTotal = res.total || 0;
      state.searchFacets = res.facets || state.searchFacets;
      state.searchPool = state.searchItems;
      for (const s of state.searchItems) if (s.scores) state.scoreCache[s.id] = s.scores;
      paintSearchMeta(state.searchMeta);
      renderActiveFilterBar();
      renderSearchFilterPanel();
      syncSortTabs();
      updateInlineTitle();
      state.searchError = null;
      syncVerifiedBtn();
      paintSearchResults(state.searchItems, res.bridgeItems);
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.searchPageSeq) return;
      if (e.status === 404 && state.searchQuery) {
        runNaturalSearch(state.searchQuery, { keepFilters: true });
        return;
      }
      $("searchTierNotice")?.classList.add("hidden");
      renderSkillGrid(state.searchItems || [], true, false);
      $("emptyState").classList.add("hidden");
      $("cardGrid").insertAdjacentHTML("afterbegin", failBoxHtml(e.message, "searchFilterRetryBtn"));
      $("searchFilterRetryBtn").onclick = () => renderSearchResults();
      announce("筛选更新失败，可点击重新加载");
      showToast("筛选更新失败：" + e.message);
    }
  }

  async function loadSearchMore() {
    if (!state.searchMode || !state.searchMeta?.cacheKey || state.searchItems.length >= state.searchTotal) return;
    const seq = ++state.searchPageSeq;
    if (state.searchPageAbort) state.searchPageAbort.abort();
    const ac = new AbortController();
    state.searchPageAbort = ac;
    const params = buildSearchParams({ offset: state.searchItems.length, limit: 30 });
    const moreBtn = $("skillsMoreBtn");
    moreBtn.disabled = true;
    try {
      const res = await api("/api/search/results?" + params.toString(), { signal: ac.signal });
      rememberEventTokens(res.eventTokens);
      if (seq !== state.searchPageSeq || !state.searchMode) return;
      const existing = new Set(state.searchItems.map((s) => s.id));
      const next = (res.items || []).filter((s) => !existing.has(s.id));
      state.searchItems = [...state.searchItems, ...next];
      state.searchTotal = res.total || 0;
      state.searchPool = state.searchItems;
      for (const s of next) if (s.scores) state.scoreCache[s.id] = s.scores;
      updateInlineTitle();
      renderSkillGrid(next, true, true);
    } catch (e) {
      if (e.name !== "AbortError") showToast("加载更多失败：" + e.message);
    } finally {
      moreBtn.disabled = false;
    }
  }

  async function loadSkills({ append = false } = {}) {
    if (state.searchMode) {
      if (append) return loadSearchMore();
      return renderSearchResults();
    }
    const seq = ++state.skillsSeq;
    if (state.skillsAbort) state.skillsAbort.abort();
    const ac = new AbortController();
    state.skillsAbort = ac;
    const hasPrev = !append && state.skillsPageItems.length > 0;
    if (!append && !hasPrev) {
      state.skillsOffset = 0;
      state.skillsPageItems = [];
      renderSkillSkeletons();
      $("emptyState").classList.add("hidden");
      $("skillsLoadMoreWrap").classList.add("hidden");
      $("searchExtraRow").classList.add("hidden");
    } else if (!append) {
      state.skillsOffset = 0;
    }
    const params = new URLSearchParams({ sort: state.sort === "semantic" ? "hot" : state.sort, limit: "30", offset: String(state.skillsOffset) });
    if (state.category) params.set("category", state.category);
    if (state.platform) params.set("platform", state.platform);
    if (state.runtime) params.set("runtime", state.runtime);
    if (state.keyword) params.set("q", state.keyword);
    if (state.minStars) params.set("minStars", String(state.minStars));
    if (state.listVerifiedOnly) params.set("verification", "install_verified");
    try {
      const data = await api("/api/skills?" + params.toString(), { signal: ac.signal });
      rememberEventTokens(data.eventTokens);
      if (seq !== state.skillsSeq || state.searchMode || ac.signal.aborted) return;
      state.skillsTotal = data.total || 0;
      const pageItems = data.items || [];
      state.skillsPageItems = append ? [...state.skillsPageItems, ...pageItems] : pageItems;
      state.skillsOffset += pageItems.length;
      renderActiveFilterBar();
      updateInlineTitle();
      syncSortTabs();
      renderSkillGrid(state.skillsPageItems, false);
      syncVerifiedBtn();
      const titleParts = [];
      if (state.category) titleParts.push(catByKey(state.category).label);
      if (state.platform) titleParts.push(PLATFORM_META[state.platform]?.short || state.platform + " 推荐");
      $("feedInlineTitle").textContent = titleParts.length ? titleParts.join(" · ") : "全部技能";
      $("feedEyebrowText").textContent = `共 ${data.total} 个`;
      syncUrl();
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.skillsSeq || state.searchMode) return;
      $("emptyState").classList.add("hidden");
      if (state.skillsPageItems.length) {
        renderSkillGrid(state.skillsPageItems, false);
        $("cardGrid").insertAdjacentHTML("afterbegin", failBoxHtml(`${e.message}（已保留上次结果）`, "listRetryBtn"));
      } else {
        $("cardGrid").innerHTML = failBoxHtml(e.message, "listRetryBtn");
      }
      $("listRetryBtn").onclick = () => loadSkills();
      announce("技能列表加载失败，可点击重新加载");
    }
  }

  function updateInlineTitle() {
    if (state.searchMode) {
      $("feedInlineTitle").textContent = state.searchPending ? "需求检索中" : `需求检索结果 ${state.searchTotal}`;
      if ($("resultSearchInput") && document.activeElement !== $("resultSearchInput")) $("resultSearchInput").value = state.searchQuery;
      $("feedEyebrowText").textContent = "";
    } else {
      if (!state.category && !state.platform && !state.runtime) $("feedInlineTitle").textContent = "全部技能";
      $("feedEyebrowText").textContent = state.skillsTotal ? `共 ${state.skillsTotal} 个` : "";
    }
    syncPageChrome();
  }

  async function runNaturalSearch(query, { ai = false, keepFilters = false } = {}) {
    const q = String(query || "").trim();
    if (!q) return;
    const seq = ++state.searchSeq;
    state.skillsSeq++;
    if (state.skillsAbort) state.skillsAbort.abort();
    state.searchPageSeq++;
    if (state.searchPageAbort) state.searchPageAbort.abort();
    if (state.searchAbort) state.searchAbort.abort();
    const ac = new AbortController();
    state.searchAbort = ac;

    switchView("skills");
    state.searchMode = true;
    state.searchQuery = q;
    state.searchPending = true;
    if (!keepFilters) resetSearchFilters();
    state.refRevealed = false;
    $("searchTierNotice")?.classList.add("hidden");
    $("searchExtraRow")?.classList.add("hidden");
    $("feedInlineTitle").textContent = "需求检索中";
    syncPageChrome();
    $("searchBanner").classList.remove("hidden");
    $("searchFilterPanel").classList.add("hidden");
    $("sbModeBadge").textContent = ai ? "AI 深度精排中" : "本地检索中";
    $("sbMeta").innerHTML = ai ? "<span>正在使用模型对候选做语义盲评…</span>" : "<span>正在匹配本地技能库…</span>";
    const keepPrevItems = ai && state.searchItems.length > 0;
    if (!keepPrevItems) {
      renderSkillSkeletons();
    }
    $("emptyState").classList.add("hidden");
    const btn = $("aiSearchBtn");
    const aiBtn = $("sbAiRerankBtn");
    btn.classList.add("loading");
    btn.textContent = ai ? "精排中" : "检索中";
    aiBtn.disabled = true;
    updateInlineTitle();
    syncSortTabs();
    syncVerifiedBtn();
    syncUrl();
    announce(ai ? "正在使用 AI 深度精排检索" : "正在进行本地零 Token 检索");

    try {
      const res = await api("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q, ai, filters: searchFilters() }),
        signal: ac.signal,
      });
      rememberEventTokens(res.eventTokens);
      if (seq !== state.searchSeq || q !== state.searchQuery) return;
      saveRecentSearch(q);
      state.searchMeta = res;
      state.searchItems = res.items || [];
      state.referenceItems = res.referenceItems || [];
      state.searchTotal = res.total ?? state.searchItems.length;
      state.searchFacets = res.facets || null;
      state.searchPool = state.searchItems;
      for (const s of state.searchItems) if (s.scores) state.scoreCache[s.id] = s.scores;
      paintSearchMeta(res);
      renderSearchFilterPanel();
      renderActiveFilterBar();
      syncSortTabs();
      syncVerifiedBtn();
      state.searchPending = false;
      updateInlineTitle();
      paintSearchResults(state.searchItems, res.bridgeItems);
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.searchSeq) return;
      state.searchPending = false;
      if (ai && state.searchItems.length) {
        $("sbMeta").innerHTML = `<span>AI 精排未完成（${esc(e.message)}），已保留本地检索结果。</span>`;
        paintSearchResults(state.searchItems, []);
        announce("AI 精排未完成，已保留本地检索结果");
      } else {
        const prevItems = state.searchMeta && state.searchMeta.queryInfo ? (state.searchItems || []) : [];
        $("sbModeBadge").textContent = "检索未完成";
        $("sbMeta").innerHTML = `<span>检索失败：${esc(e.message)}</span> <button type="button" class="inline-retry-btn" id="sbRetrySearchBtn">重试检索</button>`;
        $("sbRetrySearchBtn").onclick = () => runNaturalSearch(state.searchQuery, { ai, keepFilters: true });
        renderSearchFilterPanel();
        renderActiveFilterBar();
        updateInlineTitle();
        $("emptyState").classList.add("hidden");
        $("searchTierNotice")?.classList.add("hidden");
        if (prevItems.length) {
          renderSkillGrid(prevItems, true, false);
          $("cardGrid").insertAdjacentHTML("afterbegin", failBoxHtml(`检索未完成（${e.message}），下方为上次结果`, "searchRetryInlineBtn"));
        } else {
          $("cardGrid").innerHTML = failBoxHtml(e.message, "searchRetryInlineBtn");
          $("skillsLoadMoreWrap").classList.add("hidden");
          $("searchExtraRow").classList.add("hidden");
        }
        $("searchRetryInlineBtn").onclick = () => runNaturalSearch(state.searchQuery, { ai, keepFilters: true });
        $("feedInlineTitle").textContent = "检索未完成";
        $("feedEyebrowText").textContent = "";
        announce("检索未完成，请点击重试检索");
      }
    } finally {
      if (seq === state.searchSeq) {
        btn.classList.remove("loading");
        btn.textContent = "搜索";
        aiBtn.disabled = false;
      }
    }
  }

  async function openSkillDetail(id, { pushUrl = true, position = null, fromCard = false } = {}) {
    id = String(id || "").trim();
    if (!id) return;
    if (!state.detailId) {
      state.listReturnUrl = buildListReturnUrl();
      state.listLastFocus = document.activeElement;
      state.listScrollY = window.scrollY;
    }
    if (fromCard) {
      trackEvent("result_click", { skillId: id, position, page: "list" });
    }
    state.detailId = id;
    state.detailClient = state.detailClient || "claude-code";
    switchView("detail", { skipUrl: true });
    if (pushUrl) {
      history.pushState({}, "", "/skill/" + encodeURIComponent(id));
    }

    const seq = ++state.detailSeq;
    if (state.detailAbort) state.detailAbort.abort();
    const ac = new AbortController();
    state.detailAbort = ac;

    const root = $("detailPageRoot");
    const cached = state.detailCache.get(id);
    if (cached && Date.now() - (cached.at || 0) < 60_000) {
      paintDetailData(cached.data);
      trackEvent("detail_open", { skillId: id, page: "detail" });
      return;
    }
    renderDetailSkeleton(root);

    try {
      const data = await api("/api/skills/" + encodeURIComponent(id), { signal: ac.signal });
      rememberEventTokens(data.eventTokens);
      if (seq !== state.detailSeq || state.detailId !== id) return;
      state.detailCache.set(id, { data, at: Date.now() });
      paintDetailData(data);
      trackEvent("detail_open", { skillId: id, page: "detail" });
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.detailSeq) return;
      renderDetailError(root, e.status === 404 ? "该 Skill 不存在、已合并到其他主条目或已被下架。" : e.message, { missing: e.status === 404 });
      $("detailNotFoundBackBtn")?.focus();
    }
  }

  function paintDetailData(data) {
    const s = data.skill;
    state.detailData = data;
    resetCanonical();
    const fullTitle = `${s.name} · skills.catch`;
    const desc = String(s.summary || s.repoDesc || s.name || "").slice(0, 155);
    document.title = fullTitle;
    const link = $("canonicalLink");
    if (link) link.href = `${location.origin}/skill/${encodeURIComponent(s.id)}`;
    const headTags = [
      { attr: 'name="description"', key: "description", value: desc },
      { attr: 'property="og:type"', key: "og:type", value: "website" },
      { attr: 'property="og:title"', key: "og:title", value: fullTitle },
      { attr: 'property="og:description"', key: "og:description", value: desc },
      { attr: 'property="og:url"', key: "og:url", value: location.origin + "/skill/" + encodeURIComponent(s.id) },
      { attr: 'name="twitter:title"', key: "twitter:title", value: fullTitle },
      { attr: 'name="twitter:description"', key: "twitter:description", value: desc },
    ];
    for (const t of headTags) {
      upsertHeadMeta(t.key.startsWith("og:") ? "property" : "name", t.key, t.value);
    }
    renderDetailView($("detailPageRoot"), data, {
      clientId: state.detailClient,
      categoryLabel: catByKey(s.category).label,
      upvoted: state.upvoted,
      saved: state.saved,
    }, {
      onBack: () => closeDetailView(),
      onCopy: (t, label) => copyText(t, label),
      onToast: (m) => showToast(m),
      onTrack: (ev, extra) => trackEvent(ev, extra),
      onSearch: (q) => {
        closeDetailView({ pushUrl: false });
        $("topSearchInput").value = q;
        runNaturalSearch(q);
      },
      onOpenSkill: (nextId) => openSkillDetail(nextId, { pushUrl: true, fromCard: false }),
      onReport: (skillId, kind, presetDetail, opts = {}) => reportModal.open({ skillId, skillName: state.detailData?.skill?.name || skillId, kind, presetDetail, installFail: !!opts.installFail }),
    });
  }

  async function closeDetailView({ pushUrl = true, targetUrl = null } = {}) {
    state.detailSeq++;
    if (state.detailAbort) state.detailAbort.abort();
    state.detailId = null;
    state.detailData = null;
    resetCanonical();
    const dest = targetUrl || state.listReturnUrl || "/";
    if (pushUrl) history.pushState({}, "", dest);
    readUrlState();
    renderSidebar();
    renderActiveFilterBar();
    syncSortTabs();
    switchView(state.view, { skipUrl: true });
    window.scrollTo({ top: state.listScrollY || 0, behavior: "instant" });
    if (state.listLastFocus && document.contains(state.listLastFocus)) {
      try { state.listLastFocus.focus({ preventScroll: true }); } catch {}
    } else {
      document.querySelector("#mainNav .seg-btn.active")?.focus({ preventScroll: true });
    }
  }

  window.addEventListener("sc:detail-back", () => closeDetailView());

  async function copyText(text, label = "内容") {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制${label}：` + (text.length > 34 ? text.slice(0, 34) + "…" : text));
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("已复制" + label);
    }
  }

  function switchView(view, { fromSidebar = false, skipUrl = false } = {}) {
    state.view = view;
    const isDetail = view === "detail";
    document.body.classList.toggle("detail-mode", isDetail);
    if (!fromSidebar) setMobileFiltersOpen(false);
    setNavMenuOpen(false);
    const navKey = isDetail ? "skills" : view;
    document.querySelectorAll("#mainNav .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === navKey));
    document.querySelectorAll("#navMenuPop .nav-menu-item").forEach((b) => b.classList.toggle("active", b.dataset.mview === navKey));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
    syncPageChrome();
    if (view === "posts") loadPosts(true);
    if (view === "sources") {
      renderSourcesView();
      const lowerEl = document.querySelector("#view-sources .sources-lower");
      if (lowerEl) lowerEl.style.display = state.adminEnabled ? "" : "none";
      const qlEl = $("reportQueuePanel");
      if (qlEl && !state.adminEnabled) qlEl.innerHTML = "";
    }
    if (!skipUrl) syncUrl();
  }

  function renderPostsGrid() {
    const list = $("postList");
    if (!list) return;
    const cols = state.postsCols || 3;
    list.innerHTML = state.postsCache.map((p, i) => {
      const rowStart = Math.floor(i / cols) * 6 + 1;
      return postCardHtml(p, state.postExpanded).replace('class="post-item"', `class="post-item" style="grid-row:${rowStart} / span 6;grid-column:${(i % cols) + 1}"`);
    }).join("");
  }

  function syncPostsColumns() {
    const list = $("postList");
    if (!list) return;
    const cols = list.clientWidth > 1100 ? 3 : (list.clientWidth > 680 ? 2 : 1);
    if (state.postsCols !== cols) {
      state.postsCols = cols;
      if (state.postsLoading && !state.postsCache.length) renderPostSkeletons();
      else renderPostsGrid();
    }
  }

  const POST_SORTS = [
    { key: "default", label: "综合推荐" },
    { key: "hot", label: "赞 / Star 最多" },
    { key: "comments", label: "评论最多" },
    { key: "recent", label: "最新发布" },
    { key: "skills", label: "提炼技能最多" },
  ];
  const POST_TIMES = [
    { key: "", label: "全部时间" },
    { key: "7d", label: "近 7 天" },
    { key: "30d", label: "近 30 天" },
  ];

  function postsFilterIsDefault() {
    return !state.postsPlatform && state.postsLinkedOnly && state.postsSort === "default" && !state.postsTime && !state.postsQuery;
  }

  function resetPostsFilters() {
    clearTimeout(state.postsKwTimer);
    state.postsPlatform = "";
    state.postsLinkedOnly = true;
    state.postsSort = "default";
    state.postsTime = "";
    state.postsQuery = "";
    state.postsQueryDraft = "";
    if ($("postsQInput")) $("postsQInput").value = "";
  }

  function renderPostsFilterControls() {
    const bar = $("postPlatformBar");
    if (bar) {
      const postCounts = state.stats?.postPlatforms || {};
      const seenPlats = new Set(Object.entries(postCounts).filter(([, c]) => c > 0).map(([k]) => k));
      const platEntries = Object.entries(PLATFORM_META).map(([k, v]) => ({ key: k, label: v.label, count: postCounts[k] || 0 }));
      for (const src of state.sourceOverview?.sources || []) {
        const pk = src.platform || src.key;
        if (!PLATFORM_META[pk] && (postCounts[pk] > 0 || seenPlats.has(pk))) {
          platEntries.push({ key: pk, label: src.label, count: postCounts[pk] || src.totalPosts || 0 });
          seenPlats.add(pk);
        }
      }
      const activeEntries = platEntries.filter((p) => p.count > 0 || state.postsPlatform === p.key || postCounts[p.key] === undefined && !Object.keys(postCounts).length);
      bar.innerHTML = [{ key: "", label: "全部平台" }, ...activeEntries]
        .map((p) => `<button type="button" class="chip-filter ${state.postsPlatform === p.key ? "active" : ""}" data-p="${p.key}" aria-pressed="${state.postsPlatform === p.key}">${esc(p.label)}${p.count ? ` ${p.count}` : ""}</button>`).join("");
    }
    const sortTabs = $("postsSortTabs");
    if (sortTabs) {
      sortTabs.innerHTML = POST_SORTS.map((s) =>
        `<button type="button" class="sort-btn ${state.postsSort === s.key ? "active" : ""}" data-psort="${s.key}" aria-pressed="${state.postsSort === s.key}">${esc(s.label)}</button>`
      ).join("");
    }
    const timeTabs = $("postsTimeTabs");
    if (timeTabs) {
      timeTabs.innerHTML = POST_TIMES.map((t) =>
        `<button type="button" class="chip-filter ${state.postsTime === t.key ? "active" : ""}" data-ptime="${t.key}" aria-pressed="${state.postsTime === t.key}">${esc(t.label)}</button>`
      ).join("");
    }
    const linkedBtn = $("postLinkedBtn");
    if (linkedBtn) {
      linkedBtn.classList.toggle("active", state.postsLinkedOnly);
      linkedBtn.setAttribute("aria-pressed", String(state.postsLinkedOnly));
    }
    $("postsResetBtn")?.classList.toggle("hidden", postsFilterIsDefault());
    $("postsQClear")?.classList.toggle("hidden", !state.postsQueryDraft);
  }

  function bindPostsControls() {
    const bar = $("postPlatformBar");
    if (bar && !bar.dataset.delegated) {
      bar.dataset.delegated = "1";
      bar.addEventListener("click", (e) => {
        const b = e.target.closest("button[data-p]");
        if (!b) return;
        if (state.postsPlatform === b.dataset.p) return;
        state.postsPlatform = b.dataset.p;
        loadPosts(true);
        syncUrl();
      });
    }
    $("postsSortTabs")?.addEventListener("click", (e) => {
      const b = e.target.closest("[data-psort]");
      if (!b || state.postsSort === b.dataset.psort) return;
      state.postsSort = b.dataset.psort;
      loadPosts(true);
      syncUrl();
    });
    $("postsTimeTabs")?.addEventListener("click", (e) => {
      const b = e.target.closest("[data-ptime]");
      if (!b || state.postsTime === b.dataset.ptime) return;
      state.postsTime = b.dataset.ptime;
      loadPosts(true);
      syncUrl();
    });
    $("postLinkedBtn")?.addEventListener("click", () => {
      state.postsLinkedOnly = !state.postsLinkedOnly;
      loadPosts(true);
      syncUrl();
    });
    const onReset = () => {
      resetPostsFilters();
      loadPosts(true);
      syncUrl();
    };
    $("postsResetBtn")?.addEventListener("click", onReset);
    $("postsEmptyResetBtn")?.addEventListener("click", onReset);
    $("postsQClear")?.addEventListener("click", () => {
      clearTimeout(state.postsKwTimer);
      state.postsQueryDraft = "";
      state.postsQuery = "";
      $("postsQInput").value = "";
      $("postsQClear").classList.add("hidden");
      loadPosts(true);
      syncUrl();
    });
    $("postsQInput")?.addEventListener("input", (e) => {
      state.postsQueryDraft = e.target.value;
      $("postsQClear").classList.toggle("hidden", !state.postsQueryDraft);
      clearTimeout(state.postsKwTimer);
      state.postsKwTimer = setTimeout(() => {
        const next = state.postsQueryDraft.trim().slice(0, 60);
        if (next === state.postsQuery) return;
        state.postsQuery = next;
        loadPosts(true);
        syncUrl();
      }, 250);
    });
    $("postsQForm")?.addEventListener("submit", (e) => {
      e.preventDefault();
      clearTimeout(state.postsKwTimer);
      const next = state.postsQueryDraft.trim().slice(0, 60);
      if (next === state.postsQuery) return;
      state.postsQuery = next;
      loadPosts(true);
      syncUrl();
    });
    const iconEl = $("postsQIcon");
    if (iconEl && !iconEl.innerHTML) iconEl.innerHTML = icon("search", 15);

    const spvClose = $("sourcePreviewCloseBtn");
    if (spvClose && !spvClose.innerHTML) spvClose.innerHTML = icon("close", 14);
    const rClose = $("repoSkillsCloseBtn");
    if (rClose && !rClose.innerHTML) rClose.innerHTML = icon("close", 14);
    const rBackdrop = $("repoSkillsBackdrop");
    if (rBackdrop && !rBackdrop.dataset.bound) {
      rBackdrop.dataset.bound = "1";
      const closeRepoModal = () => rBackdrop.classList.add("hidden");
      rClose?.addEventListener("click", closeRepoModal);
      rBackdrop.addEventListener("click", (e) => { if (e.target === rBackdrop) closeRepoModal(); });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !rBackdrop.classList.contains("hidden")) closeRepoModal(); });
      $("repoSkillsBody")?.addEventListener("click", (e) => {
        const item = e.target.closest("[data-rs-open]");
        if (!item) return;
        closeRepoModal();
        openSkillDetail(item.dataset.rsOpen, { pushUrl: true });
      });
    }
  }

  async function openRepoSkillsModal(repo) {
    const backdrop = $("repoSkillsBackdrop");
    const body = $("repoSkillsBody");
    const title = $("repoSkillsTitle");
    if (!backdrop || !body) return;
    title.textContent = `${repo} · 仓库内已收录技能`;
    body.innerHTML = `<div class="spv-loading">${icon("refresh", 16)} 正在加载该仓库技能…</div>`;
    backdrop.classList.remove("hidden");
    try {
      const res = await api(`/api/skills?repo=${encodeURIComponent(repo)}&limit=60&sort=stars`);
      const items = res.items || [];
      body.innerHTML = `<div class="spv-meta"><span>共收录 ${res.total ?? items.length} 个具体技能</span><a class="inline-link" href="https://github.com/${esc(repo)}" target="_blank" rel="noopener noreferrer">打开 GitHub 仓库 ${icon("arrow-up-right", 11)}</a></div>` + (items.length
        ? `<div class="rs-list">${items.map((s) => `<button type="button" class="rs-row" data-rs-open="${esc(s.id)}">
            <div class="rs-main"><b>${esc(s.name)}</b><span class="rs-cat">${esc(s.categoryLabel || s.category || "")}</span></div>
            <p class="rs-sum">${esc((s.summary || "").slice(0, 110))}</p>
          </button>`).join("")}</div>`
        : `<div class="spv-empty">该仓库的技能正在整理中，暂未收录可展示的具体技能。</div>`);
    } catch (e) {
      body.innerHTML = `<div class="spv-error">加载失败：${esc(e.message)}</div>`;
    }
  }

  async function loadPosts(reset = false) {
    bindPostsControls();
    renderPostsFilterControls();
    if (reset) {
      state.postsOffset = 0;
      state.postsCache = [];
      state.postExpanded = new Set();
    }
    state.postsLoading = true;
    $("postsEmptyState").classList.add("hidden");
    const listEl = $("postList");
    if (listEl && !listEl.dataset.delegated) {
      listEl.dataset.delegated = "1";
      listEl.addEventListener("click", (e) => {
        const repoBtn = e.target.closest("[data-pi-repo]");
        if (repoBtn) {
          e.preventDefault();
          e.stopPropagation();
          openRepoSkillsModal(repoBtn.dataset.piRepo);
          return;
        }
        const btn = e.target.closest("[data-pi-toggle]");
        if (!btn) return;
        e.preventDefault();
        e.stopPropagation();
        const key = `${btn.dataset.piId}:${btn.dataset.piToggle}`;
        if (state.postExpanded.has(key)) state.postExpanded.delete(key);
        else state.postExpanded.add(key);
        renderPostsGrid();
      });
      let rzTimer = null;
      window.addEventListener("resize", () => {
        clearTimeout(rzTimer);
        rzTimer = setTimeout(() => { if ($("view-posts")?.classList.contains("active")) syncPostsColumns(); }, 120);
      });
    }

    const seq = ++state.postsSeq;
    if (state.postsAbort) state.postsAbort.abort();
    const ac = new AbortController();
    state.postsAbort = ac;
    const params = new URLSearchParams({ limit: "24", offset: String(state.postsOffset) });
    if (state.postsPlatform) params.set("platform", state.postsPlatform);
    if (state.postsLinkedOnly) params.set("linked", "1");
    if (state.postsSort !== "default") params.set("sort", state.postsSort);
    if (state.postsTime) params.set("time", state.postsTime);
    if (state.postsQuery) params.set("q", state.postsQuery);
    const showSkeleton = reset && state.postsCache.length === 0;
    if (showSkeleton) {
      renderPostSkeletons();
      $("postsMoreBtn").style.display = "none";
      $("postsTotalLabel").textContent = "加载中…";
    }
    try {
      const data = await api("/api/posts?" + params.toString(), { signal: ac.signal });
      if (seq !== state.postsSeq || ac.signal.aborted) return;
      const seen = new Set(reset ? [] : state.postsCache.map((x) => x.id));
      const incoming = (data.items || []).filter((x) => !seen.has(x.id));
      state.postsCache = reset ? incoming : [...state.postsCache, ...incoming];
      state.postsOffset += data.items.length;
      state.postsTotal = data.total || 0;
      state.postsLoading = false;
      listEl.removeAttribute("aria-busy");
      $("postsEmptyState").classList.toggle("hidden", state.postsCache.length > 0);
      $("postsTotalLabel").textContent = `共 ${data.total} 篇帖子 · 当前显示 ${state.postsCache.length}`;
      const metricLabel = postsFilterIsDefault() || (state.postsLinkedOnly && !state.postsPlatform && !state.postsTime && !state.postsQuery && state.postsSort === "default") ? "篇已关联帖子" : "篇符合条件";
      $("postsInlineMetrics").innerHTML = `<span class="fm-item"><span class="fm-num">${data.total}</span> ${metricLabel}</span>`;
      $("postsMoreBtn").style.display = !state.postsCache.length || state.postsCache.length >= data.total ? "none" : "";
      syncPostsColumns();
      renderPostsGrid();
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.postsSeq) return;
      state.postsLoading = false;
      listEl.removeAttribute("aria-busy");
      if (state.postsCache.length) {
        renderPostsGrid();
        listEl.insertAdjacentHTML("afterbegin", failBoxHtml(`${e.message}（已保留上次结果）`, "postsRetryBtn"));
      } else {
        listEl.innerHTML = failBoxHtml(e.message, "postsRetryBtn");
      }
      $("postsRetryBtn").onclick = () => loadPosts(true);
      $("postsMoreBtn").style.display = state.postsCache.length && state.postsCache.length < state.postsTotal ? "" : "none";
      showToast("加载帖子失败：" + e.message);
    }
  }

  function renderSourcesView() {
    const s = state.stats;
    const ov = state.sourceOverview;
    const srcs = ov?.sources || srcPlaceholderSources();
    if (!state.adminEnabled && $("sourceRunLabel")) $("sourceRunLabel").textContent = ov?.cron ? `定时任务 ${ov.cron} 自动更新` : "定时任务自动更新";
    const runbar = document.querySelector(".source-runbar");
    if (runbar) runbar.style.display = state.adminEnabled ? "" : "none";
    fillSourcesSummary(srcs, s, ov);
    getSourceManager().then((m) => m?.render(ov)).catch(() => {});
    renderSourcesPanels();
  }

  function paintCoverageStrip(b) {
    const covEl = $("coverageStrip");
    if (!covEl || !b) return;
    const ov2 = b.sourceOverview || state.sourceOverview || {};
    const isAdm = !!b.adminEnabled;
    const bk = b.backlog || ov2.backlog || state.backlog || {};
    const lr = b.lastRun;
    const lStats = lr?.stats || {};
    const covBits = [
      `<span><b>调度</b> ${ov2.cron ? esc(ov2.cron) : "-"} · 下次 ${fmtDateTime(ov2.nextRunAt)}</span>`,
      lr ? `<span><b>最近批次</b> ${lr.status === "ok" ? "已完成" : esc(lr.status)} · ${fmtDateTime(lr.finishedAt || lr.startedAt)}</span>` : "<span><b>最近批次</b> 暂无</span>",
      `<span><b>数据更新</b> ${fmtDateTime(ov2.dataUpdatedAt)}</span>`,
      ...(isAdm ? [
        `<span title="退避中：仓库 ${bk.pendingRepoRetryWait || 0}，技能 ${bk.pendingSkillRetryWait || 0}"><b>覆盖 / 队列</b> ${lStats.partialCoverage ? "部分覆盖" : "完整"} · 待办 ${bk.totalBacklog || 0}</span>`,
      ] : [
      `<span><b>覆盖信源</b> ${(ov2.sources || []).filter((x) => x.totalPosts > 0).length}/${(ov2.sources || []).length || 11}</span>`,
      ]),
    ];
    covEl.innerHTML = covBits.map((h) => `<div class="cov-item">${h}</div>`).join("");
  }

  function applyAdminSourceBoot(b) {
    state.sourceOverview = b.sourceOverview || state.sourceOverview;
    state.apiPerf = b.apiPerf || state.apiPerf || null;
    state.lastRunPublic = b.lastRun || null;
    state.adminBoot = b;
    paintCoverageStrip(b);
    const lowerEl = document.querySelector("#view-sources .sources-lower");
    if (lowerEl) lowerEl.style.display = b.adminEnabled ? "" : "none";
    getSourceManager().then((m) => m?.render(state.sourceOverview)).catch(() => {});
    if (!b.adminEnabled) return;
    fillSourcesSummary(state.sourceOverview?.sources || srcPlaceholderSources(), state.stats, state.sourceOverview);
    const runs = b.recentRuns || [];
    if ($("runsTableBody")) {
      $("runsTableBody").innerHTML = runs.map((r) => {
        const sec = r.finishedAt ? Math.max(1, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000)) : null;
        const dur = r.status === "ok" && sec != null ? (sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec} 秒`) : (r.status === "running" ? "进行中" : "-");
        const sm = RUN_STATUS_META[r.status] || { label: r.status, cls: "muted" };
        const st = r.stats || {};
        const covTxt = st.partialCoverage ? `<span title="剩余 ${st.backlogRemaining || 0} 项" style="color:#9a6b25">部分覆盖</span>` : (r.status === "ok" ? "完整" : "-");
        return `<tr><td>#${r.id}</td><td>${new Date(r.startedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</td><td>${dur}</td><td><span class="run-badge ${sm.cls}">${sm.label}</span></td><td>${covTxt}</td><td>${st.postsFetched ?? "-"}</td><td>${st.skillsAnalyzed ?? "-"}</td><td>${st.totalSkills || "-"}</td></tr>`;
      }).join("") || `<tr><td colspan="8" style="color:var(--muted);padding:10px 12px">暂无已发布批次记录</td></tr>`;
    }
    syncRunsScrollHint();
    const lastLogs = runs[0]?.log || [];
    if ($("sourceLogBox") && !$("sourceLogBox").dataset.filled) {
      $("sourceLogBox").dataset.filled = "1";
      $("sourceLogBox").innerHTML = lastLogs.length
        ? lastLogs.map((t) => `<div class="log-line">${esc(typeof t === "string" ? t : (t.text || ""))}</div>`).join("")
        : `<div class="log-line" style="color:var(--muted)">最近批次暂无运行日志</div>`;
    }
  }

  function publicDataForSources() {
    return {
      sources: state.sourceOverview?.sources || srcPlaceholderSources(),
      stats: state.stats,
      categories: state.categories,
      schedule: state.schedule,
      lastRun: state.lastRunPublic,
    };
  }

  async function renderSourcesPanels() {
    if (!state.adminEnabled) {
      loadSourcesAdminModule()
        .then(({ renderHealthAndQueue }) => renderHealthAndQueue({
          api, adminPost, adminEnabled: false, showToast,
          onOpenSkill: (id) => openSkillDetail(id, { pushUrl: true }),
          publicData: publicDataForSources(),
        }))
        .catch(() => {});
      return;
    }
    if (state.sourcePanelsLoading) return state.sourcePanelsLoading;
    state.sourcePanelsLoading = (async () => {
      try {
        const [{ renderHealthAndQueue }] = await Promise.all([loadSourcesAdminModule(), getSourceManager()]);
        await refreshBootstrap();
        if (!state.adminEnabled) return;
        const st = await api("/api/crawl/status");
        const bk = state.backlog || {};
        const queueText = bk.totalBacklog > 0 ? `队列待续跑 ${bk.totalBacklog} 项` : "";
        const l = st.running ? (st.stageLabel || "正在抓取") : (st.stage === "done" ? "最近批次已完成" : (st.stageLabel || "定时任务自动执行"));
        $("sourceRunLabel").textContent = queueText ? `${l} · ${queueText}` : l;
        $("sourceRunBtn").textContent = st.running ? "正在抓取…" : "立即抓取";
        $("sourceRunBtn").disabled = st.running;
        const logHtml = (st.logs || []).map((lg) => `<div class="log-line"><span class="log-time">${String(lg.time || "").slice(11, 19)}</span>${esc(lg.text)}</div>`).join("");
        if (logHtml) {
          $("sourceLogBox").innerHTML = logHtml;
          $("sourceLogBox").dataset.filled = "1";
          $("sourceLogBox").scrollTop = st.running ? $("sourceLogBox").scrollHeight : 0;
        }
        renderHealthAndQueue({
          api, adminPost, adminEnabled: true, showToast, apiPerf: state.apiPerf,
          semanticStatus: state.semanticStatus, searchHistoryStats: state.searchHistoryStats,
          onOpenSkill: (id) => openSkillDetail(id, { pushUrl: true }),
        });
      } catch {} finally {
        state.sourcePanelsLoading = null;
      }
    })();
    return state.sourcePanelsLoading;
  }

  function srcPlaceholderSources() {
    return Object.entries(PLATFORM_META).map(([key, m]) => ({ key, label: m.label, participation: key === "devto" || key === "juejin" ? "hot_signal" : "editorial" }));
  }

  function fillSourcesSummary(srcs, s, ov) {
    const bSkill = s.byPlatform || {};
    const shortName = (src) => src.key === "github" ? "GitHub" : (src.key === "x" ? "X (Twitter)" : src.label);
    const cells = srcs.map((src) => {
      const failing = (src.consecutiveFailures || 0) > 0;
      const isHot = src.participation === "hot_signal";
      const stateLabel = !src.enabled ? "已停用" : (failing ? `失败 ${src.consecutiveFailures}` : (src.totalPosts ? "正常" : "待采集"));
      const stateCls = !src.enabled ? "" : (failing ? "error" : (src.totalPosts ? "ok" : ""));
      const mark = PLATFORM_META[src.platform || src.key]?.mark || (src.label || "S").slice(0, 2).toUpperCase();
      const nextText = !src.enabled ? "手动停用" : (src.nextRetryAt ? `退避至 ${fmtDateTime(src.nextRetryAt)}` : `下次 ${fmtDateTime(src.nextRunAt)}`);
      return `<div class="src-cell ${failing ? "has-err" : ""}" title="${esc(failing && src.lastError ? src.lastError : `${src.label} · ${isHot ? "热度信号源" : "主推荐源"}`)}">
        <div class="src-cell-top">
          <div class="src-name"><span class="platform-mark ${esc(src.platform || src.key)}">${esc(mark)}</span><span class="src-name-text" title="${esc(src.label)}">${esc(shortName(src))}</span></div>
          <span class="src-state ${stateCls}">${stateLabel}</span>
        </div>
        <div class="src-nums"><span>帖 <b>${src.totalPosts ?? 0}</b></span><span>点名 <b>${src.skillsLinked ?? bSkill[src.key]?.skills ?? 0}</b></span>${src.reposLinked ? `<span>整仓 <b>${src.reposLinked}</b></span>` : ""}<span class="src-role-tag ${isHot ? "hot" : ""}">${isHot ? "热度信号" : "主推荐"}</span></div>
        <div class="src-detail-line">${esc(nextText)}${src.intervalMinutes ? `&nbsp;·&nbsp;${src.intervalMinutes}&nbsp;分` : ""}</div>
      </div>`;
    });
    while (cells.length % 4 !== 0) {
      cells.push(`<div class="src-cell src-cell-note">
        <div class="src-cell-top"><div class="src-name">收录汇总</div><span class="src-state ok">去重后</span></div>
        <div class="src-nums"><span>技能 <b>${s.skills || 0}</b></span><span>关系 <b>${s.mentions || 0}</b></span></div>
        <div class="src-detail-line">${srcs.filter((x) => x.enabled !== false).length} 个信源启用中</div>
      </div>`);
    }
    $("sourceSummaryGrid").innerHTML = cells.join("");
    $("sourceInlineMetrics").innerHTML = `<span class="fm-item"><span class="fm-num">${s.posts || 0}</span> 原始帖</span><span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 技能</span><span class="fm-item"><span class="fm-num">${s.mentions || 0}</span> 推荐关系</span>`;
    paintCoverageStrip(state.adminBoot || { adminEnabled: state.adminEnabled, sourceOverview: ov });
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
    if (!state.adminEnabled && $("crawlModalBackdrop").classList.contains("hidden")) return;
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
          <span style="font-family:var(--mono);font-size:14.4px;color:var(--muted)">${pct}%</span>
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
    const saved = readStorageText("sc_admin_token", true);
    if (saved) headers.authorization = "Bearer " + saved;
    try {
      return await api(url, { method: "POST", headers, body, admin: true });
    } catch (e) {
      if (/无权限/.test(e.message)) {
        const token = window.prompt("需要管理口令（ADMIN_TOKEN）才能执行抓取操作，请输入：");
        if (!token) throw e;
        writeStorageText("sc_admin_token", token.trim(), true);
        await refreshBootstrap().catch(() => {});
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
    if (state.refreshBootInflight) return state.refreshBootInflight;
    state.refreshBootInflight = (async () => {
      const b = await api("/api/bootstrap");
      applyBootstrap(b);
      return b;
    })().finally(() => { state.refreshBootInflight = null; });
    return state.refreshBootInflight;
  }

  function applyBootstrap(b) {
    state.categories = b.categories;
    state.stats = b.stats;
    state.modelConfigured = b.modelConfigured;
    state.schedule = b.schedule || null;
    state.sourceOverview = b.sourceOverview || null;
    state.adminEnabled = !!b.adminEnabled;
    state.llmBudget = b.llmBudget || null;
    state.backlog = b.backlog || b.sourceOverview?.backlog || null;
    state.apiPerf = b.apiPerf || null;
    state.semanticStatus = b.semanticStatus || null;
    state.searchHistoryStats = b.searchHistoryStats || null;
    state.lastRunPublic = b.lastRun || null;
    state.adminBoot = b;
    if (state.view === "sources" && $("view-sources").classList.contains("active")) {
      applyAdminSourceBoot(b);
    }
    for (const id of ["cmRunBtn", "cmStopBtn", "sideCrawlBtn", "sourceRunBtn"]) {
      const el = $(id);
      if (el) el.style.display = state.adminEnabled ? "" : "none";
    }
    const cmRun = $("cmRunBtn");
    if (cmRun) cmRun.style.display = state.adminEnabled ? "" : "none";
    if (!state.adminEnabled) {
      const openCrawl = $("openCrawlBtn");
      if (openCrawl) openCrawl.style.display = "none";
    }
    renderInlineMetrics();
    renderSidebar();
  }

  let reportModal = null;
  let sourcesAdminModulePromise = null;
  let sourceManagerPromise = null;
  function loadSourcesAdminModule() {
    if (!sourcesAdminModulePromise) sourcesAdminModulePromise = import("./js/sources-admin.mjs");
    return sourcesAdminModulePromise;
  }
  function getSourceManager() {
    if (!sourceManagerPromise) {
      sourceManagerPromise = import("./js/source-manager.mjs").then(({ createSourceManager }) => createSourceManager({
        adminPost,
        api,
        showToast,
        isAdmin: () => !!state.adminEnabled,
        onOverview: (ov) => {
          if (ov) {
            state.sourceOverview = ov;
            fillSourcesSummary(ov.sources || [], state.stats, ov);
            sourceManagerPromise?.then((m) => m?.render(ov)).catch(() => {});
            renderPostsFilterControls();
          } else {
            refreshBootstrap().then(() => { if (state.view === "sources") renderSourcesView(); }).catch(() => {});
          }
        },
      })).catch((err) => {
        sourceManagerPromise = null;
        throw err;
      });
    }
    return sourceManagerPromise;
  }

  async function init() {
    readUrlState();
    bindCardEvents();
    $("reportModalCloseBtn").innerHTML = icon("close", 16);
    if ($("sourcePreviewCloseBtn")) $("sourcePreviewCloseBtn").innerHTML = icon("close", 16);
    reportModal = createReportModal({
      api,
      showToast,
      track: trackEvent,
      onSubmitted: (skillId) => {
        state.detailCache.delete(skillId);
        if (state.detailId && state.detailData?.skill?.id) {
          api("/api/skills/" + encodeURIComponent(state.detailId)).then((d) => {
            state.detailCache.set(state.detailId, { data: d, at: Date.now() });
            if (state.detailId) paintDetailData(d);
          }).catch(() => {});
        }
      },
    });
    $("navToggleBtn").innerHTML = icon("menu", 18);
    $("brandIcon").innerHTML = icon("compass", 18);
    $("tsIcon").innerHTML = icon("search", 16);
    $("mobileFilterBtn").innerHTML = `${icon("filter", 13)}<span>筛选</span>`;
    $("mobileFilterBtn").onclick = () => {
      const open = !$("sidebarListWrap").classList.contains("mobile-open");
      setMobileFiltersOpen(open);
    };
    $("mobileFilterDoneBtn").onclick = () => {
      setMobileFiltersOpen(false);
      $("mobileFilterBtn")?.focus({ preventScroll: true });
    };
    $("mobileFilterBackdrop").onclick = () => setMobileFiltersOpen(false);
    window.addEventListener("resize", () => syncRunsScrollHint());
    $("categoryStrip").addEventListener("click", (e) => {
      const b = e.target.closest("[data-strip-cat]");
      if (!b) return;
      state.category = state.category === b.dataset.stripCat ? "" : b.dataset.stripCat;
      renderSidebar();
      renderActiveFilterBar();
      loadSkills();
      syncUrl();
    });
    const applyDrawerFilterChange = () => {
      renderSidebar();
      renderActiveFilterBar();
      if (state.searchMode) renderSearchResults(); else loadSkills();
      syncUrl();
    };
    $("sideVerifiedCheck").addEventListener("change", (e) => {
      state.listVerifiedOnly = e.target.checked;
      syncVerifiedBtn();
      applyDrawerFilterChange();
    });
    $("sideMinStars").addEventListener("change", (e) => {
      state.minStars = Number(e.target.value) || 0;
      applyDrawerFilterChange();
    });
    $("sideResetBtn").addEventListener("click", () => {
      resetSearchFilters();
      if (state.searchMode) renderSearchResults(); else loadSkills();
      syncUrl();
    });
    const topbarEl = document.querySelector(".topbar");
    if (topbarEl && window.ResizeObserver) {
      const applyTopbarH = () => document.documentElement.style.setProperty("--topbar-h", `${Math.round(topbarEl.getBoundingClientRect().height)}px`);
      new ResizeObserver(applyTopbarH).observe(topbarEl);
      applyTopbarH();
    }
    $("ghLinkBtn").innerHTML = icon("git-branch", 16);
    $("crawlBtnIcon").innerHTML = icon("clock", 14);
    $("cmIcon").innerHTML = icon("compass", 17);
    $("cmCloseBtn").innerHTML = icon("close", 16);
    $("emptyIcon").innerHTML = icon("search", 30);

    renderHotNeeds();

    $("brandHome").onclick = () => {
      if (state.detailId) {
        closeDetailView({ pushUrl: false, targetUrl: "/" }).then(() => {
          history.pushState({}, "", "/");
          readUrlState();
        });
      }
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
      b.onclick = () => {
        if (state.detailId) {
          const target = b.dataset.view === "skills" ? (state.listReturnUrl || "/") : `/?view=${b.dataset.view}`;
          closeDetailView({ pushUrl: true, targetUrl: target });
          return;
        }
        switchView(b.dataset.view);
      };
    });
    $("navToggleBtn").onclick = () => {
      const open = $("navMenuPop").classList.contains("hidden");
      setNavMenuOpen(open);
    };
    $("navMenuPop").addEventListener("click", (e) => {
      const item = e.target.closest("[data-mview]");
      if (!item) return;
      setNavMenuOpen(false);
      if (state.detailId) {
        closeDetailView({ pushUrl: true, targetUrl: item.dataset.mview === "skills" ? (state.listReturnUrl || "/") : `/?view=${item.dataset.mview}` });
        return;
      }
      switchView(item.dataset.mview);
    });
    document.addEventListener("click", (e) => {
      const path = e.composedPath?.() || [];
      const insidePath = (el) => el && (path.includes(el) || (e.target instanceof Node && el.contains(e.target)));
      if (!insidePath($("navMenuPop")) && !insidePath($("navToggleBtn"))) {
        setNavMenuOpen(false);
      }
      const side = $("sidebarListWrap");
      if (side?.classList.contains("mobile-open") && !insidePath(side) && !insidePath($("mobileFilterBtn"))) {
        setMobileFiltersOpen(false);
      }
    });
    $("sbAiRerankBtn").onclick = () => {
      if (state.searchQuery) runNaturalSearch(state.searchQuery, { ai: true, keepFilters: true });
    };
    if ($("sideAiRerankBtn")) $("sideAiRerankBtn").onclick = () => {
      setMobileFiltersOpen(false);
      if (state.searchQuery) runNaturalSearch(state.searchQuery, { ai: true, keepFilters: true });
    };
    $("skillsMoreBtn").onclick = () => loadSkills({ append: true });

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
    $("resultSearchGo").onclick = () => {
      const v = $("resultSearchInput").value.trim();
      if (v) runNaturalSearch(v, { keepFilters: true });
    };
    $("resultSearchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const v = $("resultSearchInput").value.trim();
        if (v) runNaturalSearch(v, { keepFilters: true });
      } else if (e.key === "Escape") {
        $("resultSearchInput").value = state.searchQuery;
        $("resultSearchInput").blur();
      }
    });
    $("tsKbd")?.addEventListener("click", () => $("topSearchInput").focus());

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (state.searchMode) {
          $("resultSearchInput").focus();
          $("resultSearchInput").select();
        } else {
          $("topSearchInput").focus();
          $("topSearchInput").select();
        }
      }
      if (e.key === "Escape") {
        if (reportModal?.handleKeydown(e)) return;
        if ($("sidebarListWrap")?.classList.contains("mobile-open")) {
          e.preventDefault();
          setMobileFiltersOpen(false);
          $("mobileFilterBtn")?.focus({ preventScroll: true });
        } else if (!$("navMenuPop").classList.contains("hidden")) {
          e.preventDefault();
          setNavMenuOpen(false);
          $("navToggleBtn")?.focus({ preventScroll: true });
        } else if (!$("crawlModalBackdrop").classList.contains("hidden")) closeCrawlModal();
        else if (state.detailId) closeDetailView();
      }
      if (e.key === "Tab" && reportModal?.isOpen()) {
        reportModal.handleKeydown(e);
      }
    });
    window.addEventListener("popstate", () => {
      const nextDetailId = location.pathname.match(/^\/skill\/([A-Za-z0-9_-]{1,80})\/?$/)?.[1] || null;
      if (nextDetailId) {
        openSkillDetail(decodeURIComponent(nextDetailId), { pushUrl: false });
        return;
      }
      if (state.detailId) {
        closeDetailView({ pushUrl: false });
        return;
      }
      readUrlState();
      renderSidebar();
      renderActiveFilterBar();
      syncSortTabs();
      switchView(state.view);
      if (state.searchMode && state.searchQuery) runNaturalSearch(state.searchQuery, { keepFilters: true });
      else if (state.view === "skills") loadSkills();
    });

    $("keywordFilterInput").addEventListener("input", (e) => {
      state.keyword = e.target.value.trim();
      if (state.searchMode) {
        renderSearchResults({ debounce: true });
        syncUrl();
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
    $("resetFiltersBtn").onclick = () => {
      if (state.searchMode) {
        resetSearchFilters();
        renderSearchResults();
        syncUrl();
      } else $("brandHome").click();
    };

    $("verifiedOnlyToggleBtn").onclick = () => {
      if (state.detailId) return;
      state.listVerifiedOnly = !state.listVerifiedOnly;
      syncVerifiedBtn();
      if (state.searchMode) {
        renderSearchResults();
      } else loadSkills();
      syncUrl();
    };
    $("openCrawlBtn").onclick = openCrawlModal;
    if ($("sideCrawlBtn")) $("sideCrawlBtn").onclick = triggerCrawl;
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
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushTrackEvents(true);
    });
    window.addEventListener("pagehide", () => flushTrackEvents(true));

    const isDetailStart = !!state.detailId;
    if ($("ssrDetail")?.dataset?.ssrMissing === "1" && isDetailStart) {
      switchView("detail", { skipUrl: true });
      renderDetailError($("detailPageRoot"), "该 Skill 不存在、已合并到其他主条目或已被下架。", { missing: true });
      $("ssrDetail")?.remove();
      try { await refreshBootstrap(); } catch {}
      return;
    }
    $("ssrDetail")?.remove();

    try {
      if (isDetailStart) {
        const startId = state.detailId;
        state.detailId = null;
        await Promise.all([
          refreshBootstrap().catch(() => {}),
          openSkillDetail(startId, { pushUrl: false }),
        ]);
        state.detailId = startId;
        loadSkills().catch(() => {});
      } else {
        await refreshBootstrap();
        renderSidebar();
        syncSortTabs();
        switchView(state.view, { skipUrl: false });
        if (state.searchMode && state.searchQuery) await runNaturalSearch(state.searchQuery, { keepFilters: true });
        else if (state.view === "skills") await loadSkills();
      }
      if (state.detailId) {
        switchView("detail", { skipUrl: true });
        if (!$("detailPageRoot").querySelector(".detail-wrap")) await openSkillDetail(state.detailId, { pushUrl: false });
      }
      renderSidebar();
      syncSortTabs();
      pollCrawlModal();
      setInterval(() => pollCrawlModal(), 8000);
    } catch (e) {
      showToast("初始化失败：" + e.message);
    }
  }

  init();
