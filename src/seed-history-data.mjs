// Curated, human-verified seed search cases.
// Each entry pairs a natural-language demand with skills that genuinely solve it
// (resolved by repo + skill name against the live skills table, never hardcoded hash IDs).

export const SEED_HISTORY_CASES = [
  { query: "学习新技术", targets: [["suraj-h/handan", "learning-through-play"], ["atharva557/teach-me-everything", "teach-me-everything"], ["assafkip/claudemy", "claudemy"], ["janestreet/agent_skills", "socratic-tutor"], ["frypan05/philosopher-okf", "philosopher"]] },
  { query: "我想系统学习一个新领域", targets: [["frypan05/philosopher-okf", "philosopher"], ["assafkip/claudemy", "claudemy"], ["knowifylab/understand-anything", "understand-onboard"], ["atharva557/teach-me-everything", "teach-me-everything"]] },
  { query: "怎么快速入门陌生的知识", targets: [["knowifylab/understand-anything", "understand-onboard"], ["assafkip/claudemy", "claudemy"], ["suraj-h/handan", "learning-through-play"]] },
  { query: "帮我做一个艺术作品", targets: [["anthropics/skills", "canvas-design"], ["anthropics/skills", "algorithmic-art"], ["nextlevelbuilder/ui-ux-pro-max-skill", "design"]] },
  { query: "帮我做一个基于粒子流场的生成艺术作品", targets: [["anthropics/skills", "algorithmic-art"], ["anthropics/skills", "canvas-design"]] },
  { query: "生成艺术 创意视觉 交互艺术", targets: [["anthropics/skills", "algorithmic-art"], ["anthropics/skills", "canvas-design"]] },
  { query: "设计一张原创艺术海报", targets: [["anthropics/skills", "canvas-design"], ["anthropics/skills", "algorithmic-art"]] },
  { query: "我想学画画做插画", targets: [["leonxlnx/taste-skill", "taste-illustrate"], ["jimliu/baoyu-skills", "baoyu-comic"], ["anthropics/skills", "canvas-design"]] },
  { query: "把 PDF 里的表格提取成 Excel", targets: [["anthropics/skills", "pdf"], ["anthropics/skills", "xlsx"]] },
  { query: "把 Excel 导出成 PDF 文档", targets: [["anthropics/skills", "xlsx"], ["anthropics/skills", "pdf"]] },
  { query: "合并拆分 PDF 文件", targets: [["anthropics/skills", "pdf"]] },
  { query: "帮我写一份周报或内部通知", targets: [["anthropics/skills", "internal-comms"]] },
  { query: "把这段话改得更像人话去掉 AI 腔", targets: [["blader/humanizer", "humanizer"]] },
  { query: "审查代码找 bug 和安全漏洞", targets: [["mattpocock/skills", "code-review"], ["cloudflare/security-audit-skill", "security-audit"]] },
  { query: "代码安全审计与渗透测试", targets: [["cloudflare/security-audit-skill", "security-audit"]] },
  { query: "排查疑难 bug 找根因", targets: [["mattpocock/skills", "diagnosing-bugs"]] },
  { query: "做一份好看的 PPT 演示文稿", targets: [["anthropics/skills", "pptx"]] },
  { query: "写 Word 文档并排版", targets: [["anthropics/skills", "docx"]] },
  { query: "制作网页前端界面但要好看不模板化", targets: [["anthropics/skills", "frontend-design"]] },
  { query: "画系统架构图和流程图", targets: [["cathrynlavery/diagram-design", "diagram-design"]] },
  { query: "把录音或会议音频转成文字", targets: [["openclaw/openclaw", "openai-whisper"]] },
  { query: "用代码制作程序化短视频动画", targets: [["vincentwei1021/video-shotcraft", "video-shotcraft"], ["leonxlnx/cinetic", "cinetic"], ["affaan-m/ecc", "remotion-video-creation"]] },
  { query: "用浏览器自动点击网页填表单", targets: [["stellarlinkco/myclaude", "browser"]] },
  { query: "调研某个话题最近 30 天的网络讨论", targets: [["mvanhorn/last30days-skill", "last30days"]] },
  { query: "搭建个人 Obsidian 双链笔记库", targets: [["obsidianmd/obsidian-skills", "obsidian-markdown"], ["obsidianmd/obsidian-skills", "obsidian-cli"], ["obsidianmd/obsidian-skills", "obsidian-bases"]] },
];
