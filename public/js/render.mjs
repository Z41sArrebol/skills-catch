import { esc, safeUrl, icon, fmtNum, fmtDate, PLATFORM_META } from "./common.mjs";
import { renderCoverArt } from "./cover.mjs";

export function scorePillHtml(skill, isSearch, sort = "hot") {
  if (isSearch && skill.scores) {
    const sc = skill.scores;
    if (sort === "semantic") {
      const tip = "相关度 " + sc.relevance + "（综合分 " + sc.total + " = 语义×65% + 信誉×14% + 社区推荐×10% + 活跃×6% + 质量×5%）";
      return `<span class="score-pill ${sc.relevance >= 60 ? "high" : (sc.relevance >= 40 ? "mid" : "")}" title="${esc(tip)}">相关 <b>${sc.relevance}</b></span>`;
    }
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

export function skillCardHtml(skill, idx, isSearch, ctx) {
  const { catByKey, upvoted, saved } = ctx;
  const cat = catByKey(skill.category);
  const plats = (skill.platforms || []).slice(0, 3).map((p) => `<span title="${esc(PLATFORM_META[p]?.label || p)}">${esc(PLATFORM_META[p]?.mark || p.slice(0, 2).toUpperCase())}</span>`).join("");
  const tags = (skill.tags || []).slice(0, 3).map((t) => esc(String(t).toUpperCase())).join(" · ");
  const caps = skill.capabilities || {};
  const capItems = caps.items || {};
  const capChips = [];
  if (caps.offlineSafe && caps.offlineBasis === "checked") capChips.push(`<span class="dep-chip ok-cap">免联网</span>`);
  else if (caps.offlineSafe) capChips.push(`<span class="dep-chip">未见联网标签</span>`);
  else capChips.push(`<span class="dep-chip risk">需联网</span>`);
  if (capItems.shell?.present) capChips.push(`<span class="dep-chip">${capItems.shell.status === "checked" ? "Shell" : "脚本(推断)"}</span>`);
  if (capItems.credentials?.present) capChips.push(`<span class="dep-chip risk">凭据</span>`);
  if (skill.availability && skill.availability !== "active") capChips.push(`<span class="dep-chip risk">路径待核</span>`);
  const deps = capChips.length ? capChips.join("") : (skill.deps || []).slice(0, 2).map((d) => `<span class="dep-chip">${esc(d)}</span>`).join("");
  const isWeak = isSearch && skill.matchStrength === "weak";
  const matchedHtml = isSearch && skill.matchedTerms && skill.matchedTerms.length
    ? `<div class="matched-row">${skill.matchedTerms.slice(0, 4).map((m) => `<span class="mt-tag">${esc(m)}</span>`).join("")}${(skill.unmetConstraints || []).length ? `<span class="mt-unmet">未满足：${esc(skill.unmetConstraints.join("、"))}</span>` : ""}</div>`
    : "";
  const bodyMatchHtml = isSearch && skill.bodyMatch?.excerpt
    ? `<div class="body-match" title="${esc(skill.bodyMatch.excerpt)}"><span class="bm-sec">正文·${esc(skill.bodyMatch.sectionLabel || "证据")}</span><span class="bm-txt">${esc(skill.bodyMatch.excerpt)}</span></div>`
    : "";
  const reason = isSearch && skill.reason && !skill.matchedTerms?.length && !bodyMatchHtml ? `<div class="card-reason ${isWeak ? "weak" : ""}">${esc(skill.reason)}</div>` : "";
  const upActive = upvoted.has(skill.id) ? "active" : "";
  const svActive = saved.has(skill.id) ? "active" : "";

  return `<article class="skill-card ${isWeak ? "weak-match" : ""}" data-id="${esc(skill.id)}">
    <div class="card-cover" data-open="${esc(skill.id)}" tabindex="0" role="button" aria-label="查看 ${esc(skill.name)} 详情">
      ${renderCoverArt(skill, cat)}
      <div class="cover-num"><i style="background:${cat.color}"></i>#${String(idx + 1).padStart(2, "0")}</div>
      <div class="cover-src">${plats}</div>
      <div class="cover-quick"><button class="cq-btn" data-copy="${esc(skill.installCmd)}" title="复制安装命令">${icon("copy", 13)} 复制命令</button></div>
    </div>
    <div class="card-body">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px">
        <div class="card-tags" style="margin-bottom:0">${tags || esc(cat.en.toUpperCase())}</div>
        ${scorePillHtml(skill, isSearch, ctx.sort)}
      </div>
      <h3 class="card-title" data-open="${esc(skill.id)}" tabindex="0" role="button" title="${esc(skill.name)}">${esc(skill.name)}</h3>
      <div class="card-repo-line" title="${esc(skill.repo + " / " + skill.path)}">${esc(skill.repo)}</div>
      <p class="card-summary">${esc(skill.summary)}</p>
      ${bodyMatchHtml}
      ${matchedHtml}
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

function renderAssetLines(caps) {
  const scripts = Array.isArray(caps.referencedScripts) ? caps.referencedScripts : [];
  const pkgs = Array.isArray(caps.externalPackages) ? caps.externalPackages : [];
  const fmtList = (list) => list.slice(0, 4).map((x) => "<code>" + esc(x) + "</code>").join(" ") + (list.length > 4 ? ` <span title="${esc(list.join(", "))}">等 ${list.length} 项</span>` : "");
  return [
    scripts.length ? `<div class="cap-scope-assets"><span>正文引用脚本</span><div>${fmtList(scripts)}</div></div>` : "",
    pkgs.length ? `<div class="cap-scope-assets"><span>正文安装依赖</span><div>${fmtList(pkgs)}</div></div>` : "",
  ].join("");
}

export function renderCapabilitySection(s) {
  const caps = s.capabilities || {};
  const items = caps.items || {};
  const statusMeta = {
    checked: { label: "正文已检出", cls: "st-checked" },
    inferred: { label: "模型标签推断", cls: "st-inferred" },
    not_found: { label: "正文未提及", cls: "st-notfound" },
    unchecked: { label: "未检查", cls: "st-unchecked" },
  };
  const keys = ["network", "shell", "fs", "browser", "credentials"];
  const evidence = Array.isArray(caps.evidence) ? caps.evidence : [];
  const rows = keys.map((k) => {
    const it = items[k] || { label: k, present: false, status: "unchecked" };
    const st = statusMeta[it.status] || statusMeta.unchecked;
    const evs = evidence.filter((e) => e.capability === k).slice(0, 2);
    return `<div class="cap-row">
      <div class="cap-top">
        <span class="cap-name">${esc(it.label)}</span>
        <span class="cap-status ${st.cls}">${st.label}</span>
      </div>
      ${evs.length ? `<ul class="cap-ev-list">${evs.map((e) => `<li><code>L${e.lineNumber}</code> ${esc(e.line)}</li>`).join("")}</ul>` : ""}
    </div>`;
  }).join("");
  return `<div class="d-section">
    <div class="d-label">能力与安全依据</div>
    <div class="cap-offline-line">
        <span class="cap-status ${caps.offlineSafe && caps.offlineBasis === "checked" ? "st-checked" : (caps.offlineSafe ? "st-unchecked" : "st-inferred")}">${caps.offlineSafe ? (caps.offlineBasis === "checked" ? "正文未见联网证据" : "标签推断免联网") : "需要联网或凭据"}</span>
      <span>${esc(caps.basis || "静态提取")}</span>
    </div>
    <div class="cap-list">${rows}</div>
      <div class="cap-scope">
        <div class="cap-scope-line">${caps.checked === false ? "未读取到完整 SKILL.md 正文，仅参考模型标签" : "已检查 SKILL.md 正文"} · 未检查仓库脚本、二进制与外部依赖内部行为</div>
        ${renderAssetLines(caps)}
        <div class="cap-scope-note">「正文未提及」仅表示正文文本未出现对应证据，不代表脚本无该行为</div>
      </div>
    ${s.security ? `<div class="sec-note">${icon("alert-triangle", 15)}<span>模型推断的安全说明（未替代脚本审计）：${esc(s.security)}</span></div>` : ""}
  </div>`;
}

