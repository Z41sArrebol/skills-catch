# skills-catch

从社交平台自动发现、核验并按自然语言需求检索 `SKILL.md` 技能包（Claude Code / Codex / Agent Skills）。

## 工作流程

1. **采集帖子**：定时抓取 X、Reddit、GitHub Issues / Topics、Hacker News、dev.to、V2EX、掘金上与 Agent Skills 相关的讨论与推荐。所有爬虫、GitHub 请求与 fallback 检索共享同一 `AbortSignal`。
2. **提炼链接**：由模型判断帖子是否推荐技能并摘录链接与理由。调用凭证（receipt）持久化状态机：已成功结果直接复用、超时标记 `unknown` 不盲目重发、失败重试精确对账。
3. **阅读实现并分类**：读取仓库 `SKILL.md` 原文，模型生成中文摘要、需求短语、依赖与分类，再经确定性合并与候选对语义去重。
4. **按需求检索**：默认执行零 Token 本地混合检索；只有用户显式点击「AI 深度精排」时才调用模型盲评候选相关度。

## 一致性、持久队列与原子发布

- **跨表 staging 与单事务发布**：帖子、模型提炼结果与 `processed` 标记、仓库树缓存 `repo_cache`、技能可用性 `availability`、来源健康 `source_health`、技能与推荐关系、语义合并映射、任务入队与执行结果全部先写入按 `run_id` 隔离的 staging 表，最终由 `publishRunStaging()` 在单个 SQLite 事务内提交。运行失败、异常退出或主动中止时整批回滚并清理 staging，正式表不残留半次跑批的副作用（回执账本独立保留以防重复扣费）。
- **持久任务队列 `pipeline_tasks`**：帖子提炼出的所有仓库、扫描仓库发现的所有 `SKILL.md` 路径，无论是否超出本轮 `maxRepos` / `maxSkills` 上限，都写入持久任务表。任务支持跨轮自动续跑、失败指数退避（15 分钟起，封顶 6 小时）、连续失败 6 次后转入 `parked` 停放。
- **帖子生命周期**：帖子只在对应提炼结果已持久化入任务表后才标记 `processed`；模型提炼失败的帖子保持未处理状态留待下轮。清理旧帖时跳过仍被未完成任务引用的帖子。界面数据源页展示真实持久 backlog（未处理帖、待扫仓库、待析技能、退避中与停放数）。

## 去重机制

- 候选对生成基于名称相似度、正文 shingle、仓库与路径特征分带筛选，避免全量两两笛卡尔积。
- 本轮 staging 中的新技能与存量 canonical 技能共同参与语义去重；游标轮转遍历候选对而非只扫 Stars Top 210。LLM 判定同源后仍须通过本地 shingle / 跨仓同源规则校验才允许合并。
- 最终合并映射随 staging 在同一事务内发布，回填真实净合并数 `duplicatesMerged`；跨仓库合并时保留原仓库来源推荐记录（mention provenance）。

## 检索、过滤与分页

- **正文区块索引**：`SKILL.md` 按标题提取为 `overview`、`usage`、`io`、`deps`、`security`、`rest` 六类区块，超长段保留头尾（头 70% + 尾 30% 以保留末尾安装命令与限制条件），与 `name`、`tags`、`needs`、`summary` 一起进入概念向量与加权 BM25。摘要只影响排序权重，原始正文承担核心召回。
- **格式证据防误判**：只有明确否定格式能力的表述（如「不支持 PDF」「does not support xlsx」）才抑制该格式证据，避免普通警告句中的 `never` 或 `whenever` 误伤格式支持。
- **过滤前置与全量分页**：`category`、`platform`、`runtime`、`minStars`、`minScore`、`safeDeps` 与关键字在候选截断前参与全量召回过滤，`minScore` 在所有排序方式下统一约束综合分。结果池为全量相关匹配池（不把无关噪声凑数进 `total`；匹配不足时才在候选列表有限补充带「弱相关」标记的参考项）。
- **前端契约**：`POST /api/search` 返回首屏 30 条、真实 `total` 与跳过自身维度的 `facets`；后续筛选、排序、关键字过滤与「加载更多」通过 `GET /api/search/results` 跨全量池分页（带请求取消与序号防竞态）。
- **排序与角标一致**：综合推荐按综合分降序（展示综合分），语义匹配按相关分降序（展示相关分），AI 精排模式按模型盲评得分优先排序。能力标签、来源平台、最低 Stars、评分门槛在分页间保持一致。
- 普通列表分 = `0.25 × 可信度 + 0.35 × 社区推荐 + 0.20 × 维护活跃 + 0.20 × 内容质量`；搜索综合分 = `0.65 × 相关性 + 0.14 × 可信度 + 0.10 × 社区推荐 + 0.06 × 维护活跃 + 0.05 × 内容质量`。

## 能力证据边界

