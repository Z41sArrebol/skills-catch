import { icon, esc, safeUrl, fmtNum, fmtDate, fmtDateTime, PLATFORM_META } from "./common.mjs";

const RISK_TONE = {
  low: { color: "#2f7a4f", bg: "rgba(47,122,79,0.08)", border: "rgba(47,122,79,0.28)" },
  caution: { color: "#9a6b25", bg: "rgba(154,107,37,0.08)", border: "rgba(154,107,37,0.28)" },
  high: { color: "#b3402a", bg: "rgba(179,64,42,0.08)", border: "rgba(179,64,42,0.28)" },
  unaudited: { color: "#746e64", bg: "rgba(116,110,100,0.08)", border: "rgba(116,110,100,0.25)" },
};

const VERIFY_TONE_CLS = { ok: "vb-ok", info: "vb-info", warn: "vb-warn", high: "vb-bad", muted: "vb-muted" };
const CLAIM_LABEL = { unclaimed: "未认领", requested: "认领审核中", claimed: "已认领（维护者）" };
const SEV_LABEL = { high: "高危", medium: "注意", low: "提示" };

function fmtBytes(n) {
  const v = Number(n || 0);
  if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + " MB";
  if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
  return v + " B";
}

function auditBadgeCls(risk) {
  if (risk === "critical" || risk === "high") return "ab-high";
  if (risk === "medium" || risk === "low") return "ab-mid";
  return "ab-safe";
}

function renderLadder(verification, skill) {
  const ladder = verification?.ladder || [];
  const lastAt = skill.lastVerifiedAt || skill.installVerifiedAt || verification?.installVerifiedAt;
  return `<details class="detail-fold detail-ladder-fold">
    <summary>核验过程与验证时间线（最后验证 ${esc(fmtDateTime(lastAt))}）</summary>
    <div class="detail-ladder">
    <div class="dl-steps">
      ${ladder.map((step, i) => `<span class="dl-step ${step.reached ? "reached" : ""}" title="${step.reached ? "已达成" : "未达成"}">${step.reached ? icon("check", 12) : `<i class="dl-num">${i + 1}</i>`}${esc(step.label)}</span>`).join("")}
    </div>
    <div class="dl-meta">
      <span class="vb-badge ${VERIFY_TONE_CLS[verification?.tone] || "vb-muted"}">${esc(verification?.label || "未知状态")}</span>
      <span>最后验证：${esc(fmtDateTime(lastAt))}</span>
      <span class="dl-desc">${esc(verification?.desc || "")}</span>
    </div>
    </div>
  </details>`;
}

function renderScenarios(s, data) {
  const fe = data.fieldEvidence || {};
  const depRows = (data.fieldEvidence?.deps || []).length
    ? data.fieldEvidence.deps
    : (s.deps || []).map((d) => ({ value: d, source: "依赖标签", lineNumber: null }));
  const clientEv = fe.clients || [];
  const envVars = (data.clientOptions || []).find((c) => c.id === "claude-code")?.envVars || [];
  const needs = (s.needs || []).slice(0, 4);
  const unsuitable = data.unsuitable || [];
  return `<section class="detail-box" data-section="scenarios">
    <div class="db-head"><h2>${icon("compass", 16)} 能帮你做什么</h2></div>
    <div class="db-subblock">
      <div class="db-k">典型需求（点击找同类）</div>
      <div class="need-chips">${needs.length ? needs.map((n) => `<button type="button" class="need-chip" data-detail-search="${esc(n)}">${esc(n)}</button>`).join("") : `<span class="db-muted">正文未单列需求示例，可参考上方摘要</span>`}</div>
    </div>
    ${depRows.length ? `<div class="sc-dep-line"><span class="sc-dep-label">运行依赖</span>${depRows.slice(0, 4).map((d) => `<span class="sc-dep-chip" title="${esc(d.snippet || d.source || "")}">${esc(d.value)}</span>`).join("")}</div>` : `<div class="sc-dep-line"><span class="sc-dep-label">运行依赖</span><span class="db-muted">未声明特殊依赖</span></div>`}
    ${depRows.length || envVars.length || clientEv.length || unsuitable.length || (s.tags || []).length ? `<details class="detail-fold">
      <summary>环境变量、适用边界与全部依赖</summary>
      <div class="detail-tag-row" style="margin-top:8px">${(s.tags || []).slice(0, 6).map((t) => `<span class="dt-tag">${esc(t)}</span>`).join("")}</div>
      ${depRows.length > 4 ? `<div class="dep-ev-list" style="margin-top:8px">${depRows.slice(4, 10).map((d) => `<div class="dep-ev-item"><span class="dep-ev-val">${esc(d.value)}</span><span class="ev-src ${d.lineNumber ? "has-line" : ""}" ${d.lineNumber ? `title="${esc(d.snippet || "")}"` : ""}>${d.lineNumber ? `正文 L${d.lineNumber}` : esc(d.source || "模型标签")}</span></div>`).join("")}</div>` : ""}
      ${envVars.length ? `<div class="db-subblock"><div class="db-k">环境变量 / API Key（需自行在本地配置）</div><div class="detail-tag-row">${envVars.map((v) => `<code class="env-chip">${esc(v)}</code>`).join("")}</div></div>` : ""}
      ${clientEv.length ? `<div class="db-subblock"><div class="db-k">声明兼容客户端</div><div class="dep-ev-list dep-ev-inline">${clientEv.slice(0, 6).map((c) => `<span class="ev-client-chip" title="${esc(c.snippet || "")}">${esc(c.value)}<i>${c.lineNumber ? "L" + c.lineNumber : (c.source || "").includes("模型") ? "模型标签" : esc(c.source || "")}</i></span>`).join("")}</div></div>` : ""}
      ${unsuitable.length ? `<div class="db-subblock unsuitable-block"><div class="db-k">不适合的场景</div><ul class="unsuit-list">${unsuitable.map((u) => `<li>${esc(u)}</li>`).join("")}</ul></div>` : ""}
    </details>` : ""}
  </section>`;
}

