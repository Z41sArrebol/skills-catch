import { icon, esc, safeUrl, fmtDateTime, fmtNum, PLATFORM_META } from "./common.mjs";

const KIND_LABELS = {
  builtin: "内置采集器",
  discourse_rss: "Discourse RSS",
  discourse_json: "Discourse 搜索",
  rss: "RSS / Atom",
  sitemap: "Sitemap 监控",
};

function sourceStatusBadge(s) {
  if (!s.enabled) return { cls: "", text: "已停用" };
  if ((s.consecutiveFailures || 0) > 0) return { cls: "bad", text: `失败 ${s.consecutiveFailures} 次` };
  if (s.nextRetryAt && new Date(s.nextRetryAt).getTime() > Date.now()) return { cls: "warn", text: "退避冷却" };
  if ((s.emptyRuns || 0) >= 3) return { cls: "warn", text: `无新增 ${s.emptyRuns} 轮` };
  if (s.totalPosts > 0) return { cls: "ok", text: "正常" };
  return { cls: "", text: "待采集" };
}

function shortUrl(u) {
  try { const x = new URL(u); return x.hostname + (x.pathname === "/" ? "" : x.pathname.slice(0, 26)); } catch { return String(u || "").slice(0, 32); }
}

export function createSourceManager({ adminPost, api, showToast, onOverview, isAdmin }) {
  const panel = document.getElementById("sourceManagerPanel");
  const backdrop = document.getElementById("sourcePreviewBackdrop");
  const modalBody = document.getElementById("sourcePreviewBody");
  const modalTitle = document.getElementById("sourcePreviewTitle");
  if (!panel || !backdrop || !modalBody) return { render() {} };

  let overview = null;
  let roleFilter = "all";
  let editingKey = null;
  let formOpen = false;
  let lastDraft = null;
  let previewSeq = 0;
  let trackingRun = false;

  async function trackCrawlUntilDone(label) {
    if (trackingRun) return;
    trackingRun = true;
    try {
      for (let i = 0; i < 400; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const st = await api("/api/crawl/status");
        if (!st.running) {
          const s = st.stats || {};
          if (st.error) {
            showToast(`${label} 未完成：${String(st.error).slice(0, 60)}`);
          } else {
            const parts = [];
            if (s.newPosts != null) parts.push(`新增 ${s.newPosts} 帖`);
            if (s.skillsAnalyzed != null) parts.push(`新提炼 ${s.skillsAnalyzed} 个技能`);
            showToast(`${label} 已完成${parts.length ? "：" + parts.join("，") : ""}`);
          }
          onOverview?.(null);
          return;
        }
        if (i % 5 === 0) onOverview?.(null);
      }
      showToast(`${label} 仍在后台运行，可稍后在页面查看进度`);
    } catch {}
    finally {
      trackingRun = false;
      panel.querySelectorAll('[data-sm-act="run"]').forEach((b) => { b.disabled = false; });
    }
  }
  const previewCache = new Map();

  document.getElementById("sourcePreviewCloseBtn")?.addEventListener("click", closePreview);
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) closePreview(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !backdrop.classList.contains("hidden")) closePreview(); });

  function closePreview() {
    previewSeq++;
    backdrop.classList.add("hidden");
  }

  function openPreviewModal(title) {
    modalTitle.textContent = title;
    modalBody.innerHTML = `<div class="spv-loading">${icon("refresh", 16)} 正在实时抓取样本（不写入数据库）…</div>`;
    backdrop.classList.remove("hidden");
  }

  function paintPreviewResult(data, error) {
    if (error) {
      modalBody.innerHTML = `<div class="spv-error">${icon("alert-circle", 16)}<span>试抓失败：${esc(error)}</span></div>`;
      return;
    }
    const items = data.items || [];
    const meta = `<div class="spv-meta"><span>解析到 ${data.parsedTotal ?? items.length} 条，入选样本 ${items.length} 条</span><span>耗时 ${(Number(data.ms || 0) / 1000).toFixed(1)} 秒 · 未写入库</span></div>`;
    if (!items.length) {
      modalBody.innerHTML = meta + `<div class="spv-empty">${data.partialTimeout ? "实时试抓达到时限未返回完整样本，可稍后重试或直接「抓一次」。" : "本轮未抓到符合过滤条件的条目，可调整关键词或入口地址后重试。"}</div>`;
      return;
    }
    modalBody.innerHTML = meta + `<div class="spv-list">${items.map((it) => `<div class="spv-item">
      <div class="spv-item-main">
        <a href="${esc(safeUrl(it.url))}" target="_blank" rel="noopener noreferrer" class="spv-title">${esc(it.title || it.url)}</a>
        <div class="spv-sub">
          <span>${esc(shortUrl(it.url))}</span>
          ${it.author ? `<span>@${esc(it.author)}</span>` : ""}
          ${it.createdAt ? `<span>${esc(fmtDateTime(it.createdAt))}</span>` : ""}
          ${it.likes != null ? `<span>赞 ${fmtNum(it.likes)}</span>` : ""}
          ${it.comments != null ? `<span>回复 ${fmtNum(it.comments)}</span>` : ""}
          ${it.hasGithub ? `<span class="spv-gh">${icon("git-branch", 11)} 含仓库/安装链接</span>` : ""}
        </div>
      </div>
    </div>`).join("")}</div>`;
  }

  async function runPreview(payload, title, cacheKey) {
    const seq = ++previewSeq;
    openPreviewModal(title);
    try {
      let data = cacheKey ? previewCache.get(cacheKey) : null;
      if (!data) {
        data = await adminPost("/api/admin/sources/preview", JSON.stringify(payload));
        if (cacheKey) previewCache.set(cacheKey, data);
      }
      if (seq !== previewSeq) return;
      paintPreviewResult(data);
      if (cacheKey) {
        const foot = document.createElement("div");
        foot.className = "spv-cache-bar";
        foot.innerHTML = `<button type="button" class="mini-link-btn" id="spvRefreshBtn">${icon("refresh", 12)} 重新试抓</button>`;
        modalBody.appendChild(foot);
        document.getElementById("spvRefreshBtn")?.addEventListener("click", () => {
          previewCache.delete(cacheKey);
          runPreview(payload, title, cacheKey);
        });
      }
    } catch (err) {
      if (seq === previewSeq) paintPreviewResult(null, err.message);
    }
  }

  function formValuesFromSource(s) {
    const cfg = s?.config || {};
    return {
      kind: s?.kind === "builtin" ? "rss" : (s?.kind || "discourse_rss"),
      key: s && !s.isBuiltin ? s.key : "",
      label: s && !s.isBuiltin ? s.label : "",
      urls: (cfg.urls || []).join("\n"),
      queries: (cfg.queries || []).join(", "),
      urlPattern: cfg.urlPattern || "",
      includeKeywords: (cfg.includeKeywords || []).join(", "),
      excludeKeywords: (cfg.excludeKeywords || []).join(", "),
      intervalMinutes: s?.intervalMinutes || 360,
      participation: s?.participation || "editorial",
      enabled: s ? s.enabled : true,
    };
  }

  function readForm() {
    const val = (id) => document.getElementById(id)?.value.trim() || "";
    const urls = val("smfUrls").split(/\n+/).map((s) => s.trim()).filter(Boolean);
    const list = (s) => s.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean);
    return {
      kind: val("smfKind"),
      key: val("smfKey").toLowerCase(),
      label: val("smfLabel"),
      intervalMinutes: Number(val("smfInterval")) || 360,
      participation: val("smfParticipation") || "editorial",
      enabled: true,
      config: {
        urls,
        queries: list(val("smfQueries")),
        includeKeywords: list(val("smfInclude")),
        excludeKeywords: list(val("smfExclude")),
        ...(val("smfKind") === "sitemap" ? { urlPattern: val("smfPattern") } : {}),
      },
    };
  }

  function renderForm(prefill) {
    const formWrap = document.getElementById("sourceManagerFormWrap");
    if (!formWrap) return;
    if (!formOpen) { formWrap.innerHTML = ""; return; }
    const v = prefill || formValuesFromSource(editingKey ? overview?.sources?.find((x) => x.key === editingKey) : null);
    const kindOpts = [
      ["discourse_rss", "Discourse 社区 RSS（如 tag 页 .rss，自动抓楼层）"],
      ["discourse_json", "Discourse JSON 搜索（按搜索词抓主题与回复）"],
      ["rss", "RSS / Atom 订阅（适合博客、Newsletter、专栏）"],
      ["sitemap", "站点 Sitemap 监控（适合官方文档 / 发布页）"],
    ].map(([k, l]) => `<option value="${k}" ${v.kind === k ? "selected" : ""}>${esc(l)}</option>`).join("");
    formWrap.innerHTML = `<div class="sm-form">
      <div class="sm-form-grid">
        <label class="sm-field sm-span-2"><span>采集方式</span><select id="smfKind">${kindOpts}</select></label>
        <label class="sm-field"><span>信源 ID（小写字母开头）</span><input id="smfKey" type="text" maxlength="40" placeholder="如 golang_skills" value="${esc(v.key)}" ${editingKey ? "readonly" : ""}></label>
        <label class="sm-field"><span>显示名称</span><input id="smfLabel" type="text" maxlength="60" placeholder="如 Go 社区技能话题" value="${esc(v.label)}"></label>
        <label class="sm-field sm-span-2"><span id="smfUrlsLabel">入口地址（每行一个，支持公开 http/https）</span><textarea id="smfUrls" rows="2" placeholder="https://forum.example.com/tag/skill.rss">${esc(v.urls)}</textarea></label>
        <label class="sm-field" id="smfQueriesWrap"><span>搜索词（Discourse 搜索必填，逗号分隔）</span><input id="smfQueries" type="text" placeholder="SKILL.md, agent skills" value="${esc(v.queries)}"></label>
        <label class="sm-field" id="smfPatternWrap"><span>URL 匹配规则（Sitemap 必填）</span><input id="smfPattern" type="text" placeholder="skill|agent" value="${esc(v.urlPattern)}"></label>
        <label class="sm-field"><span>包含关键词（可选，逗号分隔）</span><input id="smfInclude" type="text" placeholder="留空则不过滤" value="${esc(v.includeKeywords)}"></label>
        <label class="sm-field"><span>排除关键词（可选，逗号分隔）</span><input id="smfExclude" type="text" placeholder="抽奖, 合租, 代充" value="${esc(v.excludeKeywords)}"></label>
        <label class="sm-field"><span>基础间隔（分钟，30–10080）</span><input id="smfInterval" type="number" min="30" max="10080" value="${esc(v.intervalMinutes)}"></label>
        <label class="sm-field"><span>信源角色</span><select id="smfParticipation">
          <option value="editorial" ${v.participation === "editorial" ? "selected" : ""}>主推荐源（进推荐流并提炼）</option>
          <option value="hot_signal" ${v.participation === "hot_signal" ? "selected" : ""}>热度信号源（只做交叉佐证）</option>
        </select></label>
      </div>
      <div class="sm-form-actions">
        <span class="sm-form-msg" id="smfMsg"></span>
        <button type="button" class="pill-btn ghost" id="smfPreviewBtn">${icon("eye", 14)} 先预览</button>
        <button type="button" class="pill-btn" id="smfSaveBtn">${icon("check", 14)} ${editingKey ? "保存修改" : "保存并启用"}</button>
        <button type="button" class="pill-btn ghost" id="smfCancelBtn">收起</button>
      </div>
    </div>`;

    const syncKindFields = () => {
      const k = document.getElementById("smfKind")?.value;
      const qw = document.getElementById("smfQueriesWrap");
      const pw = document.getElementById("smfPatternWrap");
      if (qw) qw.hidden = k !== "discourse_json";
      if (pw) pw.hidden = k !== "sitemap";
      const urlLbl = document.getElementById("smfUrlsLabel");
      const urlInput = document.getElementById("smfUrls");
      if (urlLbl) urlLbl.textContent = k === "discourse_json" ? "社区根地址（如 https://linux.do，每行一个）" : "入口地址（每行一个，支持公开 http/https）";
      if (urlInput) urlInput.placeholder = k === "discourse_json" ? "https://linux.do" : "https://forum.example.com/tag/skill.rss";
    };
    document.getElementById("smfKind")?.addEventListener("change", syncKindFields);
    syncKindFields();

    document.getElementById("smfCancelBtn")?.addEventListener("click", () => {
      formOpen = false; editingKey = null; renderForm();
    });
    document.getElementById("smfPreviewBtn")?.addEventListener("click", async () => {
      const msg = document.getElementById("smfMsg");
      try {
        const draft = readForm();
        if (!draft.label) draft.label = draft.key || "自定义信源预览";
        if (!draft.key) draft.key = "draft_" + Date.now().toString(36).slice(-5);
        lastDraft = draft;
        if (msg) msg.textContent = "";
        runPreview({ source: lastDraft }, `试抓预览：${draft.label}`, null);
      } catch (e) {
        if (msg) msg.textContent = e.message;
      }
    });
    document.getElementById("smfSaveBtn")?.addEventListener("click", async () => {
      const msg = document.getElementById("smfMsg");
      const btn = document.getElementById("smfSaveBtn");
      try {
        btn.disabled = true;
        const draft = readForm();
        if (lastDraft && JSON.stringify({ ...draft, key: lastDraft.key }) === JSON.stringify({ ...lastDraft, label: draft.label })) draft.key = lastDraft.key;
        const res = await adminPost("/api/admin/sources/save", JSON.stringify({ source: draft, isNew: !editingKey }));
        showToast(editingKey ? "信源配置已更新" : `已创建信源 ${res.source?.label || ""}`);
        formOpen = false; editingKey = null;
        onOverview?.(res.sourceOverview);
      } catch (e) {
        if (msg) msg.textContent = e.message;
      } finally {
        btn.disabled = false;
      }
    });
  }

  function bindEvents(sources) {
    panel.querySelectorAll("[data-smf-role]").forEach((b) => {
      b.onclick = () => { roleFilter = b.dataset.smfRole; render(overview); };
    });
    panel.querySelector("#smAddBtn")?.addEventListener("click", () => {
      formOpen = !formOpen; editingKey = null;
      render(overview);
    });
    panel.querySelectorAll("[data-sm-act]").forEach((el) => {
      el.addEventListener("click", async (e) => {
        e.preventDefault();
        const act = el.dataset.smAct;
        const key = el.dataset.smKey;
        const src = sources.find((s) => s.key === key);
        if (!src) return;
        try {
          if (act === "preview") {
            runPreview({ key }, `试抓预览：${src.label}`, `k:${key}:${src.lastAttemptAt || ""}`);
          } else if (act === "toggle") {
            const res = await adminPost("/api/admin/sources/control", JSON.stringify({ key, enabled: !src.enabled }));
            showToast(src.enabled ? `已停用 ${src.label}` : `已启用 ${src.label}`);
            onOverview?.(res.sourceOverview);
          } else if (act === "run") {
            el.disabled = true;
            await adminPost("/api/crawl", JSON.stringify({ sources: [key], force: true, runAnalysis: true }));
            showToast(`已启动 ${src.label} 采集与增量提炼，完成后自动刷新`);
            trackCrawlUntilDone(src.label);
          } else if (act === "edit") {
            formOpen = true; editingKey = key;
            render(overview);
            document.getElementById("sourceManagerFormWrap")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
          } else if (act === "delete") {
            if (!window.confirm(`确定删除自定义信源「${src.label}」？已入库的帖子与技能会保留。`)) return;
            const res = await adminPost("/api/admin/sources/delete", JSON.stringify({ key }));
            showToast(`已删除 ${src.label}`);
            onOverview?.(res.sourceOverview);
          }
        } catch (err) {
          el.disabled = false;
          showToast("操作失败：" + err.message);
        }
      });
    });
    panel.querySelectorAll("[data-sm-role-sel]").forEach((sel) => {
      sel.onchange = async () => {
        try {
          const res = await adminPost("/api/admin/sources/control", JSON.stringify({ key: sel.dataset.smRoleSel, participation: sel.value }));
          showToast("信源角色已更新");
          onOverview?.(res.sourceOverview);
        } catch (err) { showToast("修改失败：" + err.message); }
      };
    });
    panel.querySelectorAll("[data-sm-interval]").forEach((inp) => {
      inp.onchange = async () => {
        const v = Number(inp.value);
        if (!Number.isInteger(v) || v < 30 || v > 10080) {
          showToast("间隔需为 30–10080 的整数分钟");
          inp.value = inp.dataset.orig;
          return;
        }
        try {
          const res = await adminPost("/api/admin/sources/control", JSON.stringify({ key: inp.dataset.smInterval, intervalMinutes: v, resetSchedule: true }));
          showToast(`间隔已调整为 ${v} 分钟`);
          onOverview?.(res.sourceOverview);
        } catch (err) { showToast("调整失败：" + err.message); }
      };
    });
  }

  function render(ov) {
    overview = ov || overview;
    const sources = overview?.sources || [];
    const adm = isAdmin();
    panel.classList.toggle("sm-readonly", !adm);
    const list = sources.filter((s) => roleFilter === "all" || s.participation === roleFilter);
    const roleTabs = [
      ["all", `全部 ${sources.length}`],
      ["editorial", `主推荐 ${sources.filter((s) => s.participation !== "hot_signal").length}`],
      ["hot_signal", `热度信号 ${sources.filter((s) => s.participation === "hot_signal").length}`],
    ].map(([k, l]) => `<button type="button" class="sf-pill ${roleFilter === k ? "active" : ""}" data-smf-role="${k}">${l}</button>`).join("");

    panel.innerHTML = `<div class="sm-head">
        <div class="sm-title">${icon("layers", 15)} 信源管理</div>
        <div class="sm-tools">
          <div class="sm-tabs">${roleTabs}</div>
          ${adm ? `<button type="button" class="pill-btn sm-add-btn" id="smAddBtn">${icon(formOpen && !editingKey ? "close" : "compass", 14)} ${formOpen && !editingKey ? "收起表单" : "新增信源"}</button>` : ""}
        </div>
      </div>
      <div id="sourceManagerFormWrap"></div>
      <div class="sm-grid sm-grid-head">
        <div>信源</div><div>角色</div><div>运行状态</div><div>基础间隔</div><div class="sm-c-next">下次运行</div>${adm ? "<div>操作</div>" : ""}
      </div>
      <div class="sm-rows">
        ${list.map((s) => {
          const pm = PLATFORM_META[s.platform] || { mark: String(s.label || s.key || "S").slice(0, 1).toUpperCase(), short: s.label };
          const st = sourceStatusBadge(s);
          return `<div class="sm-row ${!s.enabled ? "is-disabled" : ""}">
            <div class="sm-c-name">
              <span class="platform-mark ${esc(s.platform)}">${esc(pm.mark)}</span>
              <div class="sm-name-col">
                <div class="sm-name-line"><b title="${esc(s.label)}">${esc(s.label)}</b><span class="sm-kind-tag">${esc(KIND_LABELS[s.kind] || s.kind)}</span></div>
                <div class="sm-sub-line">累计 ${s.totalPosts || 0} 帖 · 点名 ${s.skillsLinked || 0} 技能${s.reposLinked ? ` · 整仓 ${s.reposLinked} 库` : ""}${s.lastNewAt ? ` · 新增 ${fmtDateTime(s.lastNewAt)}` : ""}</div>
              </div>
            </div>
            <div class="sm-c-role" title="${s.participation === "hot_signal" ? "热度信号源：只做交叉佐证，不挤占推荐流" : "主推荐源：进入推荐流并参与提炼"}">
              ${adm ? `<select class="sm-select" data-sm-role-sel="${esc(s.key)}" aria-label="信源角色">
                <option value="editorial" ${s.participation !== "hot_signal" ? "selected" : ""}>主推荐源</option>
                <option value="hot_signal" ${s.participation === "hot_signal" ? "selected" : ""}>热度信号</option>
              </select>` : `<span class="sm-role-pill ${s.participation === "hot_signal" ? "hot" : ""}">${s.participation === "hot_signal" ? "热度信号" : "主推荐源"}</span>`}
            </div>
            <div class="sm-c-status">
              <span class="src-state ${st.cls === "bad" ? "error" : st.cls}">${st.text}</span>
              ${s.lastError && s.consecutiveFailures > 0 ? `<div class="sm-err" title="${esc(s.lastError)}">${esc(s.lastError.slice(0, 36))}</div>` : ""}
            </div>
            <div class="sm-c-interval">
              ${adm ? `<span class="sm-interval-lbl">间隔（分）</span><input type="number" class="sm-interval" min="30" max="10080" value="${s.intervalMinutes || 360}" data-orig="${s.intervalMinutes || 360}" data-sm-interval="${esc(s.key)}" aria-label="基础间隔分钟">` : `<span class="ro-interval-lbl">间隔</span><span class="mono">${s.intervalMinutes || "—"} 分</span>`}
            </div>
            <div class="sm-c-next mono"><span class="sm-next-lbl">下次</span>${esc(s.enabled ? fmtDateTime(s.nextRunAt) : "—")}</div>
            ${adm ? `<div class="sm-c-ops">
                <button type="button" class="mini-link-btn" data-sm-act="preview" data-sm-key="${esc(s.key)}">试抓预览</button>
                <button type="button" class="mini-link-btn" data-sm-act="run" data-sm-key="${esc(s.key)}" ${s.enabled ? "" : "disabled"}>抓一次</button>
                <button type="button" class="mini-link-btn" data-sm-act="toggle" data-sm-key="${esc(s.key)}">${s.enabled ? "停用" : "启用"}</button>
                ${!s.isBuiltin ? `<button type="button" class="mini-link-btn" data-sm-act="edit" data-sm-key="${esc(s.key)}">编辑</button><button type="button" class="mini-link-btn muted" data-sm-act="delete" data-sm-key="${esc(s.key)}">删除</button>` : ""}
            </div>` : ""}
          </div>`;
        }).join("")}
      </div>`;

    if (adm) renderForm();
    bindEvents(sources);
  }

  return { render };
}