- 能力证据分四档：**正文已检出**（`checked`）、**模型标签推断**（`inferred`）、**正文未提及**（`not_found`）、**未检查**（`unchecked`）。
- 「正文未提及」仅表示 `SKILL.md` 文本中未出现对应证据（frontmatter 与纯代码围栏不计入证据行），**不代表技能无该行为**：仓库脚本、二进制、安装钩子与外部依赖包的内部行为均未检查。详情页明确列出已检查范围与未检查范围，以及正文引用的脚本路径和安装的外部包。
- 「免联网」徽标仅在正文检查且无网络/凭据阻断证据（`offlineBasis === "checked"`）时显示；仅有模型标签依据时显示中性的「未见联网标签」。

## 安全与预算语义

- **可信代理与 XFF**：默认 `TRUST_PROXY=false` 只使用直连 socket IP。开启 `TRUST_PROXY` 后，只有当直连 socket IP 属于 `TRUSTED_PROXY_CIDRS`（默认 `127.0.0.1/32,::1/128`）时才解析 `X-Forwarded-For`，并从右向左跳过可信网段取第一个非可信地址，防止客户端直连伪造 XFF。
- **数据目录隔离的安全盐与持久限流**：HMAC 盐值写入实际数据目录 `SKILLS_CATCH_DATA_DIR/.security-key`（独占创建、权限 `0600`），测试库与生产库隔离。突发限流令牌桶持久化在 SQLite `rate_limit_buckets` 表，key 为 `scope:HMAC(IP)`，不存明文 IP，服务重启后状态不丢。每日配额同样存于 SQLite。
- **LLM 预算按 HTTP 尝试次数扣减**：每次实际发出的 HTTP 请求尝试（含失败重试）扣一次预算；回执命中与并发请求合并不会重复扣减。界面展示今日搜索通道已用尝试次数与上限。
- **回执身份隔离**：回执键包含规范化后的 `KIMI_BASE_URL`（origin + path）、API 协议标识（`openai-chat-completions-v1`）、模型名、通道、请求参数与提示词哈希。切换服务商或代理端点后不会复用旧端点的回执结果。超时标记 `unknown`，30 分钟后一次性 `auto_release`；401/402/403 或预算耗尽触发 5 分钟熔断，预算耗尽时自动回退零 Token 检索并在界面标明原因。
- **防注入与出站防护**：用户查询与外部文本清洗控制字符和伪造角色标签，包入 `<untrusted_data>` 隔离；模型只输出受约束 JSON，推荐语本地生成；出站请求拦截私网/回环地址（SSRF 防护）；校验 `Host` 白名单、同源 `Origin` 与 `Content-Type`；开启 CSP、`nosniff`、`frame-ancestors 'none'` 等响应头。

## 调度与生命周期

- 内置调度器支持 5 段 cron 表达式，默认 `20 3 * * 1`（每周一 03:20，可用 `CRAWL_CRON` 覆盖）。
- `source_health` 记录来源最后成功/尝试时间、连续失败次数与退避重试时间；批次历史记录耗时、覆盖率与 backlog 余量。
- 定期清理过期搜索缓存、30 天模型回执与用量、无引用且无未完成任务的旧帖（45 天）与残留 staging 行，并执行 `PRAGMA optimize` 与 WAL checkpoint。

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

服务默认监听 `http://127.0.0.1:5190`。也可脱离 Web 进程用系统 cron 定期执行 `npm run crawl`。

## 命令与评测门禁

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动 Web 服务与内置 cron 调度（启动后后台预热检索索引） |
| `npm run crawl` | 独立执行一次抓取流水线 |
| `npm run check` | 全部 JS/MJS 语法检查、字体/图标资源检查、UI emoji 与密钥/个人路径扫描 |
| `npm test` | 54 个单元、API 契约、持久化与取消回滚、去重、正文检索、回执与安全边界测试 |
| `npm run test:smoke` | 隔离临时库起服务的 Playwright 端到端冒烟测试（可用 `SMOKE_URL` 指向已运行实例） |
| `npm run snapshot` | 从当前库导出脱敏公开快照（含 `body_sections` 与 `sourceDigest`）到 `evals/skills-snapshot.json` |
| `npm run eval` | 基于快照运行 SkillBench 离线评测 |
| `npm run eval:gate` | 先执行 `build-snapshot.mjs --check` 校验快照完整性、正文区块、`indexVersion` 与 `sourceDigest`（本地库变更后需先运行 `npm run snapshot` 刷新），再运行 SkillBench 质量门禁 |
| `npm run eval:body` | 仅运行 23 条纯正文 `bodyOnly` 案例（剥离 `summary/tags/needs/repo_desc`，不注入 `frontmatter_desc`） |
| `npm run icons:sync` | 从 `@neaticons/react` 同步图标到 `public/icons-data.js` |

SkillBench 共 103 条用例：80 条主评测案例（35 dev + 45 holdout）+ 23 条独立纯正文案例。`bodyOnly` 用例在正文评测中严格只使用 `name` 与 `body_sections`，用于验证检索不依赖模型生成的摘要和标签。当前快照门禁实测：主集与 holdout `Hit@3` 均为 100%、`hardNeg` 为 0%；纯正文案例 `Hit@10` 95.7%、`RecallHit@20` 100%。