function renderIoExample(io) {
  const item = io || {};
  const cleanMd = (t) => String(t || "").replace(/\*\*/g, "").replace(/^#{1,4}\s+/gm, "").trim();
  const steps = (item.steps || []).map(cleanMd);
  const confirms = (item.confirmationPoints || []).map(cleanMd);
  const basisLabel = item.source === "body" ? "原文示例" : (item.source === "body_partial" ? "原文命令 + 整理" : "按正文结构整理");
  return `<section class="detail-box" data-section="io">
    <div class="db-head">
      <h2>${icon("file-text", 16)} 怎么用（输入输出参考）</h2>
      <span class="io-src-badge ${item.source === "body" ? "is-original" : ""}" title="该示例根据 SKILL.md 正文整理，非本站实机运行产生的输出">${esc(basisLabel)}</span>
    </div>
    <div class="io-table">
      <div class="io-row"><div class="io-k">用户输入</div><div class="io-v">${esc(cleanMd(item.userInput) || "暂无示例输入")}</div></div>
      <div class="io-row"><div class="io-k">产出结果</div><div class="io-v">${esc(cleanMd(item.expectedOutput) || "按技能约定产出结果")}</div></div>
    </div>
    ${steps.length || confirms.length ? `<details class="detail-fold">
      <summary>查看执行步骤与注意事项</summary>
      ${steps.length ? `<div class="io-steps-wrap"><div class="db-k">执行步骤</div><ol class="io-steps">${steps.slice(0, 8).map((st) => `<li>${esc(st)}</li>`).join("")}</ol></div>` : ""}
      ${confirms.length ? `<div class="io-steps-wrap"><div class="db-k">执行前确认</div><ul class="io-confirm">${confirms.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>` : ""}
    </details>` : ""}
  </section>`;
}

function renderInstall(s, data, clientId) {
  const opts = data.clientOptions || [];
  const cur = opts.find((o) => o.id === clientId) || opts[0] || { id: "claude-code", label: "Claude Code", supportedByCli: true };
  return `<details class="detail-fold detail-adv-install" data-section="install">
    <summary>安装详情：多客户端配置、落盘目录与文件复制实测记录</summary>
    <div class="adv-install-body">
      <div class="client-tabs" role="tablist" aria-label="目标客户端">
        ${opts.map((o) => `<button type="button" role="tab" aria-selected="${o.id === cur.id}" class="ct-tab ${o.id === cur.id ? "active" : ""}" data-client-tab="${esc(o.id)}">${esc(o.label)}</button>`).join("")}
      </div>
      ${cur.supportedByCli ? `<div class="path-kv-list">
        <div class="pkv-row"><span class="pkv-k">项目级目录</span><code class="pkv-path">${esc(cur.projectInstallPath || "")}</code><button type="button" class="mini-link-btn" data-detail-copy="${esc(cur.projectInstallPath || "")}" data-copy-label="目录路径">复制</button></div>
        <div class="pkv-row"><span class="pkv-k">全局目录</span><code class="pkv-path">${esc(cur.globalInstallPath || "")}</code><button type="button" class="mini-link-btn" data-detail-copy="${esc(cur.globalInstallPath || "")}" data-copy-label="目录路径">复制</button></div>
      </div>` : `<div class="dify-note">${icon("info-circle", 14)}<span>${esc(cur.note || "")}</span></div>`}
      <div class="install-subbar">
        <button type="button" class="mini-link-btn" id="detailPreviewExportBtn">${icon("eye", 13)} 预览 ${esc(cur.label)} 导出文件清单</button>
        <span class="db-muted">${data.bundleInfo?.hasBundle ? `已缓存完整目录 ${data.bundleInfo.fileCount} 个文件（${fmtBytes(data.bundleInfo.totalBytes)}）` : "完整目录将在下载时实时从仓库打包"}</span>
      </div>
      <div id="detailExportPreview" class="export-preview hidden"></div>
      ${renderInstallVerificationBox(s, data)}
      <div class="install-fb-row">
        <span>安装反馈</span>
        <button type="button" class="mini-link-btn fb-ok" data-install-fb="install_success">${icon("thumbs-up", 12)} 安装成功</button>
        <button type="button" class="mini-link-btn fb-bad" data-install-fb="install_fail">${icon("bug", 12)} 安装失败</button>
        <span class="install-fb-msg" id="installFbMsg"></span>
      </div>
    </div>
  </details>`;
}

function renderInstallVerificationBox(s, data) {
  const verification = data.verification || {};
  const ic = verification.installChecked || {};
  const iv = data.installVerify || {};
  const isVerified = verification.state === "install_verified" || (!!verification.installVerifiedAt && verification.installLastStatus !== "failed");
  const isFailed = verification.installLastStatus === "failed";

  if (isVerified) {
    const relDir = iv.installedTargets?.[0]?.relativeDir || "";
    const netNote = iv.networkDuringInstall === "blocked" ? "安装子进程已阻断出站网络" : "安装过程不执行仓库脚本";
    return `<div class="iv-box iv-pass">
      <div class="iv-title">${icon("check-circle", 14)} 文件复制实测通过 <span>${esc(fmtDateTime(verification.installVerifiedAt))}</span></div>
      <div class="iv-detail">官方 skills CLI（v${esc(iv.packageVersion || "1.x")}）在隔离子进程完成文件复制并核对 SKILL.md 落盘（${netNote}）；不代表脚本、外部依赖或代码安全已完成审计。</div>
      <div class="iv-meta"><span>落盘目录：<code>${esc(relDir)}/</code></span>${iv.installedFileCount ? `<span>共 ${iv.installedFileCount} 个文件</span>` : ""}${iv.extractedFileCount ? `<span>解压 ${iv.extractedFileCount} 个文件</span>` : ""}${iv.durationMs ? `<span>耗时 ${(iv.durationMs / 1000).toFixed(1)}s</span>` : ""}</div>
    </div>`;
  }
  if (isFailed) {
    return `<div class="iv-box iv-fail">
      <div class="iv-title">${icon("alert-circle", 14)} 最近一次安装流程验证未通过</div>
      <div class="iv-detail">${esc(s.installLastMessage || data.installVerify?.error || "安装未成功，建议核对仓库与技能选择器")}</div>
    </div>`;
  }
  const checks = ic.checks || [];
  return `<div class="iv-box iv-static">
    <div class="iv-title">${icon("shield", 14)} ${ic.ok !== false ? "安装命令静态检查通过（未实测文件复制）" : "安装命令静态检查未通过"}</div>
    ${(ic.issues || []).length ? `<div class="iv-issues">${ic.issues.map((x) => `<div>${esc(x)}</div>`).join("")}</div>` : ""}
    ${(ic.warnings || []).length ? `<div class="iv-warns">${ic.warnings.map((x) => `<div>${esc(x)}</div>`).join("")}</div>` : ""}
    ${!checks.length ? `<div class="iv-detail">已核对仓库与技能路径匹配，未执行真实安装。</div>` : ""}
  </div>`;
}

function renderTrustAndRisk(s, data) {
  const risk = data.risk || { level: s.riskLevel || "unaudited", label: "未审计", findings: [] };
  const findings = risk.findings || [];
  const bodyOnlyRisk = risk.level === "low"
    && Number(risk.scriptScan?.repoFilesScanned || 0) === 0
    && !findings.some((f) => f.source === "repo_file");
  const tone = RISK_TONE[risk.level] || RISK_TONE.unaudited;
  const tp = risk.thirdPartyAudit;
  const renderFinding = (f) => `<div class="rf-item">
    <div class="rf-top">
      <span class="rf-sev ${f.severity === "high" ? "sev-high" : "sev-med"}">${SEV_LABEL[f.severity] || "注意"}</span>
      <span class="rf-cat">${esc(f.category || f.label)}</span>
      <code class="rf-loc">${esc(f.file || "SKILL.md")}${f.lineNumber ? ":L" + f.lineNumber : ""}</code>
    </div>
    <div class="rf-label">${esc(f.label || "")}</div>
    ${f.excerpt ? `<code class="rf-excerpt">${esc(String(f.excerpt).slice(0, 160))}</code>` : ""}
  </div>`;

  const unauditedScripts = risk.unauditedScripts || [];
  const unauditedBinaries = risk.unauditedBinaries || [];
  const extPkgs = risk.externalPackages || [];
  const caps = s.capabilities || {};
  const capItems = caps.items || {};
  const capEvidence = caps.evidence || [];
  const capKeys = ["network", "shell", "fs", "browser", "credentials"];
  const capStatusText = { checked: "正文检出", inferred: "模型推断", not_found: "未提及", unchecked: "未检查" };
  const meta = data.meta || {};

  const rels = data.relations || [];
  const nonCanonRels = rels.filter((r) => r.type !== "canonical" && r.type !== "original_post" && r.type !== "discovery" && r.type !== "repost");
  const mergedCount = nonCanonRels.filter((r) => r.type === "mirror" || r.type === "variant").length;
  const mentions = data.mentions || [];
  const specificCount = mentions.filter((m) => m.scope !== "repo").length;
  const repoCount = mentions.length - specificCount;
  const feedback = s.feedback || { thirdPartyRecommend: 0, thirdPartyCaveat: 0, selfPromo: 0, items: [] };
  const fbItems = Array.isArray(feedback.items) ? feedback.items : [];
  const tpParts = [];
  if (Number(feedback.thirdPartyRecommend || 0) > 0) tpParts.push(`${feedback.thirdPartyRecommend} 人推荐`);
  if (Number(feedback.thirdPartyCaveat || 0) > 0) tpParts.push(`${feedback.thirdPartyCaveat} 人反馈问题`);
  const hasThirdPartyItem = fbItems.some((f) => f.relation === "third_party");
  const fbHeadline = tpParts.length
    ? `第三方反馈：${tpParts.join(" · ")}${feedback.selfPromo ? " · 含作者自荐" : ""}`
    : (hasThirdPartyItem ? "第三方使用经验" : "作者自荐");
  const STANCE_LABEL = { recommend: "推荐", caveat: "踩坑反馈", neutral: "使用经验" };
  const renderFeedbackItem = (f) => {
    const pm = PLATFORM_META[f.platform] || { short: f.platform || "社区", mark: "S" };
    const stanceLabel = f.relation === "self_promo" && f.stance === "caveat" ? "作者说明限制" : (STANCE_LABEL[f.stance] || "提及");
    const relLabel = f.relation === "self_promo" ? "作者本人" : "第三方用户";
    const body = f.caveat && f.stance === "caveat" ? `「${f.caveat}」` : "";
    return `<div class="fb-item">
      <div class="fb-head">
        <span class="fb-tag st-${esc(f.stance || "neutral")}">${stanceLabel}</span>
        <span class="fb-rel">${relLabel}</span>
        <span class="fb-src">${esc(pm.short)}${f.sourceKind === "reply" ? "回复" : "帖"}${f.author ? ` · @${esc(String(f.author).slice(0, 20))}` : ""}${f.likes ? ` · ${fmtNum(f.likes)} 赞` : ""}</span>
        <a class="inline-link fb-link" href="${esc(safeUrl(f.url))}" target="_blank" rel="noopener noreferrer" title="${esc(f.title || "查看原帖")}">原帖 ${icon("arrow-up-right", 11)}</a>
      </div>
      <blockquote class="fb-quote">${esc(f.quote)}</blockquote>
      ${f.scenario || body ? `<div class="fb-meta">${f.scenario ? `<span>场景：${esc(f.scenario)}</span>` : ""}${body ? `<span>${esc(body)}</span>` : ""}</div>` : ""}
    </div>`;
  };
  const renderMention = (m) => {
    const pm = PLATFORM_META[m.platform] || { short: m.platform, mark: "S" };
    const stats = [];
    if (m.likes != null && Number(m.likes) >= 0) stats.push(`${fmtNum(m.likes)} 赞`);
    if (m.comments != null && Number(m.comments) >= 0) stats.push(`${fmtNum(m.comments)} ${m.platform === "v2ex" ? "回复" : "评论"}`);
    if (!stats.length && m.platform !== "anthropic") stats.push(`${fmtNum(m.score || 0)} 分`);
    return `<div class="mention-compact">
      <div class="mc-head"><span class="platform-mark ${esc(m.platform)}">${esc(pm.mark)}</span><span>${esc(pm.short)}</span>${m.author ? `<span class="db-muted">@${esc(m.author)}</span>` : ""}<span class="mc-scope ${m.scope === "repo" ? "scope-repo" : "scope-specific"}">${m.scope === "repo" ? "推荐整个仓库" : "点名推荐"}</span><span class="mc-meta">${esc(stats.join(" · "))}${stats.length ? " · " : ""}${esc(fmtDate(m.created_at))}</span></div>
      <a class="mc-title" href="${esc(safeUrl(m.url))}" target="_blank" rel="noopener noreferrer">${esc(m.title || m.url)} ${icon("arrow-up-right", 11)}</a>
      ${m.note ? `<div class="mc-note">推荐理由：${esc(m.note)}</div>` : ""}
    </div>`;
  };

  return `<div class="detail-col-right">
    <section class="detail-box" data-section="trust">
      <div class="db-head"><h2>${icon("shield", 16)} 安全与可信度</h2></div>
      <div class="risk-banner" style="color:${tone.color};background:${tone.bg};border-color:${tone.border}">
        <div class="rb-top">${icon(risk.level === "low" ? "check-circle" : (risk.level === "high" ? "alert-triangle" : "info-circle"), 16)}<strong>${esc(risk.label || "未审计")}</strong>${bodyOnlyRisk ? `<span class="rb-scope-tag">仅正文初筛</span>` : ""}<span class="rb-counts">高危 ${risk.counts?.high ?? 0} · 注意 ${risk.counts?.medium ?? 0}</span></div>
        <div class="rb-desc">${esc(risk.desc || "")}</div>
      </div>
      ${tp ? `<div class="tp-audit">
        <div class="tp-head"><span>第三方安全审计</span><a href="${esc(safeUrl(tp.detailUrl))}" target="_blank" rel="noopener noreferrer">skills.sh 原页 ${icon("arrow-up-right", 11)}</a></div>
        <div class="tp-pills">${(tp.items || []).map((it) => `<a class="tp-pill ${auditBadgeCls(it.risk)}" href="${esc(safeUrl(it.url))}" target="_blank" rel="noopener noreferrer" title="${esc(it.provider)} 原始审计报告">${esc(it.provider.replace(" Agent Trust Hub", ""))}<b>${esc(it.riskLabel)}</b></a>`).join("")}</div>
      </div>` : ""}

      <div class="risk-quick-note">
        ${findings.length
          ? `${icon("alert-triangle", 13)} 静态规则命中 ${findings.length} 条风险点`
          : `${icon("check", 13)} 正文未命中危险命令规则`}
        <span class="rq-muted">· 未做行为审计：二进制 ${unauditedBinaries.length}、外部依赖包 ${extPkgs.length}${unauditedScripts.length ? `、未扫脚本 ${unauditedScripts.length}` : ""}</span>
      </div>
      ${Array.isArray(risk.allowedTools) && risk.allowedTools.length ? `<div class="us-note" style="margin-top:8px">frontmatter 预授权工具范围：${risk.allowedTools.slice(0, 10).map((t) => `<code>${esc(t)}</code>`).join(" ")}${risk.allowedTools.length > 10 ? ` 等 ${risk.allowedTools.length} 项` : ""}</div>` : ""}

      <details class="detail-fold">
        <summary>查看扫描命中证据与能力明细</summary>
        ${findings.length ? `<div class="rf-list" style="margin-top:8px">${findings.slice(0, 8).map(renderFinding).join("")}</div>` : ""}
        <div class="cap-mini-table">
          ${capKeys.map((k) => {
            const it = capItems[k] || { label: k, status: "unchecked", present: false };
            const evs = capEvidence.filter((e) => e.capability === k).slice(0, 1);
            return `<div class="cmr-row"><span class="cmr-name">${esc(it.label)}</span><span class="cmr-st st-${esc(it.status)}">${capStatusText[it.status] || it.status}</span><span class="cmr-ev">${evs.length ? `L${evs[0].lineNumber} ${esc(evs[0].line.slice(0, 54))}` : "—"}</span></div>`;
          }).join("")}
        </div>
        ${unauditedScripts.length || unauditedBinaries.length || extPkgs.length ? `<div class="us-list">${[...unauditedScripts, ...unauditedBinaries].slice(0, 6).map((x) => `<code>${esc(x)}</code>`).join(" ")}${extPkgs.length ? `<span>依赖：${esc(extPkgs.slice(0, 6).join("、"))}${extPkgs.length > 6 ? " 等" : ""}</span>` : ""}</div>` : ""}
        <div class="us-note">仓库文本脚本已扫 ${risk.scriptScan?.repoFilesScanned ?? 0} 个；「未提及」不代表脚本内无该行为。${s.security ? `<br>模型安全说明（非审计结论）：${esc(s.security)}` : ""}</div>
      </details>
    </section>

    <section class="detail-box" data-section="provenance">
      <div class="db-head"><h2>${icon("git-branch", 16)} 来源与社区推荐</h2></div>
      <div class="prov-grid">
        <div class="pv-item"><span>仓库</span><b><a class="inline-link" href="${esc(safeUrl(meta.githubFileUrl || s.githubUrl))}" target="_blank" rel="noopener noreferrer">${esc(s.repo)}</a></b></div>
        <div class="pv-item"><span>许可证</span><b>${meta.licenseUrl ? `<a href="${esc(safeUrl(meta.licenseUrl))}" target="_blank" rel="noopener noreferrer" class="inline-link">${esc(meta.license)}</a>` : esc(meta.license || "未声明")}</b></div>
        <div class="pv-item"><span>最近提交</span><b>${esc(fmtDate(s.pushedAt) || "未知")}${meta.repoArchived ? ` · <i class="warn-text">已归档</i>` : ""}</b></div>
        <div class="pv-item"><span>社区推荐</span><b>点名 ${specificCount} 条 · 仓库推荐 ${repoCount} 条</b></div>
      </div>

      ${fbItems.length ? `<div class="fb-summary-line"><span>${fbHeadline}</span><span class="db-muted">下方原话均已与原文核对</span></div>` : ""}
      ${fbItems.length ? `<div class="fb-list">${fbItems.slice(0, 4).map(renderFeedbackItem).join("")}</div>` : ""}
      ${fbItems.length > 4 ? `<details class="detail-fold"><summary>查看其余 ${fbItems.length - 4} 条评价原话</summary><div class="fb-list" style="margin-top:8px">${fbItems.slice(4).map(renderFeedbackItem).join("")}</div></details>` : ""}

      ${mentions.length ? `<div class="mc-list" style="margin-top:10px">${mentions.slice(0, fbItems.length ? 1 : 2).map(renderMention).join("")}</div>` : ""}
      ${!mentions.length && !fbItems.length ? `<div class="us-note" style="margin-top:8px">暂无社区帖子点名讨论该技能（来源为官方仓库枚举或 GitHub 检索）。</div>` : ""}

      <details class="detail-fold">
        <summary>版本出处、合并关系与 SKILL.md 原文</summary>
        <div class="prov-grid" style="margin-top:8px">
          <div class="pv-item"><span>作者 / 维护者</span><b>${esc(meta.author || "未知")} / ${esc(meta.maintainer || "未知")}</b></div>
          <div class="pv-item"><span>Commit</span><b>${meta.commitSha ? `<a class="inline-link mono" href="https://github.com/${esc(s.repo)}/commit/${esc(meta.commitSha)}" target="_blank" rel="noopener noreferrer">${esc(meta.commitShort)}</a>` : "未锁定（HEAD）"}</b></div>
          <div class="pv-item"><span>仓库内路径</span><b class="prov-path">${esc(s.path)}</b></div>
          <div class="pv-item"><span>抓取 / 认领状态</span><b>${esc(fmtDateTime(meta.firstFetchedAt))} · ${esc(CLAIM_LABEL[meta.claimStatus] || "未认领")}</b></div>
        </div>
        ${nonCanonRels.length ? `<div class="rel-mini-list" style="margin-top:8px">${nonCanonRels.slice(0, 8).map((r) => `<div class="rel-mini-row">
          <span class="rel-type">${esc(r.label)}</span>
          ${r.id && r.id !== s.id ? `<button type="button" class="inline-link-btn" data-detail-open="${esc(r.id)}" title="${esc(r.detail || "")}">${esc(r.repo || r.title || r.id)}</button>` : (r.postUrl ? `<a class="inline-link" href="${esc(safeUrl(r.postUrl))}" target="_blank" rel="noopener noreferrer">${esc(r.repo || r.title || "查看原帖")}</a>` : `<span class="rel-repo">${esc(r.repo || "")}</span>`)}
        </div>`).join("")}</div>` : ""}
        ${mentions.length > (fbItems.length ? 1 : 2) ? `<div class="mc-list" style="margin-top:8px">${mentions.slice(fbItems.length ? 1 : 2).map(renderMention).join("")}</div>` : ""}
        <pre class="detail-md-pre">${esc((s.skillMd || "").slice(0, 30000))}</pre>
      </details>
    </section>
  </div>`;
}

function renderGovernance(s, data) {
  const oc = data.openCounts || { invalid: 0, risk: 0 };
  const myReports = data.myReports || [];
  const related = data.related || [];
  return `<div class="detail-governance" data-section="governance">
    <div class="dg-left">
      <div class="dg-btns">
        <button type="button" class="pill-btn ghost" data-report-kind="risk">${icon("shield", 13)} 报告风险</button>
        <button type="button" class="pill-btn ghost" data-report-kind="broken">${icon("alert-circle", 13)} 报告失效</button>
        <button type="button" class="pill-btn ghost" data-report-kind="correction">${icon("edit", 13)} 纠错</button>
        <button type="button" class="pill-btn ghost" data-report-kind="takedown">${icon("archive", 13)} 申请下架</button>
        ${(oc.invalid || oc.risk) ? `<span class="dg-open-counts">未结：${(oc.invalid || 0) + (oc.risk || 0)}</span>` : ""}
      </div>
      ${myReports.length ? `<div class="my-reports"><div class="my-rep-title">我的最近工单（点击刷新进度）</div>${myReports.map((r) => `<button type="button" class="my-rep-chip" data-ticket-refresh="${esc(r.ticket)}" title="${esc(r.adminNote ? "管理员备注：" + r.adminNote : r.detail || "")}"><code>${esc(r.ticket)}</code><span>${esc(r.kindLabel)}</span><b class="st-${esc(r.status)}">${esc(r.statusLabel)}</b></button>`).join("")}</div>` : ""}
    </div>
    ${related.length ? `<div class="dg-right">
      <div class="db-k">同类技能</div>
      <div class="rel-chip-row">${related.slice(0, 6).map((r) => `<button type="button" class="rel-chip" data-detail-open="${esc(r.id)}" title="${esc(r.summary || "")}">${icon("package", 12)}<span>${esc(r.name)}</span></button>`).join("")}</div>
    </div>` : ""}
  </div>`;
}

export function renderDetailSkeleton(root) {
  root.innerHTML = `<div class="detail-wrap">
    <div class="detail-topbar"><div class="sk-line" style="width:180px;height:28px"></div></div>
    <div class="detail-hero"><div class="sk-line" style="width:46%;height:24px"></div><div class="sk-line" style="width:85%;height:14px;margin-top:10px"></div></div>
    <div class="detail-cols">
      <div>${[1, 2, 3].map(() => `<div class="detail-box sk-box"><div class="sk-line" style="width:32%;height:16px"></div><div class="sk-line" style="width:96%;height:12px;margin-top:14px"></div><div class="sk-line" style="width:88%;height:12px;margin-top:8px"></div><div class="sk-line" style="width:92%;height:80px;margin-top:12px"></div></div>`).join("")}</div>
      <div>${[1, 2].map(() => `<div class="detail-box sk-box"><div class="sk-line" style="width:30%;height:16px"></div><div class="sk-line" style="width:100%;height:140px;margin-top:12px"></div></div>`).join("")}</div>
    </div>
  </div>`;
}

export function renderDetailError(root, message, { missing = false } = {}) {
  root.innerHTML = `<div class="detail-wrap">
    <div class="detail-notfound" data-ssr-client-missing="${missing ? "1" : "0"}">
      <div class="dnf-icon">${icon(missing ? "inbox" : "alert-circle", 28)}</div>
      <h1>${missing ? "未找到该 Skill 或已下架" : "详情加载失败"}</h1>
      <p>${esc(message || "请检查链接是否正确，或返回技能库浏览其他已收录的 Skill。")}</p>
      <button type="button" class="pill-btn" id="detailNotFoundBackBtn">${icon("arrow-left", 14)} 返回技能库</button>
    </div>
  </div>`;
  root.querySelector("#detailNotFoundBackBtn")?.addEventListener("click", () => window.dispatchEvent(new CustomEvent("sc:detail-back")));
}

export function renderDetailView(root, data, ui = {}, handlers = {}) {
  const s = data.skill;
  const clientId = ui.clientId || "claude-code";
  const curClient = (data.clientOptions || []).find((o) => o.id === clientId) || (data.clientOptions || [])[0] || { id: clientId, label: "Claude Code", supportedByCli: true, command: s.installCmd || "" };
  const primaryCmd = curClient.command || s.installCmd || "";
  const cat = ui.categoryLabel || s.category || "技能";
  const verification = data.verification || {};
  const risk = data.risk || {};
  const riskBadgeCls = risk.level === "high" ? "vb-bad" : (risk.level === "caution" ? "vb-warn" : (risk.level === "low" ? "vb-ok" : "vb-muted"));
  const upActive = ui.upvoted?.has(s.id) ? "active" : "";
  const svActive = ui.saved?.has(s.id) ? "active" : "";
  const opts = data.clientOptions || [];
  const originLabel = verification.installOrigin === "original"
    ? "原文提取命令"
    : (verification.installOrigin === "generated" ? "官方 CLI 命令" : "安装命令");

  root.innerHTML = `<div class="detail-wrap" data-skill-id="${esc(s.id)}">
    <div class="detail-topbar">
      <div class="dt-left">
        <button type="button" class="pill-btn ghost dt-back-btn" id="detailBackBtn">${icon("arrow-left", 14)} 返回列表</button>
        <span class="dt-crumb"><span>${esc(cat)}</span><i>/</i><span class="mono">${esc(s.repo)}</span></span>
      </div>
      <div class="dt-actions">
        <button type="button" class="pill-btn ghost" id="detailShareBtn">${icon("link", 13)} 复制链接</button>
        <a class="pill-btn ghost" id="detailGithubBtn" href="${esc(safeUrl(s.githubUrl))}" target="_blank" rel="noopener noreferrer">${icon("git-branch", 14)} GitHub</a>
        <button type="button" class="pill-btn ghost ${upActive}" data-up="${esc(s.id)}" title="有用" aria-label="有用" aria-pressed="${upActive ? "true" : "false"}">${icon("thumbs-up", 13)} <span>${upActive ? "已标有用" : "有用"}</span></button>
        <button type="button" class="pill-btn ghost ${svActive}" data-save="${esc(s.id)}" title="收藏" aria-label="收藏" aria-pressed="${svActive ? "true" : "false"}">${icon("bookmark", 13)}</button>
      </div>
    </div>

    <div class="detail-hero">
      <div class="dh-title-row">
        <h1>${esc(s.name)}</h1>
        <div class="dh-badges">
          <span class="vb-badge ${VERIFY_TONE_CLS[verification.tone] || "vb-muted"}">${esc(verification.short || verification.label || "未知")}</span>
          <span class="vb-badge ${riskBadgeCls}">${esc(risk.label || "未审计")}</span>
          <span class="dh-stars">${icon("star", 13)} ${fmtNum(s.stars)}</span>
        </div>
      </div>
      <p class="dh-lead">${esc(s.summary || "暂无摘要")}</p>
      ${verification.state === "needs_review" || verification.state === "stale" || verification.state === "deleted" ? `<div class="verify-alert-line">${icon("alert-triangle", 13)} 当前非「正常可用」状态：${esc(verification.desc || verification.label)}</div>` : ""}
    </div>

    <section class="hero-install-card" id="installSectionBox" data-section="install">
      <div class="hic-head">
        <div class="hic-label">安装到客户端 <span class="hic-origin">${esc(originLabel)}</span></div>
        <div class="client-tabs hic-tabs" role="tablist" aria-label="目标客户端">
          ${opts.map((o) => `<button type="button" role="tab" aria-selected="${o.id === curClient.id}" class="ct-tab ${o.id === curClient.id ? "active" : ""}" data-client-tab="${esc(o.id)}">${esc(o.label)}</button>`).join("")}
        </div>
      </div>
      ${curClient.supportedByCli
        ? `<div class="hic-cmd-row">
            <code class="hic-cmd" id="detailMainCmd" title="${esc(primaryCmd)}">${esc(primaryCmd)}</code>
            <button type="button" class="dqi-copy hic-copy" id="detailHeroCopyBtn" data-copy-text="${esc(primaryCmd)}" ${!curClient.supportedByCli ? "disabled" : ""}>${icon("copy", 14)} 复制安装命令</button>
          </div>`
        : `<div class="dify-note">${icon("info-circle", 14)}<span>${esc(curClient.note || "该客户端暂不支持 CLI 一键安装，可导出配置文件导入。")}</span></div>`}
      <div class="hic-subrow">
        <span class="hic-note">${esc(curClient.supportedByCli ? "在终端执行即可写入当前项目；粘贴前可先核对命令。" : "")}</span>
        <div class="hic-links">
          <a class="dqi-link" id="detailDlSkillBtn" href="/api/skills/${encodeURIComponent(s.id)}/download/skill-md">${icon("download", 12)} SKILL.md</a>
          ${curClient.supportedByCli ? `<a class="dqi-link" id="detailDlBundleBtn" href="/api/skills/${encodeURIComponent(s.id)}/download/bundle">${icon("files", 12)} 完整目录</a>` : ""}
          <a class="dqi-link" id="detailExportClientBtn" href="/api/skills/${encodeURIComponent(s.id)}/export?client=${encodeURIComponent(curClient.id)}&download=1" aria-label="导出 ${esc(curClient.label)} 配置"><span class="exp-full">导出 ${esc(curClient.label)} 配置</span><span class="exp-short">导出配置</span></a>
          <a class="dqi-link" href="#installAdvancedBox" id="detailJumpInstallDetail">安装详情 ${icon("chevron-down", 11)}</a>
        </div>
      </div>
    </section>

    ${renderLadder(verification, s)}

    <div class="detail-cols">
      <div class="detail-col-left">
        ${renderScenarios(s, data)}
        ${renderIoExample(data.ioExample)}
        ${renderInstall(s, data, clientId)}
      </div>
      ${renderTrustAndRisk(s, data)}
    </div>

    ${renderGovernance(s, data)}
  </div>`;

  bindDetailLocalEvents(root, data, ui, handlers);
}

function bindDetailLocalEvents(root, data, ui, handlers) {
  const s = data.skill;
  const getCurClient = () => (data.clientOptions || []).find((o) => o.id === (ui.clientId || "claude-code")) || data.clientOptions?.[0] || { id: "claude-code", label: "Claude Code", supportedByCli: true };

  root.querySelector("#detailBackBtn")?.addEventListener("click", () => handlers.onBack?.());
  root.querySelector("#detailShareBtn")?.addEventListener("click", () => {
    const url = location.origin + "/skill/" + encodeURIComponent(s.id);
    handlers.onCopy?.(url, "Skill 链接");
    handlers.onTrack?.("detail_share", { skillId: s.id });
  });
  root.querySelector("#detailGithubBtn")?.addEventListener("click", () => handlers.onTrack?.("open_github", { skillId: s.id }));

  root.querySelectorAll("[data-client-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextClient = btn.dataset.clientTab;
      if (nextClient === ui.clientId) return;
      const next = (data.clientOptions || []).find((o) => o.id === nextClient);
      if (!next) return;
      ui.clientId = nextClient;

      root.querySelectorAll(".hic-tabs [data-client-tab]").forEach((t) => {
        const active = t.dataset.clientTab === next.id;
        t.classList.toggle("active", active);
        t.setAttribute("aria-selected", active ? "true" : "false");
      });
      const installCard = root.querySelector("#installSectionBox");
      const cmdRow = installCard?.querySelector(".hic-cmd-row");
      const cmdCode = installCard?.querySelector("#detailMainCmd");
      const heroCopy = installCard?.querySelector("#detailHeroCopyBtn");
      const expLink = installCard?.querySelector("#detailExportClientBtn");
      installCard?.querySelector(".dify-note")?.remove();
      if (next.supportedByCli) {
        const cmd = next.command || s.installCmd || "";
        if (cmdCode) { cmdCode.textContent = cmd; cmdCode.title = cmd; }
        if (heroCopy) { heroCopy.dataset.copyText = cmd; heroCopy.disabled = !cmd; }
        cmdRow?.classList.remove("hidden");
      } else {
        cmdRow?.insertAdjacentHTML("afterend", `<div class="dify-note">${icon("info-circle", 14)}<span>${esc(next.note || "该客户端暂不支持 CLI 一键安装，可导出配置文件导入。")}</span></div>`);
        cmdRow?.classList.add("hidden");
      }
      if (expLink) {
        expLink.href = "/api/skills/" + encodeURIComponent(s.id) + "/export?client=" + encodeURIComponent(next.id) + "&download=1";
        expLink.setAttribute("aria-label", "导出 " + next.label + " 配置");
        const full = expLink.querySelector(".exp-full");
        if (full) full.textContent = "导出 " + next.label + " 配置";
      }

      const advBox = root.querySelector(".detail-adv-install");
      if (advBox) {
        const wasOpen = advBox.open;
        const pvOld = root.querySelector("#detailExportPreview");
        const previewOpen = pvOld && !pvOld.classList.contains("hidden");
        const previewLoaded = pvOld?.dataset.loaded === "1";
        const previewHtml = pvOld?.innerHTML || "";
        const tmp = document.createElement("div");
        tmp.innerHTML = renderInstall(s, data, next.id).trim();
        const nextAdv = tmp.firstElementChild;
        nextAdv.open = wasOpen;
        advBox.replaceWith(nextAdv);
        if (previewOpen) {
          const pv = nextAdv.querySelector("#detailExportPreview");
          if (pv) {
            pv.classList.remove("hidden");
            if (previewLoaded) { pv.dataset.loaded = "1"; pv.innerHTML = previewHtml; }
          }
        }
        bindInstallAdvancedEvents(nextAdv, s, getCurClient, handlers);
      }
    });
  });

  root.querySelector("#detailHeroCopyBtn")?.addEventListener("click", (e) => {
    const cmd = e.currentTarget.dataset.copyText;
    if (!cmd) return;
    handlers.onCopy?.(cmd, "安装命令");
    handlers.onTrack?.("copy_install", { skillId: s.id });
  });

  root.querySelector("#detailJumpInstallDetail")?.addEventListener("click", (e) => {
    e.preventDefault();
    const adv = root.querySelector(".detail-adv-install");
    if (!adv) return;
    adv.open = true;
    adv.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  bindInstallAdvancedEvents(root.querySelector(".detail-adv-install") || root, s, getCurClient, handlers);

  root.querySelectorAll("[data-detail-search]").forEach((b) => {
    b.addEventListener("click", () => handlers.onSearch?.(b.dataset.detailSearch));
  });
  root.querySelectorAll("[data-detail-open]").forEach((b) => {
    b.addEventListener("click", () => handlers.onOpenSkill?.(b.dataset.detailOpen));
  });
  root.querySelectorAll("[data-report-kind]").forEach((b) => {
    b.addEventListener("click", () => handlers.onReport?.(s.id, b.dataset.reportKind));
  });
  root.querySelectorAll("[data-ticket-refresh]").forEach((b) => {
    b.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/reports/status?ticket=" + encodeURIComponent(b.dataset.ticketRefresh)).then((r) => r.json());
        if (res.report) {
          b.querySelector("b").textContent = res.report.statusLabel;
          b.title = res.report.adminNote ? "管理员备注：" + res.report.adminNote : "暂无管理员备注";
          handlers.onToast?.("工单 " + res.report.ticket + "：" + res.report.statusLabel + (res.report.adminNote ? "（" + res.report.adminNote + "）" : ""));
        } else handlers.onToast?.(res.error || "未查到工单");
      } catch (err) { handlers.onToast?.("查询失败：" + err.message); }
    });
  });
}

