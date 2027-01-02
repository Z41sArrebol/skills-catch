import { esc, icon, fmtNum } from "./common.mjs";

export function scorePillHtml(skill, isSearch, sort = "hot") {
  if (skill.bridgeKind || skill.matchTier === "bridge") return "";
  if (isSearch && skill.scores) {
    const sc = skill.scores;
    if (sort === "semantic") {
      const tip = `语义相关度 ${sc.relevance}（当前按此项排序）；综合匹配分 ${sc.total}`;
      return `<span class="score-inline" title="${esc(tip)}">语义相关度 ${sc.relevance}</span>`;
    }
    const tip = `综合匹配分 ${sc.total}（需求相关性 ${sc.relevance}）：0.65 × 需求相关性 + 0.35 × 质量信誉分`;
    return `<span class="score-inline ${sc.total >= 75 ? "is-strong" : ""}" title="${esc(tip)}">综合匹配分 ${sc.total}</span>`;
  }
  return "";
}

export function skillTrustBadges(skill, isSearch, compact = true) {
  const badges = [];
  if (isSearch && skill.matchTier) {
    const tierMap = {
      direct: ["直接解决", "trust-direct", "覆盖当前任务的核心能力与格式约束"],
      partial: ["部分满足", "trust-partial", "能解决任务的一部分，但未完全覆盖全部要求（详见同行提示）"],
      reference: ["相关参考", "trust-ref"],
      bridge: ["衔接推荐", "trust-ref"],
    };
    const t = tierMap[skill.matchTier];
    if (t) badges.push(`<span class="trust-tag ${t[1]}" title="${esc(t[2] || "任务相关度分层")}">${t[0]}</span>`);
  }
  if (compact) {
    const risk = skill.riskLevel || skill.risk?.level || "";
    const state = skill.verification?.state || skill.verificationState || "";
    if (risk === "high") badges.push(`<span class="trust-tag trust-bad">高风险</span>`);
    else if (state === "needs_review") badges.push(`<span class="trust-tag trust-warn">待复核</span>`);
    else if (skill.installVerified || state === "install_verified") badges.push(`<span class="trust-tag trust-ok" title="复制文件安装流程已验证">已实测</span>`);
    return badges.join("");
  }
  const state = skill.verification?.state || skill.verificationState || "";
  if (skill.installVerified || state === "install_verified") badges.push(`<span class="tb-badge tb-ok" title="文件复制流程已在隔离子进程验证通过，不代表代码安全审计">${icon("check-circle", 11)} 复制实测</span>`);
  else if (state === "install_checked") badges.push(`<span class="tb-badge tb-info" title="安装命令已通过静态检查（未执行真实安装）">静态已检</span>`);
  else if (state === "needs_review") badges.push(`<span class="tb-badge tb-bad">待复核</span>`);
  else if (state === "stale") badges.push(`<span class="tb-badge tb-warn">待复验</span>`);

  const risk = skill.riskLevel || skill.risk?.level || "";
  if (risk === "high") badges.push(`<span class="tb-badge tb-bad" title="静态扫描或第三方审计检出高危风险">${icon("shield", 11)} 高风险</span>`);
  else if (risk === "caution" && badges.length < 3) badges.push(`<span class="tb-badge tb-warn" title="检出需注意的命令、外链或未审计脚本">需注意</span>`);
  return badges.length ? badges.slice(0, 3).join("") : "";
}

export function socialProofHtml(skill) {
  const fb = skill.feedback || {};
  const rec = Number(fb.thirdPartyRecommend || 0);
  const cav = Number(fb.thirdPartyCaveat || 0);
  const firstItem = (fb.items || []).find((i) => i.relation === "third_party" && i.stance !== "neutral") || (fb.items || [])[0];
  const quoteTip = firstItem ? ` 代表原话：“${String(firstItem.quote || "").slice(0, 90)}”` : "";
  if (rec > 0 || cav > 0) {
    const parts = [];
    if (rec > 0) parts.push(`<span class="sp-rec">${rec} 人推荐</span>`);
    if (cav > 0) parts.push(`<span class="sp-cav">${cav} 人反馈问题</span>`);
    return `<span class="card-social-proof has-data" title="${esc("独立第三方评价（去重后）" + quoteTip)}">${icon(cav > rec ? "message-circle" : "thumbs-up", 12)} ${parts.join('<span class="sp-sep">·</span>')}</span>`;
  }
  if (fb.selfPromo) {
    return `<span class="card-social-proof is-self" title="当前口碑主要来自技能作者本人的自荐帖，尚无独立第三方使用评价">${icon("user", 12)} 作者自荐</span>`;
  }
  const mc = Number(skill.mentionsCount || 0);
  if (mc > 0) {
    return `<span class="card-social-proof" title="有社区帖子提及该技能或所在仓库，暂未提炼出带原话的独立评价">${icon("message-circle", 12)} ${mc} 条社区提及</span>`;
  }
  return `<span class="card-social-proof is-empty" aria-hidden="true"></span>`;
}

