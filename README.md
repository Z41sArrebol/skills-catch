# skills-catch

从社交平台自动发现、核验并按自然语言需求检索 `SKILL.md` 技能包（Claude Code / Codex / Agent Skills）。

## 工作流程

1. **采集帖子**：定时抓取 X、Reddit、GitHub Issues / Topics、Hacker News、dev.to、V2EX、掘金上与 Agent Skills 相关的讨论与推荐，所有爬虫统一支持 `AbortSignal` 取消。
2. **提炼链接**：提取候选 GitHub 仓库，由模型判断是否为 `SKILL.md` 技能推荐并摘录推荐理由（过滤无关链接并校验仓库存在性）。调用凭证（receipt）持久化状态机：已成功结果直接复用、超时标记 `unknown` 不盲目重发、失败重试精确对账，防止重复扣费。
3. **阅读实现并分类**：读取仓库 git tree 中的 `SKILL.md` 原文，按仓库轮转分配分析名额；模型生成中文摘要、需求短语、依赖与分类，经仓库路径相似度与语义去重合并。跑批结果先写入 `run_id` 隔离的 staging 表，成功完成或主动中止后原子发布，不污染线上正式表；部分源失败仍正常发布健康源结果，未跑完的配额余量记录为 backlog 供下轮续跑并在界面明示「部分覆盖」。
4. **按需求检索**：默认执行本地零 Token 混合检索（领域概念归一 + 非重叠加权 BM25 + 格式/能力/硬约束门控 + 意图纠偏 + 仓库多样性窗口），命中词、未满足约束与弱相关标记直接展示在结果卡片上；只有用户显式点击「AI 深度精排」时才调用模型盲评语义相关度。

## 调度与生命周期

- 内置调度器支持完整 5 段 cron 表达式（分 时 日 月 周），默认 `20 3 * * *`。
- 数据源健康表 `source_health` 记录最后尝试/成功时间、连续失败次数与有限指数退避的下次重试时间；批次历史记录耗时、覆盖率与 backlog 余量。
- 数据保留策略自动清理过期搜索缓存、30 天模型回执与用量、无引用的已处理旧帖（45 天）与残留 staging 行；定期执行 `PRAGMA optimize`、WAL checkpoint 与每周一次 `VACUUM`。
- 仓库或路径失效的技能标记 `availability`（`repo_missing` / `missing_path` / `deleted`）并降权或从列表排除。

## 排序、打分与能力证据

- 搜索综合分 = `0.65 × 相关性 + 0.14 × 可信度 + 0.10 × 社区推荐 + 0.06 × 维护活跃 + 0.05 × 内容质量`。普通列表默认分 = `0.25 × 可信度 + 0.35 × 社区推荐 + 0.20 × 维护活跃 + 0.20 × 内容质量`。
- 可信度基于 Stars 对数归一化并对搬运副本降权；社区推荐剔除仓库自推帖、按推荐专指度分摊合集热度并计入独立作者数与时间衰减；前列窗口对同仓库限流保证多样性。
- 列表接口只查卡片所需字段（不返回 `skill_md` 正文），分类、平台、运行形态、最低 Stars 与关键词过滤下推到 SQL，前端默认分页 30 条。
- 技能能力（网络、Shell、文件读写、浏览器控制、凭据读取）由 `SKILL.md` 正文静态规则提取并附带行号证据，明确区分「正文已检出」「模型标签推断」「正文未发现」「未检查」，模型安全提示单独标注为推断；「免 API / 联网」筛选基于该能力字段计算。证据输出前自动脱敏个人用户目录与疑似密钥。

## 安全机制