function bindInstallAdvancedEvents(scope, s, getCurClient, handlers) {
  scope.querySelectorAll("[data-detail-copy]").forEach((btn) => {
    btn.addEventListener("click", () => {
      handlers.onCopy?.(btn.dataset.detailCopy, btn.dataset.copyLabel || "内容");
    });
  });

  scope.querySelector("#detailPreviewExportBtn")?.addEventListener("click", async (e) => {
    const box = scope.querySelector("#detailExportPreview");
    const btn = e.currentTarget;
    if (!box) return;
    if (!box.classList.contains("hidden") && box.dataset.loaded) {
      box.classList.add("hidden");
      return;
    }
    const cur = getCurClient();
    btn.disabled = true;
    box.classList.remove("hidden");
    box.innerHTML = `<div class="db-muted" style="padding:6px 0">正在读取仓库目录并生成文件清单…</div>`;
    try {
      const res = await fetch("/api/skills/" + encodeURIComponent(s.id) + "/export?client=" + encodeURIComponent(cur.id)).then((r) => r.json());
      if (!res.files) throw new Error(res.error || "导出预览失败");
      box.dataset.loaded = "1";
      box.innerHTML = `
        <div class="ep-summary">共 ${res.files.length} 个文件将写入配置包${res.commandForClient ? ` · 对应命令：<code>${esc(res.commandForClient)}</code>` : ""}</div>
        <div class="ep-table-wrap"><table class="ep-table"><thead><tr><th>导出相对路径</th><th>大小</th></tr></thead><tbody>
          ${res.files.map((f) => `<tr><td><code>${esc(f.path)}</code></td><td>${fmtBytes(f.bytes)}</td></tr>`).join("")}
        </tbody></table></div>`;
    } catch (err) {
      box.innerHTML = `<div class="iv-fail-text">预览失败：${esc(err.message)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  scope.querySelectorAll("[data-install-fb]").forEach((b) => {
    b.addEventListener("click", async () => {
      const evName = b.dataset.installFb;
      const msg = scope.querySelector("#installFbMsg");
      if (evName === "install_fail") {
        handlers.onReport?.(s.id, "broken", "安装失败（命令：" + (s.installCmd || "").slice(0, 100) + "）", { installFail: true });
        return;
      }
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skillId: s.id, kind: "install_ok", detail: "" }),
      }).then((r) => r.json()).catch(() => null);
      if (res?.ok) {
        if (msg) msg.textContent = "已记录安装成功（工单 " + res.ticket + "）";
        b.disabled = true;
      } else if (msg) msg.textContent = res?.error || "记录失败，请稍后重试";
    });
  });
}