CI（`.github/workflows/ci.yml`）在 Node 22 下依次执行 `npm run check`、`npm test`、`npm run eval:gate`、显式安装 Chromium（`playwright-core/cli.js install --with-deps chromium`）与 `npm run test:smoke`。CI 环境无本地 `data/skills.db` 时，`--check` 校验已提交快照的结构、索引版本与自洽性。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KIMI_API_KEY` | 空 | OpenAI 兼容接口密钥；为空时仅禁用 AI 精排与模型提炼 |
| `KIMI_BASE_URL` | `https://api.moonshot.cn/v1` | 接口地址（纳入回执身份哈希） |
| `KIMI_MODEL` | `k3.2-flash` | 模型名称 |
| `GITHUB_TOKEN` | 空 | GitHub Token，用于代码搜索及更高限流额度 |
| `PROXY_URL` | 空 | 海外站点抓取代理 |
| `CHROME_PATH` | 自动查找 | Chrome / Chromium 可执行文件路径 |
| `REDLIB_BASE_URL` | `https://redlib.tiekoetter.com` | Redlib 实例地址 |
| `CRAWL_CRON` | `20 3 * * 1` | 5 段 cron 定时表达式 |
| `PORT` / `HOST` | `5190` / `127.0.0.1` | 监听端口与地址 |
| `TRUST_PROXY` | `false` | 是否启用 `X-Forwarded-For` 解析 |
| `TRUSTED_PROXY_CIDRS` | `127.0.0.1/32,::1/128` | 允许传递 XFF 的直连可信代理网段（逗号分隔） |
| `ALLOWED_HOSTS` | 空 | 额外允许的 `Host` 头域名（逗号分隔） |
| `ADMIN_TOKEN` | 空 | 管理口令；设置后 `/api/crawl*` 需携带 `Authorization: Bearer` |
| `ALLOW_LOCAL_ADMIN` | `1` | 未设置 `ADMIN_TOKEN` 时是否允许本机回环触发抓取 |
| `SEARCH_DAILY_PER_IP` | `60` | 单 IP 每日 AI 深度检索次数上限 |
| `SEARCH_LLM_DAILY_BUDGET` | `600` | 全站每日搜索通道模型 HTTP 尝试预算（按尝试次数计） |
| `SKILLS_CATCH_DATA_DIR` | `./data` | SQLite 数据目录与安全盐文件目录（测试隔离用） |

## API

- `GET /api/bootstrap`：分类计数、平台统计、上次运行、调度信息、`backlog` 持久队列统计与 `llmBudget`
- `GET /api/sources`：数据源健康状态、退避时间、下次调度、`backlog` 与数据最后更新时间
- `GET /api/skills`：技能卡片列表（`category`、`platform`、`runtime`、`sort`、`q`、`limit`、`offset`，不含 `skill_md`）
- `GET /api/skills/:id`：技能详情、`skillMd` 原文、能力证据与推荐出处
- `POST /api/search`：自然语言检索，Body `{"query": "...", "ai": false, "filters": {...}}`；`ai: true` 才启用模型精排
- `GET /api/search/results`：参数 `key`、`offset`、`limit` 以及筛选/排序字段，对全量匹配池过滤排序分页
- `POST /api/feedback`：按用户切换点赞或收藏，Body `{"id", "kind": "up"|"save"}`
- `GET /api/posts`：原始推荐帖子流
- `POST /api/crawl`、`POST /api/crawl/stop`、`GET /api/crawl/status`：抓取触发、中止与状态

## 目录结构

```text
src/
  crawlers/           # 各平台抓取器（统一 AbortSignal 与失败分类记录）
  db/                 # SQLite 持久化模块：connection、schema、skills、receipts、tasks、staging、ops
  db.mjs              # db 门面（re-export）与默认连接导出
  pipeline/           # 流水线子模块：analyze、extract-posts、sources、dedup-stage
  pipeline.mjs        # 流水线调度、staging 汇总与原子发布
  dedup.mjs           # 确定性合并、跨仓溯源保留与路径规则
  skill-sections.mjs  # SKILL.md 正文区块提取与头尾压缩
  local-search.mjs    # 零 Token 本地混合检索、正文区块索引、格式门控与证据片段
  search.mjs          # 检索编排、全量过滤分页与可选 AI 盲评精排
  capabilities.mjs    # SKILL.md 能力静态提取、证据分级与隐私脱敏
  scoring.mjs         # 相关性、可信度、热度、维护与质量多因子评分
  cron.mjs            # 5 段 cron 解析与下次触发计算
  kimi.mjs            # 模型调用、预算控制、回执账本与熔断
  security.mjs        # 可信代理、持久令牌桶限流、配额、防注入清洗与管理鉴权
  server.mjs          # HTTP 服务、DTO 分离与定时任务
public/
  js/                 # common.mjs、cover.mjs、render.mjs（ES 模块拆分）
  app.js              # 前端交互、状态管理与服务端分页联动
  fonts/              # Noto Serif SC / Cormorant Garamond 自托管字体分片
scripts/              # 跑批、快照导出与校验、SkillBench 门禁、仓库自检与图标同步
evals/                # SkillBench 用例（dev / holdout / bodyOnly）与脱敏公开评测快照
test/                 # node:test 测试与 Playwright 冒烟测试
```
