# skills-catch

从社交平台自动发现、核验并按自然语言需求检索 `SKILL.md` 技能包（Claude Code / Codex / Agent Skills）。

## 工作流程

1. **采集帖子**：定时抓取 X、Reddit、GitHub Issues / Topics、Hacker News、dev.to、V2EX、掘金上与 Agent Skills 相关的讨论与推荐。
2. **提炼链接**：正则提取候选 GitHub 仓库，模型判断是否为 `SKILL.md` 技能推荐并摘录推荐理由（过滤 MCP、纯插件与无关链接，校验仓库真实存在）。
3. **阅读实现并分类**：读取仓库 git tree 中的 `SKILL.md` 原文，按仓库轮转分配分析名额（优先社交帖推荐与核心官方仓库），由模型按 10 个分类生成中文摘要、搜索需求短语、安装命令、运行依赖、客户端兼容与安全提示；同名与模型语义重复项自动合并，并保留各平台推荐出处。
4. **按需求检索**：用户输入自然语言需求，模型解析意图并召回候选，再精排给出针对需求的匹配理由；模型超时自动回退本地关键词索引。

## 数据源说明

| 平台 | 抓取方式 | 说明 |
| --- | --- | --- |
| X (Twitter) | Jina Reader + DuckDuckGo HTML 检索、Yahoo Japan 检索（Playwright）、GitHub README 中的推文链接、`x.com` 公开主页时间线（Playwright 拦截 GraphQL），统一经 FxTwitter 公开接口取全文（含长文与引用） | 免登录、无需 X API Key，多路互补 |
| Reddit | Redlib 开源前端（`playwright-core` 驱动本机 Chrome/Chromium） | 自动通过 Gandalf 验证，覆盖全站关键词搜索、相关板块热帖与新帖及评论中的仓库链接 |
| GitHub | 官方 REST / Search API | Issues、Topics 与 `filename:SKILL.md` 代码检索（本体校验） |
| Hacker News | Algolia HN 公开 API | 讨论与推荐评论 |
| dev.to | 官方 Articles API | 技能经验与盘点文章 |
| V2EX | SOV2EX 公开检索接口 + V2EX 官方 Topics / Replies API | 中文社区 Skill 推荐帖与回帖中的仓库链接 |
| 掘金 | 掘金公开搜索接口 + 文章详情页解析 | 中文技术社区的 Skill 教程与开源仓库 |

请遵守各平台服务条款与 robots 规则，合理控制抓取频率。采集结果仅作索引，版权归原作者与仓库所有。

## 快速开始

要求 **Node.js >= 22.12**（使用内置 `node:sqlite`，无需原生编译），本地抓取 X / Reddit 需要安装 Chrome 或 Chromium。

```bash
npm install
cp .env.example .env
npm run crawl
npm start
```

复制 `.env.example` 后填写 `KIMI_API_KEY` 与 `KIMI_BASE_URL`。服务默认监听 `http://127.0.0.1:5190`。

运行测试与图标同步：

```bash
npm test
npm run icons:sync
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KIMI_API_KEY` | 无（必填） | OpenAI 兼容接口密钥 |
| `KIMI_BASE_URL` | `https://api.moonshot.cn/v1` | 接口地址 |
| `KIMI_MODEL` | `k3.2-flash` | 模型名称 |
| `GITHUB_TOKEN` | 自动读取 git credential | 用于代码搜索及更高限流额度 |
| `PROXY_URL` | 自动探测本机 `7890` / `7897` | 海外站点抓取代理 |
| `CHROME_PATH` | 自动查找 Chrome / Chromium | 浏览器可执行文件路径 |
| `REDLIB_BASE_URL` | `https://redlib.tiekoetter.com` | Redlib 实例地址 |
| `PORT` | `5190` | HTTP 端口 |
| `CRAWL_CRON` | `20 3 * * *` | 服务内置每日定时调度（分 时 日 月 周） |

也可脱离 Web 进程用系统 cron / 计划任务每日执行 `npm run crawl` 更新数据库。

## API

- `GET /api/bootstrap`：分类计数、平台统计与上次运行信息
- `GET /api/skills`：技能列表（参数：`category`、`platform`、`runtime`、`sort`、`q`）
- `GET /api/skills/:id`：技能详情、`SKILL.md` 原文、推荐出处原帖与同类推荐
- `POST /api/search`：自然语言检索，Body `{"query": "..."}`
- `POST /api/feedback`：点赞与收藏持久化，Body `{"id", "kind": "up"|"save", "delta": 1|-1}`
- `GET /api/posts`：原始推荐帖子流
- `POST /api/crawl`、`GET /api/crawl/status`：手动触发与查询抓取流水线状态

## 目录结构

```text
src/
  crawlers/    # 各平台抓取器（x、reddit、github、hackernews、devto、v2ex、juejin）
  pipeline.mjs # 抓取 -> 链接提炼 -> SKILL.md 拉取 -> 模型分类 -> 去重流水线
  github.mjs   # GitHub API、仓库 tree 扫描与 SKILL.md 内容读取
  search.mjs   # 自然语言意图解析、召回与模型精排
  db.mjs       # SQLite（node:sqlite）存储与 FTS 索引
  server.mjs   # HTTP 服务与每日定时任务
public/        # 前端页面、自托管字体分片（Noto Serif SC / Cormorant Garamond）、Neat Icons
scripts/       # 独立跑批脚本与 @neaticons/react 图标同步脚本
```
