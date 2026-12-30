export const CATEGORIES = [
  { key: "dev", label: "编程开发", en: "Development", color: "#4f46e5", icon: "code" },
  { key: "writing", label: "写作翻译", en: "Writing", color: "#c2410c", icon: "edit" },
  { key: "office", label: "文档办公", en: "Office", color: "#b45309", icon: "file-text" },
  { key: "data", label: "数据金融", en: "Data & Finance", color: "#0f766e", icon: "chart-bar" },
  { key: "design", label: "设计视觉", en: "Design", color: "#7c3aed", icon: "palette" },
  { key: "media", label: "图像音视频", en: "Media", color: "#be185d", icon: "image" },
  { key: "research", label: "检索研究", en: "Research", color: "#0369a1", icon: "compass" },
  { key: "automation", label: "自动化集成", en: "Automation", color: "#15803d", icon: "link" },
  { key: "security", label: "安全测试", en: "Security & QA", color: "#dc2626", icon: "shield" },
  { key: "learning", label: "学习研究", en: "Learning", color: "#4338ca", icon: "book-open" },
];

export const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
