import { icon, esc } from "./common.mjs";

const KINDS = [
  { id: "broken", label: "报告失效", hint: "链接 404、路径变动、命令跑不通" },
  { id: "risk", label: "报告风险", hint: "窃取凭据、恶意脚本或危险操作" },
  { id: "correction", label: "内容纠错", hint: "摘要、依赖、场景描述不准确（至少 4 字）" },
  { id: "takedown", label: "申请下架", hint: "版权或合规原因申请移除（至少 4 字）" },
  { id: "claim", label: "申请认领", hint: "你是作者或维护者，申请维护者标识（至少 4 字）" },
];

export function createReportModal({ api, showToast, onSubmitted, track }) {
  const $ = (id) => document.getElementById(id);
  const backdrop = $("reportModalBackdrop");
  const closeBtn = $("reportModalCloseBtn");
  const kindRow = $("reportKindRow");
  const input = $("reportDetailInput");
  const submitBtn = $("reportSubmitBtn");
  const errText = $("reportErrorText");
  const resultBox = $("reportResultBox");

  let state = { open: false, skillId: "", skillName: "", kind: "broken", installFail: false, lastFocus: null, busy: false };
  closeBtn.innerHTML = icon("close", 16);

  function paintKinds() {
    kindRow.innerHTML = KINDS.map((k) => `<button type="button" class="rk-chip ${state.kind === k.id ? "active" : ""}" data-rk="${k.id}">${esc(k.label)}</button>`).join("")
      + `<div class="rk-hint">${esc(KINDS.find((k) => k.id === state.kind)?.hint || "")}</div>`;
    kindRow.querySelectorAll("[data-rk]").forEach((b) => {
      b.onclick = () => { state.kind = b.dataset.rk; paintKinds(); };
    });
  }

  function open({ skillId, skillName = "", kind = "broken", presetDetail = "", installFail = false }) {
    state = { ...state, open: true, skillId, skillName, kind, installFail, lastFocus: document.activeElement, busy: false };
    input.value = presetDetail || "";
    input.disabled = false;
    errText.textContent = "";
    resultBox.classList.add("hidden");
    resultBox.innerHTML = "";
    submitBtn.disabled = false;
    submitBtn.textContent = "提交工单";
    $("reportSkillLabel").innerHTML = `关联技能：<b>${esc(skillName || skillId)}</b>`;
    paintKinds();
    backdrop.classList.remove("hidden");
    setTimeout(() => input.focus(), 20);
  }

  function close() {
    if (!state.open) return;
    state.open = false;
    backdrop.classList.add("hidden");
    if (state.lastFocus && typeof state.lastFocus.focus === "function") {
      try { state.lastFocus.focus(); } catch {}
    }
  }

  async function submit() {
    if (state.busy) return;
    errText.textContent = "";
    const detail = input.value.trim();
    state.busy = true;
    submitBtn.disabled = true;
    submitBtn.textContent = "提交中…";
    try {
      const res = await api("/api/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skillId: state.skillId, kind: state.kind, detail, ...(state.installFail ? { installFail: true } : {}) }),
      });
      state.installFail = false;
      resultBox.classList.remove("hidden");
      resultBox.innerHTML = `<div class="rr-ticket">工单号：<code id="submittedTicketCode">${esc(res.ticket)}</code>${res.duplicate ? "（1 小时内已提交过同类反馈，沿用原工单）" : ""}</div>
        <div class="rr-status">当前状态：${esc(res.statusLabel || "待处理")}${res.verificationState === "needs_review" ? " · 该 Skill 已标记为「需人工复核」" : ""} · 凭工单号可随时查询进度</div>
        <button type="button" class="pill-btn ghost rr-done-btn" id="reportDoneBtn">完成</button>`;
      input.disabled = true;
      $("reportDoneBtn").onclick = () => { input.disabled = false; close(); };
      onSubmitted?.(state.skillId, res);
    } catch (err) {
      errText.textContent = err.message || "提交失败，请稍后重试";
    } finally {
      state.busy = false;
      submitBtn.disabled = false;
      submitBtn.textContent = "提交工单";
      if (!resultBox.classList.contains("hidden")) submitBtn.classList.add("hidden");
      else submitBtn.classList.remove("hidden");
    }
  }

  closeBtn.onclick = close;
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
  submitBtn.onclick = submit;
  input.oninput = () => { input.disabled = false; };

  function handleKeydown(e) {
    if (!state.open) return false;
    if (e.key === "Escape") { e.preventDefault(); input.disabled = false; close(); return true; }
    if (e.key === "Tab") {
      const nodes = [...backdrop.querySelectorAll('button:not([disabled]), textarea:not([disabled]), [href]')].filter((el) => el.offsetParent !== null);
      if (!nodes.length) return true;
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
    return false;
  }

  return { open, close, handleKeydown, isOpen: () => state.open };
}
