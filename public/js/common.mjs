// Shared formatting, metadata and DOM helpers for skills-catch client modules.
export const icon = (name, size = 16) => (window.neatIcon ? window.neatIcon(name, size) : "");
export const esc = (s) => String(s == null ? "" : s)
  .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{20E3}\u{200D}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}]/gu, "")
  .replace(/[ \t]{2,}/g, " ")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
export const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "#");

export const PLATFORM_META = {
  x: { label: "X (Twitter)", short: "X", mark: "X" },
  reddit: { label: "Reddit", short: "Reddit", mark: "R/" },
  github: { label: "GitHub", short: "GitHub", mark: "GH" },
  hackernews: { label: "Hacker News", short: "HN", mark: "Y" },
  devto: { label: "dev.to", short: "dev.to", mark: "D" },
  v2ex: { label: "V2EX", short: "V2EX", mark: "V2" },
  juejin: { label: "掘金", short: "掘金", mark: "掘" },
};


export const RUN_STATUS_META = {
  ok: { label: "已完成", cls: "ok" },
  running: { label: "运行中", cls: "running" },
  interrupted: { label: "已中断", cls: "muted" },
  cancelled: { label: "已中止", cls: "muted" },
  error: { label: "出错", cls: "error" },
};


export const RUNTIME_META = [
  { key: "", label: "全部形态" },
  { key: "prompt", label: "纯提示词" },
  { key: "hybrid", label: "提示词 + 脚本" },
  { key: "script", label: "脚本驱动" },
];


export const HOT_NEEDS = [
  "把 PDF 里的表格提取成 Excel",
  "审查代码里的安全漏洞",
  "写一份结构清晰的 PPT 演示稿",
  "帮我写高质量的中文技术文章",
  "自动化操作网页抓取信息",
  "把视频音频转成带时间轴的字幕",
];


export function fmtDateTime(iso) {
  if (!iso) return "暂无";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "暂无";
  return d.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

export function fmtNum(n) {
  n = Number(n || 0);
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "w";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(n);
}

export function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  if (days === 0) return "今天";
  if (days === 1) return "昨天";
  if (days < 30) return days + " 天前";
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}


export const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
