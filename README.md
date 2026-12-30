# skills-catch

从社交平台自动发现、核验并按自然语言需求检索 `SKILL.md` 技能包（Claude Code / Codex / Agent Skills）。

## 工作流程

1. **采集帖子**：定时抓取 X、Reddit、GitHub Issues / Topics、Hacker News、dev.to、V2EX、掘金上与 Agent Skills 相关的讨论与推荐。
2. **提炼链接**：正则提取候选 GitHub 仓库，模型判断是否为 `SKILL.md` 技能推荐并摘录推荐理由（过滤 MCP、纯插件与无关链接，校验仓库真实存在）。
3. **阅读实现并分类**：读取仓库 git tree 中的 `SKILL.md` 原文，按仓库轮转分配分析名额（优先社交帖推荐与核心官方仓库），由模型按 10 个分类生成中文摘要、搜索需求短语、安装命令、运行依赖、客户端兼容与安全提示；同名与模型语义重复项自动合并，并保留各平台推荐出处。
4. **按需求检索**：模型解析查询意图，本地多路召回候选后交由模型盲评语义相关度（盲评不展示 Stars 与来源，避免人气偏差），再与本地相关性及质量、可信度、热度、维护度加权排序；模型不可用或预算耗尽时自动回退本地检索。

## 排序与评分

- 搜索综合分 = `0.65 × 相关性 + 0.14 × 可信度 + 0.10 × 社区热度 + 0.06 × 维护活跃 + 0.05 × 内容质量`，并设相关性门槛（模型盲评低于 35 分或违反 `must` 硬约束直接剔除），避免高星但不对口的技能挤进前排。
- 普通列表默认分 = `0.25 × 可信度 + 0.35 × 社区推荐 + 0.20 × 维护活跃 + 0.20 × 内容质量`。
- 可信度基于仓库 Stars 对数归一化，对深层翻译目录、搬运副本降权；社区推荐剔除仓库自推帖互动，按推荐专指度分摊合集帖热度（避免一篇“50 个技能合集”让同仓库所有技能同分），并计入独立作者数与 90 天时间衰减；同仓库在前列窗口限流以保证列表多样性。
- 搜索支持在候选池内按语义匹配 / 综合推荐 / 来源数 / Stars 排序，并按分类、平台、运行形态、最低 Stars、最低综合分及依赖条件本地筛选，不额外消耗模型调用；查询结果带缓存（键含提示词版本哈希）。

## 安全机制

- **接口与配额**：默认只监听 `127.0.0.1`；校验 `Host` 白名单防 DNS 重绑定，所有写请求强制同源与 `application/json`；令牌桶限流 + 按 IP 哈希的每日 AI 检索配额 + 全局每日模型调用预算。
- **防提示词注入**：用户查询与抓取的帖子、仓库文本均清洗控制字符、剥离伪造角色标签，并转义为 JSON 后包入 `<untrusted_data>` 隔离；模型只输出受约束的意图字段或候选 `id + 分值`，推荐语由本地从技能真实适用场景生成；盲评不回传 Stars，防高分诱导。
- **防刷与出站防护**：投票由服务端按 IP 哈希 `toggle`，忽略客户端增减量并校验技能存在；抓取接口需管理口令或本机回环访问；出站 HTTP 请求拦截回环、内网、链路本地及解析到私网 IP 的目标（SSRF 防护）；开启 CSP、`nosniff`、`DENY` 等安全响应头。
- **防双倍扣费与熔断**：搜索与抓取使用独立并发队列；已发出后超时不立即重发，区分可重试错误；遇到 401/402/403/欠费或预算耗尽自动熔断 5 分钟。注意 Moonshot 部分模型不支持 `response_format: json_object`，默认关闭并以容错解析处理。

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
| `HOST` | `127.0.0.1` | 监听地址（局域网开放需显式改为 `0.0.0.0` 并配置 `ADMIN_TOKEN`） |
| `TRUST_PROXY` | `false` | 是否信任反向代理传来的 `X-Forwarded-For` |
| `ALLOWED_HOSTS` | 空 | 额外允许的 `Host` 头域名（逗号分隔） |
| `ADMIN_TOKEN` | 空 | 管理口令；设置后 `/api/crawl*` 需携带 `Authorization: Bearer` |
| `ALLOW_LOCAL_ADMIN` | `1` | 未设置 `ADMIN_TOKEN` 时是否允许本机回环触发抓取（设为 `0` 关闭） |
| `SEARCH_DAILY_PER_IP` | `60` | 单 IP 每日 AI 检索上限 |
| `SEARCH_LLM_DAILY_BUDGET` | `600` | 全站每日搜索通道模型请求预算（达到即熔断并走本地检索） |
| `CRAWL_CRON` | `20 3 * * *` | 服务内置每日定时调度（分 时 日 月 周） |

也可脱离 Web 进程用系统 cron / 计划任务每日执行 `npm run crawl` 更新数据库。

## API

- `GET /api/bootstrap`：分类计数、平台统计与上次运行信息
- `GET /api/skills`：技能列表（参数：`category`、`platform`、`runtime`、`sort`、`q`、`minStars`）
- `GET /api/skills/:id`：技能详情、`SKILL.md` 原文、推荐出处原帖与同类推荐
- `POST /api/search`：自然语言检索，Body `{"query": "...", "filters": {...}}`，返回候选及 `cacheKey` 与五维 `scores`
- `GET /api/search/results`：读取已缓存搜索候选并筛选，参数 `key` 及 `category` / `platform` / `runtime` / `minStars` / `minScore` / `safeDeps` / `sort` / `q`
- `POST /api/feedback`：由服务端按用户切换点赞或收藏状态（忽略 `delta`），Body `{"id", "kind": "up"|"save"}`，返回 `{ count, active }`
- `GET /api/posts`：原始推荐帖子流
- `POST /api/crawl`、`POST /api/crawl/stop`、`GET /api/crawl/status`：抓取触发、中止与状态（前两者需管理员权限）

## 目录结构

```text
src/
  crawlers/    # 各平台抓取器（x、reddit、github、hackernews、devto、v2ex、juejin）
  pipeline.mjs # 抓取 -> 链接提炼 -> SKILL.md 拉取 -> 模型分类 -> 去重流水线
  github.mjs   # GitHub API、仓库 tree 扫描与 SKILL.md 内容读取
  search.mjs   # 自然语言意图解析、召回与模型精排
  scoring.mjs  # 相关性、可信度、热度、维护与质量五维评分
  security.mjs # 限流、配额、同源/Host 校验、防注入清洗与管理鉴权
  kimi.mjs     # 模型调用：并发通道、预算扣减、熔断与容错 JSON 解析
  db.mjs       # SQLite（node:sqlite）存储与 FTS 索引
  server.mjs   # HTTP 服务与每日定时任务
public/        # 前端页面、自托管字体分片（Noto Serif SC / Cormorant Garamond）、Neat Icons
scripts/       # 独立跑批脚本与 @neaticons/react 图标同步脚本
```