export function skillCardHtml(skill, idx, isSearch, ctx) {
  const { catByKey, saved } = ctx;
  const cat = catByKey(skill.category);
  const isWeak = isSearch && skill.matchStrength === "weak";
  const summaryText = String(skill.summary || "").replace(/\s*->\s*/g, "，").replace(/\s+/g, " ").trim();
  const bodyMatchHtml = isSearch && skill.bodyMatch?.excerpt
    ? `<span class="ev-txt" title="${esc(skill.bodyMatch.excerpt)}">正文：${esc(skill.bodyMatch.excerpt)}</span>`
    : "";
  const matchedHtml = !bodyMatchHtml && isSearch && skill.matchedTerms && skill.matchedTerms.length
    ? `<span class="ev-txt" title="${esc(skill.matchedTerms.slice(0, 4).join("、"))}">命中：${skill.matchedTerms.slice(0, 3).map((m) => esc(m)).join(" · ")}</span>`
    : "";
  const unmetList = isSearch && Array.isArray(skill.unmetConstraints) ? skill.unmetConstraints.filter(Boolean) : [];
  const unmetHtml = unmetList.length
    ? (() => {
        const shortText = unmetList.slice(0, 2).map((u) => (/^缺\s/.test(u) ? u.replace(/^缺\s*/, "") : u)).join("、");
        const fullText = unmetList.slice(0, 3).map((u) => (/^缺\s/.test(u) ? u : `缺 ${u}`)).join("；");
        return `<span class="ev-txt ev-unmet" title="未满足：${esc(fullText)}">缺：${esc(shortText)}</span>`;
      })()
    : (isSearch && skill.matchTier === "partial"
      ? `<span class="ev-txt ev-partial-note" title="与需求部分匹配，未覆盖全部细节，请结合摘要和正文确认">需确认细节</span>`
      : "");
  const originHtml = isSearch && skill.fromHistory
    ? `<span class="ev-txt ev-hist" title="${esc(skill.historySourceQuery ? `相似需求「${skill.historySourceQuery}」中验证有效` : "在历史相似需求中反复被验证有效")}">经验复用</span>`
    : (isSearch && skill.semanticMatch && !bodyMatchHtml && !matchedHtml
      ? `<span class="ev-txt ev-sem" title="通过本地语义向量模型匹配，含义与需求相近">语义相近</span>`
      : "");
  const svActive = saved.has(skill.id) ? "active" : "";
  const detailUrl = `/skill/${encodeURIComponent(skill.id)}`;
  const skillUrl = `${location.origin}${detailUrl}`;
  const badgesHtml = skillTrustBadges(skill, isSearch, true);
  const evidenceText = bodyMatchHtml || matchedHtml;
  const bridgeHtml = skill.bridgeKind && skill.reason
    ? `<span class="ev-txt" title="${esc(skill.reason)}">${esc(skill.reason)}</span>`
    : "";
  const clientList = Array.isArray(skill.clients) ? skill.clients.filter(Boolean) : [];
  const clientsText = clientList.length
    ? `适用 ${clientList.slice(0, 2).map((c) => esc(c)).join(" / ")}${clientList.length > 2 ? ` 等 ${clientList.length} 端` : ""}`
    : "CLI 一键安装";
  const showInlineBadges = !isSearch && badgesHtml;
  const compactEvidenceParts = skill.bridgeKind || skill.matchTier === "bridge"
    ? [badgesHtml, bridgeHtml].filter(Boolean)
    : unmetList.length
      ? [badgesHtml, unmetHtml]
      : [badgesHtml, evidenceText, unmetHtml || originHtml].filter(Boolean);
  const evidenceParts = compactEvidenceParts;
  const subLine = isSearch
    ? `<div class="card-evidence" aria-hidden="${evidenceParts.length ? "false" : "true"}">${evidenceParts.join(`<span class="ev-sep">·</span>`)}</div>`
    : "";
  const copyLabel = skill.installCmd
    ? `复制安装命令：${skill.installCmd}`
    : `暂未提取到安装命令，可复制 Skill 链接：${skillUrl}`;

  return `<article class="skill-card ${isWeak ? "weak-match" : ""}" data-id="${esc(skill.id)}">
    <div class="card-main">
      <div class="card-head-line">
        <h3 class="card-title"><a href="${esc(detailUrl)}" data-open="${esc(skill.id)}" title="${esc(skill.name)}">${esc(skill.name)}</a></h3>
        ${scorePillHtml(skill, isSearch, ctx.sort)}
      </div>
      <a class="card-click-area" href="${esc(detailUrl)}" data-open="${esc(skill.id)}" aria-label="查看 ${esc(skill.name)} 详情">
        <span class="card-repo-line" title="${esc(skill.repo + " / " + skill.path)}"><span class="repo-name">${esc(skill.repo)}</span>${showInlineBadges ? `<span class="repo-badges">${badgesHtml}</span>` : ""}</span>
        <span class="card-summary">${esc(summaryText)}</span>
        <span class="card-compat" title="${esc(clientList.join("、") || "CLI 一键安装")}">${icon("check", 11)} ${clientsText}</span>
      </a>
    </div>
    ${subLine}
    <div class="card-social-line">${socialProofHtml(skill)}</div>
    <div class="card-foot">
      <div class="foot-left">
        <span class="foot-cat">${esc(cat.label)}</span>
        <span class="foot-meta" title="GitHub Stars">${icon("star", 12)} ${fmtNum(skill.stars)}</span>
      </div>
      <div class="foot-actions">
        <button type="button" class="card-link-btn" data-copy="${esc(skillUrl)}" data-copy-label="Skill 链接" title="复制本站详情页链接" aria-label="复制 ${esc(skill.name)} 的 Skill 链接">${icon("link", 12)}<span>链接</span></button>
        <button type="button" class="card-copy-btn" data-copy="${esc(skill.installCmd || "")}" data-copy-label="安装命令" ${!skill.installCmd ? "disabled" : ""} title="${esc(copyLabel)}" aria-label="${esc(copyLabel)}">${icon("terminal", 12)}<span>安装命令</span></button>
        <button type="button" class="mini-act ${svActive}" data-save="${esc(skill.id)}" title="收藏" aria-label="收藏 ${esc(skill.name)}" aria-pressed="${svActive ? "true" : "false"}">${icon("bookmark", 14)}</button>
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