- **接口与配额**：默认只监听 `127.0.0.1`；校验 `Host` 白名单防 DNS 重绑定，写请求强制同源与 `application/json`；令牌桶限流 + 按 IP 哈希的每日 AI 检索配额 + 全局每日模型调用预算。
- **防提示词注入**：用户查询与抓取的帖子、仓库文本均清洗控制字符、剥离伪造角色标签，并转义为 JSON 后包入 `<untrusted_data>` 隔离；模型只输出受约束的意图字段或候选 `id + 分值`，推荐语由本地生成；盲评不回传 Stars。
- **防刷与出站防护**：投票由服务端按 IP 哈希 `toggle`，忽略客户端增减量；抓取接口需管理口令或本机回环访问；出站 HTTP 请求拦截回环、内网、链路本地及解析到私网 IP 的目标（SSRF 防护）；开启 CSP、`nosniff`、`DENY` 等安全响应头。
- **回执账本与熔断**：已发出后超时不立即重发，只有明确可重试错误或超时满 30 分钟一次性 `auto_release` 才允许重发；遇到 401/402/403/欠费或预算耗尽自动熔断 5 分钟。部分模型不支持 `response_format: json_object`，默认关闭并以容错解析处理。

## 数据源说明

| 平台 | 抓取方式 |
| --- | --- |
| X (Twitter) | Jina Reader + DuckDuckGo / Yahoo Japan 检索、GitHub README 推文链接、`x.com` 公开时间线（Playwright 拦截 GraphQL），统一经 FxTwitter 公开接口取全文 |
| Reddit | Redlib 开源前端（`playwright-core` 驱动本机 Chrome/Chromium），覆盖关键词搜索、相关板块与评论链接 |
| GitHub | 官方 REST / Search API（Issues、Topics 与 `filename:SKILL.md` 代码检索） |
| Hacker News | Algolia HN 公开 API |
| dev.to | 官方 Articles API |
| V2EX | SOV2EX 公开检索接口 + V2EX 官方 Topics / Replies API |
| 掘金 | 掘金公开搜索接口 + 文章详情页解析 |

请遵守各平台服务条款与 robots 规则，合理控制抓取频率。采集结果仅作索引，版权归原作者与仓库所有。

## 快速开始

要求 **Node.js >= 22.12**（使用内置 `node:sqlite`，仓库含 `.nvmrc`），抓取 X / Reddit 需要安装 Chrome 或 Chromium。本地浏览与零 Token 检索无需模型密钥。

```bash
npm ci
cp .env.example .env
npm run crawl
npm start
```

服务默认监听 `http://127.0.0.1:5190`。也可脱离 Web 进程用系统 cron 每日执行 `npm run crawl`。

## 命令

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动 Web 服务与内置 cron 调度 |
| `npm run crawl` | 独立执行一次抓取流水线 |
| `npm run check` | 语法检查、字体/图标资源检查、UI emoji 与密钥/个人路径扫描 |
| `npm test` | 单元、API 契约、回执状态机、cron 与流水线测试 |
| `npm run test:smoke` | 隔离临时库起服务的 Playwright 端到端冒烟测试（可用 `SMOKE_URL` 指向已运行实例） |
| `npm run snapshot` | 从当前库导出脱敏公开快照到 `evals/skills-snapshot.json` |
| `npm run eval` | 基于快照运行 SkillBench 离线评测（默认不读本地数据库） |
| `npm run eval:gate` | 运行 SkillBench 并执行质量门禁（CI 使用） |
| `npm run icons:sync` | 从 `@neaticons/react` 同步图标到 `public/icons-data.js` |

