export const CATEGORIES = [
  { key: "dev", label: "编程开发", en: "Development", color: "#5b6ee1", icon: "code" },
  { key: "writing", label: "写作翻译", en: "Writing", color: "#c06444", icon: "edit" },
  { key: "office", label: "文档办公", en: "Office", color: "#a87b2f", icon: "file-text" },
  { key: "data", label: "数据金融", en: "Data & Finance", color: "#237a6d", icon: "chart-bar" },
  { key: "design", label: "设计视觉", en: "Design", color: "#8566b8", icon: "palette" },
  { key: "media", label: "图像音视频", en: "Media", color: "#b34f72", icon: "image" },
  { key: "research", label: "检索研究", en: "Research", color: "#35799b", icon: "compass" },
  { key: "automation", label: "自动化集成", en: "Automation", color: "#4d8a5a", icon: "link" },
  { key: "security", label: "安全测试", en: "Security & QA", color: "#b95448", icon: "shield" },
  { key: "learning", label: "学习研究", en: "Learning", color: "#52669e", icon: "book-open" },
];

export const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.key, c]));
export const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
