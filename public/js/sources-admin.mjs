import { icon, esc, fmtDateTime } from "./common.mjs";

const fmtPct = (v) => (v === null || v === undefined ? "—" : v + "%");

function renderPublicSourceSummary(healthEl, publicData) {
  const { sources = [], stats = {}, categories = [], schedule = {}, lastRun = null } = publicData || {};
  const topCats = [...categories].sort((a, b) => (b.count || 0) - (a.count || 0)).slice(0, 8);
  const otherCount = Math.max(0, (stats.skills || 0) - topCats.reduce((s, c) => s + (c.count || 0), 0));
  const maxCount = Math.max(1, ...topCats.map((c) => c.count || 0));
  const catRows = topCats.map((c) => {
    const pct = stats.skills ? Math.round((c.count || 0) * 1000 / stats.skills) / 10 : 0;
    const barW = Math.round(((c.count || 0) / maxCount) * 100);
    return `<tr><td class="pub-cat-name">${esc(c.label)}</td><td class="pub-bar-cell"><div class="pub-bar"><i style="width:${barW}%"></i></div></td><td class="mono">${c.count || 0}</td><td class="mono">${pct}%</td></tr>`;
  }).join("") + (otherCount ? `<tr><td class="pub-cat-name">其他</td><td class="pub-bar-cell"><div class="pub-bar"><i style="width:${Math.max(4, Math.round(otherCount * 100 / maxCount))}%"></i></div></td><td class="mono">${otherCount}</td><td class="mono">${stats.skills ? (Math.round(otherCount * 1000 / stats.skills) / 10) : 0}%</td></tr>` : "");

  const activePlatforms = sources.filter((s) => (s.totalPosts || 0) > 0).length;
  const healthyPlatforms = sources.filter((s) => !(s.consecutiveFailures > 0)).length;
  const latestPostAt = sources.map((s) => s.lastPostAt || s.lastSuccessAt).filter(Boolean).sort().pop();
  const lastRunText = lastRun
    ? (lastRun.status === "ok" ? "已完成" : "未完成") + " · " + fmtDateTime(lastRun.finishedAt || lastRun.startedAt)
    : "—";
  healthEl.innerHTML = `
    <div class="hp-block pub-block">
      <div class="hp-grid pub-grid">
        <div class="hp-checks pub-cat-checks">
          <table class="hp-table pub-cat-table">
            <thead><tr><th>分类</th><th>分布</th><th>技能数</th><th>占比</th></tr></thead>
            <tbody>${catRows}</tbody>
          </table>
        </div>
        <div class="hp-side pub-run-side">
          <div class="hp-card">
            <div class="hp-card-t">采集概况</div>
            <div class="hp-kv"><span>正常来源</span><b>${healthyPlatforms} / ${sources.length || 11}</b></div>
            <div class="hp-kv"><span>有内容平台</span><b>${activePlatforms} / ${sources.length || 11}</b></div>
            <div class="hp-kv"><span>最近内容入库</span><b>${esc(latestPostAt ? fmtDateTime(latestPostAt) : "—")}</b></div>
            <div class="hp-kv"><span>最近跑批</span><b>${esc(lastRunText)}</b></div>
            <div class="hp-kv"><span>定时调度</span><b class="mono">${esc(schedule.cron || "每日自动")}</b></div>
            <div class="hp-kv"><span>下次运行</span><b>${esc(fmtDateTime(schedule.nextRunAt || sources[0]?.nextRunAt))}</b></div>
          </div>
        </div>
      </div>
    </div>`;
}

