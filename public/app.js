import {
  icon, esc, safeUrl, fmtDate, fmtDateTime, fmtNum,
  PLATFORM_META, RUNTIME_META, RUN_STATUS_META, HOT_NEEDS, FOCUSABLE,
} from "./js/common.mjs";
import { skillCardHtml as renderCardHtml, renderCapabilitySection } from "./js/render.mjs";

const skillCardHtml = (skill, idx, isSearch) => renderCardHtml(skill, idx, isSearch, {
  catByKey, upvoted: state.upvoted, saved: state.saved, sort: state.sort,
});

  const $ = (id) => document.getElementById(id);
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
    drawerLastFocus: null,
    schedule: null,
    sourceOverview: null,
  };

  function readUrlState() {
    const u = new URL(location.href);
    const p = u.searchParams;
    state.view = ["skills", "posts", "sources"].includes(p.get("view")) ? p.get("view") : "skills";
    state.category = p.get("cat") || "";
    state.platform = p.get("plat") || "";
    state.runtime = p.get("rt") || "";
    state.sort = p.get("sort") || "hot";
    state.keyword = p.get("kw") || "";
    state.safeDeps = p.get("safe") === "1";
    state.minStars = Math.max(0, Number(p.get("ms")) || 0);
    state.minScore = Math.max(0, Number(p.get("msc")) || 0);
    state.postsPlatform = p.get("pp") || "";
    state.searchQuery = p.get("q") || "";
    state.searchMode = !!state.searchQuery;
    $("keywordFilterInput").value = state.keyword;
    $("topSearchInput").value = state.searchQuery;
  }

  function syncUrl({ push = false } = {}) {
    const u = new URL(location.href);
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
    setOrDel("q", state.searchMode ? state.searchQuery : "");
    history[push ? "pushState" : "replaceState"]({}, "", u.pathname + (p.toString() ? "?" + p.toString() : ""));
  }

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
    const busy = $("sideStatusDot").classList.contains("busy");
    $("inlineMetrics").innerHTML = [
      `<span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 个已核验 Skill</span>`,
      `<span class="fm-item"><span class="fm-num">${s.mentions || 0}</span> 条推荐</span>`,
      busy ? `<span class="fm-item"><span class="fm-num">抓取中</span></span>` : "",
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
    const applySidebarChoice = (fn) => {
      fn();
      $("sidebarListWrap")?.classList.remove("mobile-open");
      $("mobileFilterBtn")?.setAttribute("aria-expanded", "false");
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
      state.searchItems = [];
      state.searchTotal = 0;
      state.searchFacets = null;
      state.searchMeta = null;
      state.searchPageSeq++;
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
        syncUrl();
      };
    });
    syncMobileFilterLabel();
  }

  function syncMobileFilterLabel() {
    const btn = $("mobileFilterBtn");
    if (!btn) return;
    const n = [state.category, state.platform, state.runtime, state.minStars, state.minScore, state.safeDeps].filter(Boolean).length;
    btn.innerHTML = `${icon("filter", 13)}<span>筛选${n ? ` · ${n}` : ""}</span>`;
  }

  function renderHotNeeds() {
    $("hotNeeds").innerHTML = HOT_NEEDS.map((h) => `<button class="hot-need" data-need="${esc(h)}">${esc(h)}</button>`).join("");
    $("hotNeeds").querySelectorAll("button").forEach((b) => {
      b.onclick = () => {
        $("topSearchInput").value = b.dataset.need;
        runNaturalSearch(b.dataset.need);
      };
    });
  }

  async function sendFeedback(id, kind) {
    try {
      const r = await api("/api/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, kind }) });
      const set = kind === "up" ? state.upvoted : state.saved;
      if (r.active) set.add(id); else set.delete(id);
      const attr = kind === "up" ? "data-up" : "data-save";
      document.querySelectorAll("[" + attr + '="' + CSS.escape(id) + '"]').forEach((b) => b.classList.toggle("active", r.active));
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
      if (cp) { e.stopPropagation(); copyText(cp.dataset.copy); return; }
      const op = e.target.closest("[data-open]");
      if (op) { e.stopPropagation(); openSkillDetail(op.dataset.open); return; }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target.closest("button, a, input, select, textarea")) return;
      const op = e.target.closest("[data-open]");
      if (op) { e.preventDefault(); openSkillDetail(op.dataset.open); }
    });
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
      updateLoadMoreBar();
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
    $("sbModeBadge").textContent = isAi ? "AI 语义精排" : "本地混合检索（零 Token）";
    const kwChips = (res.queryInfo?.keywords || []).slice(0, 6).map((k) => `<button class="meta-chip" data-kw="${esc(k)}">${esc(k)}</button>`).join("");
    const stg = res.stages || {};
    const fbText = {
      budget_exceeded: "AI 尝试预算已用完，当前为零 Token 本地结果",
      circuit_open: "模型熔断保护中，当前为零 Token 本地结果",
      llm_unavailable: "模型暂不可用，已回退零 Token 本地结果",
      aborted: "AI 请求已取消，当前为零 Token 本地结果",
      error: "AI 请求异常，已回退零 Token 本地结果",
    }[res.fallbackReason] || (res.fallbackReason ? "AI 未完成，已回退零 Token 本地结果" : "");
    const budget = state.llmBudget;
    const budgetText = budget ? `<span title="预算按 HTTP 请求尝试次数扣减（含失败重试；回执命中与并发合并不重复扣）">今日 AI 尝试 ${budget.searchUsed}/${budget.searchLimit}</span>` : "";
    const countText = res.weakFallback
      ? "强相关候选较少，展示少量弱相关参考"
      : `匹配 ${res.total ?? state.searchTotal} 个相关技能`;
    $("sbMeta").innerHTML = [
      `<span>扫描 ${res.searchedCount || stg.corpus || 0} 个技能 · ${countText}</span>`,
      kwChips ? `<span>·</span><span>需求词：</span>${kwChips}` : "",
      fbText ? `<span>·</span><span>${esc(fbText)}</span>` : (!isAi ? `<span>·</span><span>可点击「AI 深度精排」让模型二次评估</span>` : (res.fromCache ? `<span>·</span><span>已命中缓存</span>` : "")),
      budgetText ? `<span>·</span>${budgetText}` : "",
    ].filter(Boolean).join(" ");
    $("sbMeta").querySelectorAll("[data-kw]").forEach((el) => {
      el.onclick = () => {
        $("topSearchInput").value = el.dataset.kw;
        runNaturalSearch(el.dataset.kw);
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
    el.innerHTML = `
      <div class="sf-group"><span>分类</span><button class="sf-pill ${!state.category ? "active" : ""}" data-sf="category" data-val="">全部</button>${catPills}</div>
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
      if (seq !== state.searchPageSeq || !state.searchMode) return;
      state.searchMeta = { ...state.searchMeta, ...res, cacheKey: res.cacheKey || state.searchMeta.cacheKey };
      state.searchItems = res.items || [];
      state.searchTotal = res.total || 0;
      state.searchFacets = res.facets || state.searchFacets;
      state.searchPool = state.searchItems;
      for (const s of state.searchItems) if (s.scores) state.scoreCache[s.id] = s.scores;
      paintSearchMeta(state.searchMeta);
      renderActiveFilterBar();
      renderSearchFilterPanel();
      syncSortTabs();
      updateInlineTitle();
      renderSkillGrid(state.searchItems, true, false);
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.searchPageSeq) return;
      if (e.status === 404 && state.searchQuery) {
        runNaturalSearch(state.searchQuery, { keepFilters: true });
        return;
      }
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
    if (!append) {
      state.skillsOffset = 0;
      state.skillsPageItems = [];
      $("cardGrid").innerHTML = Array.from({ length: 6 }, () => `<div class="skeleton-card"></div>`).join("");
      $("emptyState").classList.add("hidden");
      $("skillsLoadMoreWrap").classList.add("hidden");
      $("searchExtraRow").classList.add("hidden");
    }
    const params = new URLSearchParams({ sort: state.sort === "semantic" ? "hot" : state.sort, limit: "30", offset: String(state.skillsOffset) });
    if (state.category) params.set("category", state.category);
    if (state.platform) params.set("platform", state.platform);
    if (state.runtime) params.set("runtime", state.runtime);
    if (state.keyword) params.set("q", state.keyword);
    try {
      const data = await api("/api/skills?" + params.toString(), { signal: ac.signal });
      if (seq !== state.skillsSeq) return;
      state.skillsTotal = data.total || 0;
      const pageItems = data.items || [];
      state.skillsPageItems = append ? [...state.skillsPageItems, ...pageItems] : pageItems;
      state.skillsOffset += pageItems.length;
      renderActiveFilterBar();
      updateInlineTitle();
      syncSortTabs();
      renderSkillGrid(state.skillsPageItems, false);
      const titleParts = [];
      if (state.category) titleParts.push(catByKey(state.category).label);
      if (state.platform) titleParts.push(PLATFORM_META[state.platform]?.short || state.platform + " 推荐");
      $("feedInlineTitle").textContent = titleParts.length ? titleParts.join(" · ") : "全部技能";
      $("feedEyebrowText").textContent = `SKILL FEED — 显示 ${state.skillsPageItems.length}/${data.total} 个`;
      syncUrl();
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.skillsSeq) return;
      $("cardGrid").innerHTML = `<div style="padding:20px;color:#b3402a">加载失败：${esc(e.message)}</div>`;
    }
  }

  function updateInlineTitle() {
    if (state.searchMode) {
      $("feedInlineTitle").textContent = `需求检索结果 (${state.searchTotal})`;
      $("feedEyebrowText").textContent = "SEARCH";
    } else {
      $("feedEyebrowText").textContent = "SKILL FEED";
    }
  }

  async function runNaturalSearch(query, { ai = false, keepFilters = false } = {}) {
    const q = String(query || "").trim();
    if (!q) return;
    const seq = ++state.searchSeq;
    state.searchPageSeq++;
    if (state.searchPageAbort) state.searchPageAbort.abort();
    if (state.searchAbort) state.searchAbort.abort();
    const ac = new AbortController();
    state.searchAbort = ac;

    switchView("skills");
    state.searchMode = true;
    state.searchQuery = q;
    if (!keepFilters) resetSearchFilters();
    $("hotNeeds").classList.add("hidden");
    $("searchBanner").classList.remove("hidden");
    if (!state.searchMeta) $("searchFilterPanel").classList.add("hidden");
    $("sbQuery").textContent = "「" + q + "」";
    $("sbModeBadge").textContent = ai ? "AI 深度精排中" : "本地混合检索";
    $("sbMeta").innerHTML = ai ? "<span>正在使用模型对候选做语义盲评…</span>" : "<span>零 Token 本地混合检索中…</span>";
    if (!keepFilters || !state.searchItems.length) {
      state.searchItems = [];
      $("cardGrid").innerHTML = Array.from({ length: 4 }, () => `<div class="skeleton-card"></div>`).join("");
    }
    $("emptyState").classList.add("hidden");
    const btn = $("aiSearchBtn");
    const aiBtn = $("sbAiRerankBtn");
    btn.classList.add("loading");
    btn.textContent = ai ? "精排中" : "检索中";
    aiBtn.disabled = true;
    updateInlineTitle();
    syncSortTabs();
    syncUrl();

    try {
      const res = await api("/api/search", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: q, ai, filters: searchFilters() }),
        signal: ac.signal,
      });
      if (seq !== state.searchSeq || q !== state.searchQuery) return;
      state.searchMeta = res;
      state.searchItems = res.items || [];
      state.searchTotal = res.total ?? state.searchItems.length;
      state.searchFacets = res.facets || null;
      state.searchPool = state.searchItems;
      for (const s of state.searchItems) if (s.scores) state.scoreCache[s.id] = s.scores;
      paintSearchMeta(res);
      renderSearchFilterPanel();
      renderActiveFilterBar();
      syncSortTabs();
      updateInlineTitle();
      renderSkillGrid(state.searchItems, true, false);
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.searchSeq) return;
      if (ai && state.searchItems.length) {
        $("sbMeta").innerHTML = `<span>AI 精排未完成（${esc(e.message)}），已保留本地检索结果。</span>`;
      } else {
        state.searchMeta = null;
        state.searchItems = [];
        state.searchTotal = 0;
        state.searchPool = [];
        $("sbModeBadge").textContent = "检索未完成";
        $("sbMeta").innerHTML = `<span>${esc(e.message)}</span>`;
        renderSearchFilterPanel();
        renderActiveFilterBar();
        updateInlineTitle();
        renderSkillGrid([], true);
      }
    } finally {
      if (seq === state.searchSeq) {
        btn.classList.remove("loading");
        btn.textContent = "检索";
        aiBtn.disabled = false;
      }
    }
  }

  async function openSkillDetail(id) {
    const seq = ++state.detailSeq;
    if (state.detailAbort) state.detailAbort.abort();
    const ac = new AbortController();
    state.detailAbort = ac;

    if ($("skillDrawer").classList.contains("hidden")) {
      state.drawerLastFocus = document.activeElement;
    }
    $("drawerBackdrop").classList.remove("hidden");
    $("skillDrawer").classList.remove("hidden");
    document.querySelector(".topbar")?.setAttribute("inert", "");
    document.querySelector(".shell")?.setAttribute("inert", "");
    $("drawerHead").innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;padding:4px 0"><span style="font-size:15px;color:var(--muted)">正在加载详情…</span><button class="icon-btn" id="dhClose" title="关闭">${icon("close", 16)}</button></div>`;
    $("drawerBody").innerHTML = "";
    $("dhClose").onclick = closeDrawer;
    $("dhClose").focus();
    document.body.style.overflow = "hidden";

    try {
      const data = await api("/api/skills/" + encodeURIComponent(id), { signal: ac.signal });
      if (seq !== state.detailSeq || $("skillDrawer").classList.contains("hidden")) return;
      if (data.skill.myVotes) {
        if (data.skill.myVotes.up) state.upvoted.add(id); else state.upvoted.delete(id);
        if (data.skill.myVotes.save) state.saved.add(id); else state.saved.delete(id);
        saveSets();
      }
      renderSkillDetail(data);
    } catch (e) {
      if (e.name === "AbortError" || seq !== state.detailSeq) return;
      $("drawerBody").innerHTML = `<div class="d-section">${esc(e.message)}</div>`;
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
        ${s.availability && s.availability !== "active" ? `<div class="sec-note"><span>可用性状态：${esc(s.availability)}（仓库路径近期校验异常）</span></div>` : ""}
      </div>

      ${renderCapabilitySection(s)}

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
    $("dhUpBtn").onclick = () => sendFeedback(s.id, "up");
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
    $("skillDrawer").querySelector(".drawer-body").scrollTop = 0;
    setTimeout(() => { $("dhClose")?.focus(); }, 0);
  }

  function closeDrawer() {
    state.detailSeq++;
    if (state.detailAbort) state.detailAbort.abort();
    $("drawerBackdrop").classList.add("hidden");
    $("skillDrawer").classList.add("hidden");
    document.querySelector(".topbar")?.removeAttribute("inert");
    document.querySelector(".shell")?.removeAttribute("inert");
    document.body.style.overflow = "";
    if (state.drawerLastFocus && typeof state.drawerLastFocus.focus === "function") {
      try { state.drawerLastFocus.focus(); } catch {}
    }
    state.drawerLastFocus = null;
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

  function switchView(view, { fromSidebar = false } = {}) {
    state.view = view;
    $("sidebarListWrap")?.classList.remove("mobile-open");
    $("navMenuPop")?.classList.add("hidden");
    $("navToggleBtn")?.setAttribute("aria-expanded", "false");
    document.querySelectorAll("#mainNav .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    document.querySelectorAll("#navMenuPop .nav-menu-item").forEach((b) => b.classList.toggle("active", b.dataset.mview === view));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === "view-" + view));
    if (view === "posts") loadPosts(true);
    if (view === "sources") renderSourcesView();
    syncUrl();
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
    if (!bar.dataset.delegated) {
      bar.dataset.delegated = "1";
      bar.addEventListener("click", (e) => {
        const b = e.target.closest("button");
        if (!b) return;
        if (b.id === "postLinkedToggle") {
          state.postsLinkedOnly = !state.postsLinkedOnly;
        } else if (b.dataset.p !== undefined) {
          state.postsPlatform = b.dataset.p;
        } else return;
        loadPosts(true);
        syncUrl();
      });
    }

    const seq = ++state.postsSeq;
    if (state.postsAbort) state.postsAbort.abort();
    const ac = new AbortController();
    state.postsAbort = ac;
    const params = new URLSearchParams({ limit: "24", offset: String(state.postsOffset) });
    if (state.postsPlatform) params.set("platform", state.postsPlatform);
    if (state.postsLinkedOnly) params.set("linked", "1");
    try {
      const data = await api("/api/posts?" + params.toString(), { signal: ac.signal });
      if (seq !== state.postsSeq) return;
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
    } catch (e) {
      if (e.name === "AbortError") return;
      showToast("加载帖子失败：" + e.message);
    }
  }

  function renderSourcesView() {
    const s = state.stats;
    const ov = state.sourceOverview;
    const srcs = ov?.sources || [
      { key: "x", label: "X (Twitter)" }, { key: "reddit", label: "Reddit" }, { key: "github", label: "GitHub" },
      { key: "hackernews", label: "Hacker News" }, { key: "devto", label: "dev.to" }, { key: "v2ex", label: "V2EX" }, { key: "juejin", label: "掘金" },
    ];
    const marks = { x: "X", reddit: "R/", github: "GH", hackernews: "Y", devto: "D", v2ex: "V2", juejin: "掘" };
    const bSkill = s.byPlatform || {};
    const shortName = (src) => src.key === "github" ? "GitHub" : (src.key === "x" ? "X (Twitter)" : src.label);
    const cells = srcs.map((src) => {
      const failing = (src.consecutiveFailures || 0) > 0;
      const stateLabel = failing ? `连续失败 ${src.consecutiveFailures} 次` : (src.totalPosts ? "正常" : "待采集");
      const retryText = src.nextRetryAt ? fmtDateTime(src.nextRetryAt) : "随调度";
      const fullErr = src.lastError && failing ? `<div class="src-err-line" title="${esc(src.lastError)}">${esc(src.lastError.slice(0, 64))}</div>` : "";
      if (src.consecutiveFailures > 0) {
        return `<div class="src-cell has-err">
          <div class="src-cell-top">
            <div class="src-name" title="${esc(src.label)}"><span class="platform-mark ${src.key}">${marks[src.key] || "S"}</span><span class="src-name-text">${esc(shortName(src))}</span></div>
            <span class="src-state error">${stateLabel}</span>
          </div>
          <div class="src-nums"><span>帖 <b>${src.totalPosts ?? 0}</b></span><span>Skill <b>${bSkill[src.key]?.skills || 0}</b></span><span>重试 ${retryText}</span></div>
          ${fullErr}
        </div>`;
      }
      return `<div class="src-cell">
        <div class="src-cell-top">
          <div class="src-name" title="${esc(src.label)}"><span class="platform-mark ${src.key}">${marks[src.key] || "S"}</span><span class="src-name-text">${esc(shortName(src))}</span></div>
          <span class="src-state ${failing ? "error" : (src.totalPosts ? "ok" : "")}">${stateLabel}</span>
        </div>
        <div class="src-nums"><span>帖 <b>${src.totalPosts ?? 0}</b></span><span>Skill <b>${bSkill[src.key]?.skills || 0}</b></span></div>
        <div class="src-detail-line">成功 ${fmtDateTime(src.lastSuccessAt || src.lastPostAt)} · ${retryText}</div>
      </div>`;
    });
    while (cells.length % 4 !== 0) {
      cells.push(`<div class="src-cell src-cell-note">
        <div class="src-cell-top"><div class="src-name">已核验技能</div><span class="src-state ok">去重后</span></div>
        <div class="src-nums"><span>共 <b>${s.skills || 0}</b></span><span>推荐关系 <b>${s.mentions || 0}</b></span></div>
        <div class="src-detail-line">每次跑批完成后原子发布</div>
      </div>`);
    }
    $("sourceSummaryGrid").innerHTML = cells.join("");
    $("sourceInlineMetrics").innerHTML = `<span class="fm-item"><span class="fm-num">${s.posts || 0}</span> 原始帖</span><span class="fm-item"><span class="fm-num">${s.skills || 0}</span> 技能</span><span class="fm-item"><span class="fm-num">${s.mentions || 0}</span> 推荐关系</span>`;

    api("/api/crawl/status").then((st) => {
      const bk = ov?.backlog || state.backlog || {};
      const queueText = bk.totalBacklog > 0
        ? `队列待续跑 ${bk.totalBacklog} 项`
        : "";
      const l = st.running ? (st.stageLabel || "正在抓取") : (st.stage === "done" ? "最近批次已完成" : (st.stageLabel || "定时任务自动执行"));
      $("sourceRunLabel").textContent = queueText ? `${l} · ${queueText}` : l;
      $("sourceRunBtn").textContent = st.running ? "正在抓取…" : "立即抓取";
      $("sourceRunBtn").disabled = st.running;
      const logs = st.logs || [];
      const logHtml = logs.map((l) => `<div class="log-line"><span class="log-time">${String(l.time || "").slice(11, 19)}</span>${esc(l.text)}</div>`).join("");
      if (logHtml) $("sourceLogBox").innerHTML = logHtml;
      else if (!$("sourceLogBox").dataset.filled) $("sourceLogBox").innerHTML = `<div class="log-line" style="color:#71717a">暂无运行日志，点击「立即抓取」启动流水线</div>`;
      $("sourceLogBox").scrollTop = st.running ? $("sourceLogBox").scrollHeight : 0;
    }).catch(() => {});
    api("/api/bootstrap").then((b) => {
      state.sourceOverview = b.sourceOverview || state.sourceOverview;
      const covEl = $("coverageStrip");
      if (covEl) {
        const ov2 = b.sourceOverview || {};
        const bk = b.backlog || ov2.backlog || state.backlog || {};
        state.backlog = bk;
        const lr = b.lastRun;
        const lStats = lr?.stats || {};
        const dataTs = ov2.dataUpdatedAt ? new Date(ov2.dataUpdatedAt).getTime() : 0;
        const staleHours = dataTs ? Math.floor((Date.now() - dataTs) / 3600000) : null;
        const covBits = [
          `<span><b>调度</b> ${ov2.cron ? esc(ov2.cron) : "-"} · 下次 ${fmtDateTime(ov2.nextRunAt)}</span>`,
          lr ? `<span><b>最近批次</b> #${b.recentRuns[0]?.id || "-"} ${lr.status === "ok" ? "已完成" : esc(lr.status)}</span>` : "<span><b>最近批次</b> 暂无</span>",
          `<span title="${lStats.partialCoverage ? "部分覆盖，待下轮续跑 " + (lStats.backlogRemaining || 0) + " 项" : "已触发上限的任务均落入持久队列续跑"}"><b>覆盖</b> ${lStats.partialCoverage ? "部分覆盖" : "完整"}</span>`,
          `<span title="退避中：仓库 ${bk.pendingRepoRetryWait || 0}，技能 ${bk.pendingSkillRetryWait || 0}${bk.parkedTasks ? "；停放 " + bk.parkedTasks : ""}"><b>队列</b> 帖 ${bk.unprocessedPosts || 0} · 仓 ${bk.pendingRepoTasks || 0} · 技 ${bk.pendingSkillTasks || 0}${bk.parkedTasks ? " · 停 " + bk.parkedTasks : ""}</span>`,
        ];
        covEl.innerHTML = covBits.map((h) => `<div class="cov-item">${h}</div>`).join("");
      }
      const runs = b.recentRuns || [];
      if ($("runsTableBody")) {
        $("runsTableBody").innerHTML = runs.length ? runs.map((r) => {
          const sec = r.finishedAt ? Math.max(1, Math.round((new Date(r.finishedAt) - new Date(r.startedAt)) / 1000)) : null;
          const dur = r.status === "ok" && sec != null ? (sec >= 60 ? `${Math.floor(sec / 60)}分${sec % 60}秒` : `${sec} 秒`) : (r.status === "running" ? "进行中" : "-");
          const sm = RUN_STATUS_META[r.status] || { label: r.status, cls: "muted" };
          const st = r.stats || {};
          const covTxt = st.partialCoverage ? `<span title="剩余 ${st.backlogRemaining || 0} 项" style="color:#9a6b25">部分覆盖</span>` : (r.status === "ok" ? "完整" : "-");
          return `<tr><td>#${r.id}</td><td>${new Date(r.startedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</td><td>${dur}</td><td><span class="run-badge ${sm.cls}">${sm.label}</span></td><td>${covTxt}</td><td>${st.postsFetched ?? "-"}</td><td>${st.skillsAnalyzed ?? "-"}</td><td>${st.totalSkills || "-"}</td></tr>`;
        }).join("") : `<tr><td colspan="8" style="color:var(--muted)">暂无批次记录</td></tr>`;
      }
      const lastLogs = runs[0] && runs[0].log ? runs[0].log : [];
      if (lastLogs.length) {
        const lb = $("sourceLogBox");
        if (lb.textContent.includes("暂无运行日志")) {
          lb.dataset.filled = "1";
          lb.innerHTML = lastLogs.map((t) => `<div class="log-line">${esc(typeof t === "string" ? t : (t.text || ""))}</div>`).join("");
          lb.scrollTop = 0;
        }
      }
    }).catch(() => {});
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
    state.schedule = b.schedule || null;
    state.sourceOverview = b.sourceOverview || null;
    state.adminEnabled = b.adminEnabled !== false;
    state.llmBudget = b.llmBudget || null;
    state.backlog = b.backlog || b.sourceOverview?.backlog || null;
    for (const id of ["cmRunBtn", "cmStopBtn", "sideCrawlBtn"]) {
      const el = $(id);
      if (el && !state.adminEnabled) el.style.display = "none";
    }
    renderInlineMetrics();
    renderSidebar();
  }

  async function init() {
    readUrlState();
    bindCardEvents();
    $("navToggleBtn").innerHTML = icon("menu", 18);
    $("brandIcon").innerHTML = icon("compass", 18);
    $("tsIcon").innerHTML = icon("search", 16);
    $("mobileFilterBtn").innerHTML = `${icon("filter", 13)}<span>筛选</span>`;
    $("mobileFilterBtn").onclick = () => {
      const open = !$("sidebarListWrap").classList.contains("mobile-open");
      $("sidebarListWrap").classList.toggle("mobile-open", open);
      $("mobileFilterBtn").setAttribute("aria-expanded", String(open));
    };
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
    $("navToggleBtn").onclick = () => {
      const open = $("navMenuPop").classList.contains("hidden");
      $("navMenuPop").classList.toggle("hidden", !open);
      $("navToggleBtn").setAttribute("aria-expanded", String(open));
    };
    $("navMenuPop").addEventListener("click", (e) => {
      const item = e.target.closest("[data-mview]");
      if (!item) return;
      switchView(item.dataset.mview);
    });
    document.addEventListener("click", (e) => {
      if (!$("navMenuPop").contains(e.target) && e.target !== $("navToggleBtn") && !$("navToggleBtn").contains(e.target)) {
        $("navMenuPop").classList.add("hidden");
        $("navToggleBtn").setAttribute("aria-expanded", "false");
      }
    });
    $("sbAiRerankBtn").onclick = () => {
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
      if (e.key === "Tab" && !$("skillDrawer").classList.contains("hidden")) {
        const nodes = [...$("skillDrawer").querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null);
        if (!nodes.length) { e.preventDefault(); $("skillDrawer").focus(); return; }
        const first = nodes[0], last = nodes[nodes.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === $("skillDrawer"))) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
    });
    window.addEventListener("popstate", () => {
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
      renderSidebar();
      syncSortTabs();
      switchView(state.view);
      if (state.searchMode && state.searchQuery) await runNaturalSearch(state.searchQuery);
      else if (state.view === "skills") await loadSkills();
      pollCrawlModal();
      setInterval(() => pollCrawlModal(), 8000);
    } catch (e) {
      showToast("初始化失败：" + e.message);
    }
  }

  init();