CI（`.github/workflows/ci.yml`）在 Node 22 下依次执行安装、`npm run check`、`npm test`、`npm run eval:gate` 与 `npm run test:smoke`。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KIMI_API_KEY` | 空 | OpenAI 兼容接口密钥；为空时仅禁用 AI 精排与模型提炼 |
| `KIMI_BASE_URL` | `https://api.moonshot.cn/v1` | 接口地址（支持本机 Ollama 等私有端点） |
| `KIMI_MODEL` | `k3.2-flash` | 模型名称 |
| `GITHUB_TOKEN` | 空 | GitHub Token，用于代码搜索及更高限流额度 |
| `PROXY_URL` | 自动探测本机 `7890` / `7897` | 海外站点抓取代理 |
| `CHROME_PATH` | 自动查找 | Chrome / Chromium 可执行文件路径 |
| `REDLIB_BASE_URL` | `https://redlib.tiekoetter.com` | Redlib 实例地址 |
| `CRAWL_CRON` | `20 3 * * *` | 5 段 cron 定时表达式（分 时 日 月 周） |
| `PORT` / `HOST` | `5190` / `127.0.0.1` | 监听端口与地址 |
| `TRUST_PROXY` | `false` | 是否信任反向代理的 `X-Forwarded-For` |
| `ALLOWED_HOSTS` | 空 | 额外允许的 `Host` 头域名（逗号分隔） |
| `ADMIN_TOKEN` | 空 | 管理口令；设置后 `/api/crawl*` 需携带 `Authorization: Bearer` |
| `ALLOW_LOCAL_ADMIN` | `1` | 未设置 `ADMIN_TOKEN` 时是否允许本机回环触发抓取 |
| `SEARCH_DAILY_PER_IP` | `60` | 单 IP 每日 AI 检索上限 |
| `SEARCH_LLM_DAILY_BUDGET` | `600` | 全站每日搜索通道模型请求预算 |
| `SKILLS_CATCH_DATA_DIR` | `./data` | SQLite 数据目录（测试隔离用） |

## API

- `GET /api/bootstrap`：分类计数、平台统计、上次运行与调度信息
- `GET /api/sources`：数据源健康状态、退避时间、下次调度与数据最后更新时间
- `GET /api/skills`：技能卡片列表（`category`、`platform`、`runtime`、`sort`、`q`、`minStars`、`limit`、`offset`，不含 `skill_md`）
- `GET /api/skills/:id`：技能详情、`skillMd` 原文、能力证据与推荐出处
- `POST /api/search`：自然语言检索，Body `{"query": "...", "ai": false}`；`ai: true` 才启用模型精排
- `GET /api/search/results`：读取已缓存搜索候选并在本地筛选排序（缓存键包含 `index_epoch` 与提示词版本哈希）
- `POST /api/feedback`：按用户切换点赞或收藏，Body `{"id", "kind": "up"|"save"}`
- `GET /api/posts`：原始推荐帖子流
- `POST /api/crawl`、`POST /api/crawl/stop`、`GET /api/crawl/status`：抓取触发、中止与状态

## 目录结构

```text
src/
  crawlers/         # 各平台抓取器（统一支持 AbortSignal）
  pipeline.mjs      # 采集 -> 提炼 -> 分析 -> staging 原子发布流水线
  dedup.mjs         # 仓库路径与语义去重合并
  local-search.mjs  # 零 Token 本地混合检索、约束门控与阶段解释
  search.mjs        # 检索编排、index_epoch 缓存与可选 AI 盲评精排
  capabilities.mjs  # SKILL.md 能力静态提取、证据分级与隐私脱敏
  scoring.mjs       # 相关性、可信度、热度、维护与质量多因子评分
  cron.mjs          # 5 段 cron 解析与下次触发计算
  kimi.mjs          # 模型调用、并发通道、回执账本与熔断
  security.mjs      # 限流、配额、同源/Host 校验、防注入清洗与管理鉴权
  db.mjs            # SQLite（node:sqlite）schema 版本迁移、staging 与生命周期维护
  server.mjs        # HTTP 服务、DTO 分离与定时任务
public/             # 前端页面、Noto Serif SC / Cormorant Garamond 自托管字体分片、Neat Icons
scripts/            # 跑批、快照导出、SkillBench 门禁、仓库自检与图标同步脚本
evals/              # SkillBench 用例（dev + holdout）与脱敏公开评测快照
test/               # node:test 测试与 Playwright 冒烟测试
```