export async function renderHealthAndQueue(ctx) {
  const { api, adminPost, onOpenSkill, adminEnabled, showToast, publicData, apiPerf: ctxPerf, semanticStatus, searchHistoryStats } = ctx;
  const healthEl = document.getElementById("healthPanel");
  const queueEl = document.getElementById("reportQueuePanel");
  if (!healthEl || !queueEl) return;

  if (!adminEnabled) {
    renderPublicSourceSummary(healthEl, publicData);
    queueEl.innerHTML = "";
    return;
  }

  try {
    const [h, perf] = await Promise.all([
      api("/api/health?full=1"),
      Promise.resolve(ctxPerf || {}),
    ]);
    const vd = h.byVerificationState || {};
    const rd = h.riskDistribution || {};
    const f = h.funnel || {};
    const vr = h.verifyRuntime || {};
    const bl = h.backlog || {};
    const aa = h.adminAudit || {};
    const alerts = Array.isArray(h.alerts) ? h.alerts.slice(-4).reverse() : [];
    const auditActions = Array.isArray(aa.todayActions) ? aa.todayActions.slice(0, 5) : [];
    const recentVr = Array.isArray(aa.recentVerifyRuns) ? aa.recentVerifyRuns.slice(0, 3) : [];
    const sem = semanticStatus || {};
    const sh = searchHistoryStats || { total: 0 };
    const cntRate = (n, rate) => `${n || 0} 次${rate === null || rate === undefined ? "" : " · " + rate + "%"}`;
    healthEl.innerHTML = `
      <div class="hp-block">
        <div class="hp-head">
          <div class="hp-title">${icon("activity", 15)} 内容健康自检与运行指标</div>
          <div class="hp-right">
            <span class="hp-pill ${h.ok ? "ok" : "bad"}">${h.ok ? "核心门禁正常" : "存在门禁异常"}</span>
            ${adminEnabled ? `<button type="button" class="pill-btn ghost hp-verify-btn" id="hpVerifyBtn" ${vr.running ? "disabled" : ""}>${vr.running ? `核验中 ${vr.processed}/${vr.total || "?"}` : "在线核验一批"}</button><span class="hp-verify-msg" id="hpVerifyMsg"></span>` : ""}
          </div>
        </div>
        <div class="hp-grid">
          <div class="hp-checks">
            <table class="hp-table">
              <thead><tr><th>自检项</th><th>当前值</th><th>状态</th><th>说明</th></tr></thead>
              <tbody>
                ${(h.checks || []).map((c) => `<tr><td>${esc(c.label)}</td><td class="mono">${esc(c.value)}</td><td><span class="hp-dot ${c.ok ? "ok" : (c.gate ? "bad" : "warn")}">${c.ok ? "正常" : (c.gate ? "异常" : "观察")}</span></td><td class="hp-detail" title="${esc(c.detail)}">${esc(c.detail)}</td></tr>`).join("")}
              </tbody>
            </table>
            <div class="hp-checks-foot">
              <div class="hp-card">
                <div class="hp-card-t">持久任务队列明细</div>
                <div class="hp-audit-cols">
                  <div class="hp-kv"><span>待处理帖子</span><b>${bl.unprocessedPosts || 0}</b></div>
                  <div class="hp-kv"><span>待扫仓库（到期 / 退避）</span><b>${bl.pendingRepoDue || 0} / ${bl.pendingRepoRetryWait || 0}</b></div>
                  <div class="hp-kv"><span>待析技能（到期 / 退避）</span><b>${bl.pendingSkillDue || 0} / ${bl.pendingSkillRetryWait || 0}</b></div>
                  <div class="hp-kv"><span>已停放任务</span><b class="${bl.parkedTasks ? "warn-text" : ""}">${bl.parkedTasks || 0}</b></div>
                </div>
              </div>
            </div>
            <div class="hp-checks-foot"><div class="hp-card">
              <div class="hp-card-t">本地语义模型与搜索经验库（零 Token）</div>
              <div class="hp-audit-cols">
                <div class="hp-kv"><span>向量模型</span><b class="${sem.ready ? "ok-text" : ""}" title="${sem.modelLocal ? "" : "运行 npm run model:fetch 下载本地 ONNX 模型"}">${sem.ready ? "已就绪 · " + sem.indexedSkills + " 条" : (!sem.enabled ? "已关闭" : (sem.modelLocal ? "后台预热中" : "未就绪（需 npm run model:fetch）"))}</b></div>
                <div class="hp-kv"><span>模型文件位置</span><b>${sem.modelLocal ? "本地磁盘已加载" : "未下载"}</b></div>
                <div class="hp-kv"><span>累计搜索案例</span><b>${sh.total || 0} 条</b></div>
                ${(sh.groups || []).map((g) => `<div class="hp-kv"><span>${esc(g.origin === "seed" ? "预置种子案例" : "用户搜索 " + ({ active: "已共识", corroborated: "初步印证", pending: "待共识隔离" }[g.status] || g.status))}</span><b>${g.c}</b></div>`).join("")}
              </div>
            </div></div>
            ${(auditActions.length || alerts.length || recentVr.length) ? `<div class="hp-checks-foot"><div class="hp-card">
              <div class="hp-card-t">审计摘要与运行告警</div>
              <div class="hp-audit-cols">
                ${auditActions.map((a) => `<div class="hp-kv"><span>${esc(a.action)} (${esc(a.result)})</span><b>${a.c}</b></div>`).join("")}
                ${recentVr.slice(0, 2).map((r) => `<div class="hp-kv"><span>核验批次 ${esc(fmtDateTime(r.startedAt))}</span><b class="${r.status === 'ok' ? 'ok-text' : ''}">仓库 ${r.reposChecked || 0} · 复制 ${r.sandboxAttempted || 0}</b></div>`).join("")}
                ${alerts.map((a) => `<div class="hp-kv"><span class="warn-text">${esc(a.code)}</span><b title="${esc(a.message)}">${esc(String(a.message).slice(0, 22))}</b></div>`).join("")}
              </div>
            </div></div>` : ""}
          </div>
          <div class="hp-side">
            <div class="hp-card">
              <div class="hp-card-t">可信验证与风险概况</div>
              <div class="hp-kv"><span>文件复制实测通过</span><b class="ok-text">${h.installVerifiedCount || 0}</b></div>
              <div class="hp-kv"><span>安装静态检查通过</span><b>${vd.install_checked || 0}</b></div>
              <div class="hp-kv"><span>待复核 / 待复验</span><b class="${(vd.needs_review || vd.stale) ? "warn-text" : ""}">${vd.needs_review || 0} / ${vd.stale || 0}</b></div>
              <div class="hp-kv"><span>风险：低 / 注意 / 高</span><b>${rd.low || 0} / ${rd.caution || 0} / <span class="bad-text">${rd.high || 0}</span></b></div>
              <div class="hp-kv"><span>许可证已识别</span><b>${h.licenseIdentifiedCount || 0}</b></div>
              <div class="hp-kv"><span>仓库描述仍缺失</span><b>${h.noRepoDescCount || 0}</b></div>
              ${h.verifyDaily ? `<div class="hp-kv"><span>今日核验仓库 / 复制</span><b>${h.verifyDaily.reposChecked || 0} / ${h.verifyDaily.sandboxPassed || 0}</b></div>` : ""}
            </div>
            <div class="hp-card">
              <div class="hp-card-t">近 ${f.days || 7} 天行为转化（匿名）</div>
              <div class="hp-funnel">
                <div class="hp-f-row"><span>搜索 / 无结果率</span><b>${cntRate(f.searchCount, f.zeroResultRate)}</b></div>
                <div class="hp-f-row"><span>结果点击率</span><b>${cntRate(f.resultClickCount, f.clickThroughRate)}</b></div>
                <div class="hp-f-row"><span>详情打开</span><b>${f.detailOpenCount || 0} 次</b></div>
                <div class="hp-f-row"><span>复制安装命令</span><b>${f.copyInstallCount || 0} 次</b></div>
                <div class="hp-f-row"><span>GitHub 跳转</span><b>${f.githubJumpCount || 0} 次</b></div>
                <div class="hp-f-row"><span>安装失败反馈</span><b>${cntRate(f.installFailCount, f.installFailRate)}</b></div>
              </div>
              <div class="hp-f-foot">近 ${f.days || 7} 天 · ${f.searchCount || 0} 次搜索${perf.p95Ms ? ` · API p95 ${Math.round(perf.p95Ms)}ms` : ""}</div>
            </div>
          </div>
        </div>
      </div>`;

    const verifyBtn = document.getElementById("hpVerifyBtn");
    if (verifyBtn) {
      verifyBtn.onclick = async () => {
        try {
          verifyBtn.disabled = true;
          await adminPost("/api/admin/verify", JSON.stringify({ limit: 120, sandbox: 8 }));
          document.getElementById("hpVerifyMsg").textContent = "已启动后台在线核验（120 个仓库 + 8 个文件复制实测）";
          const poll = setInterval(async () => {
            try {
              const st = await api("/api/admin/verify");
              const r = st.runtime || {};
              document.getElementById("hpVerifyMsg").textContent = r.running ? `后台核验中：${r.processed}/${r.total || "?"}` : "最近一轮在线核验已完成";
              if (!r.running) { clearInterval(poll); renderHealthAndQueue(ctx); }
            } catch { clearInterval(poll); }
          }, 3000);
        } catch (err) {
          verifyBtn.disabled = false;
          document.getElementById("hpVerifyMsg").textContent = err.message;
        }
      };
    }
  } catch (err) {
    healthEl.innerHTML = `<div class="hp-block hp-err">健康自检加载失败：${esc(err.message)}</div>`;
  }

  if (!adminEnabled) { queueEl.innerHTML = ""; return; }
  const statusFilter = queueEl.dataset.statusFilter || "";
  try {
    const res = await api("/api/admin/reports" + (statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : ""));
    const counts = res.counts || {};
    const tabs = [["", "全部"], ["open", `待处理 ${counts.open || 0}`], ["triaged", `核实中 ${counts.triaged || 0}`], ["resolved", `已处理 ${counts.resolved || 0}`], ["dismissed", `已驳回 ${counts.dismissed || 0}`]];
    queueEl.innerHTML = `
      <div class="hp-block rq-block">
        <div class="hp-head">
          <div class="hp-title">${icon("inbox", 15)} 反馈处理队列 <span class="hp-open-badge">${(counts.open || 0) + (counts.triaged || 0)} 待办</span></div>
          <div class="rq-tabs">${tabs.map(([k, l]) => `<button type="button" class="sf-pill ${statusFilter === k ? "active" : ""}" data-rq-status="${k}">${esc(l)}</button>`).join("")}</div>
        </div>
        ${(res.items || []).length ? `<div class="rq-table-wrap"><table class="rq-table">
          <thead><tr><th>工单号</th><th>类型</th><th>Skill / 仓库</th><th>反馈说明</th><th>状态</th><th>时间</th><th>处理操作</th></tr></thead>
          <tbody>${res.items.map((r) => `<tr>
            <td><code>${esc(r.ticket)}</code></td>
            <td><span class="rq-kind k-${esc(r.kind)}">${esc(r.kindLabel)}</span></td>
            <td><button type="button" class="inline-link-btn" data-rq-open="${esc(r.skillId)}">${esc(r.skillName)}</button><div class="rq-repo">${esc(r.repo)}</div></td>
            <td class="rq-detail" title="${esc(r.detail || "")}">${esc(r.detail || "（未填写补充说明）")}${r.adminNote ? `<div class="rq-note">备注：${esc(r.adminNote)}</div>` : ""}</td>
            <td><span class="rq-status st-${esc(r.status)}">${esc(r.statusLabel)}</span></td>
            <td class="mono rq-time">${esc(fmtDateTime(r.createdAt))}</td>
            <td><div class="rq-ops">
              ${r.status === "open" ? `<button type="button" class="mini-link-btn" data-rq-act="triaged" data-rq-ticket="${esc(r.ticket)}">核实中</button>` : ""}
              ${!["resolved", "dismissed"].includes(r.status) ? `<button type="button" class="mini-link-btn" data-rq-act="resolved" data-rq-ticket="${esc(r.ticket)}">办结</button><button type="button" class="mini-link-btn muted" data-rq-act="dismissed" data-rq-ticket="${esc(r.ticket)}">驳回</button>` : ""}
              ${r.kind === "takedown" && r.status !== "resolved" ? `<button type="button" class="mini-link-btn bad-text" data-rq-action="mark_removed" data-rq-status-next="resolved" data-rq-ticket="${esc(r.ticket)}">确认下架</button>` : ""}
              ${r.kind === "claim" && r.status !== "resolved" ? `<button type="button" class="mini-link-btn" data-rq-action="approve_claim" data-rq-status-next="resolved" data-rq-ticket="${esc(r.ticket)}">通过认领</button>` : ""}
            </div></td>
          </tr>`).join("")}</tbody>
        </table></div>` : `<div class="rq-empty">当前筛选条件下暂无反馈工单</div>`}
      </div>`;

    queueEl.querySelectorAll("[data-rq-status]").forEach((b) => {
      b.onclick = () => { queueEl.dataset.statusFilter = b.dataset.rqStatus; renderHealthAndQueue(ctx); };
    });
    queueEl.querySelectorAll("[data-rq-open]").forEach((b) => {
      b.onclick = () => onOpenSkill?.(b.dataset.rqOpen);
    });
    queueEl.querySelectorAll("[data-rq-act], [data-rq-action]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const note = ["resolved", "dismissed"].includes(b.dataset.rqAct) || b.dataset.rqAction ? window.prompt("可选：填写处理备注（提交人与公开状态可见）", "") || "" : "";
          await adminPost("/api/admin/reports", JSON.stringify({
            ticket: b.dataset.rqTicket,
            status: b.dataset.rqAct || b.dataset.rqStatusNext || "triaged",
            ...(b.dataset.rqAction ? { action: b.dataset.rqAction } : {}),
            adminNote: note,
          }));
          showToast("工单状态已更新");
          renderHealthAndQueue(ctx);
        } catch (err) {
          b.disabled = false;
          showToast("操作失败：" + err.message);
        }
      };
    });
  } catch (err) {
    if (err.status === 403) { queueEl.innerHTML = ""; return; }
    queueEl.innerHTML = `<div class="hp-block hp-err">反馈队列加载失败：${esc(err.message)}</div>`;
  }
}
