# skills-catch

从社交平台自动发现、核验并按自然语言需求检索 `SKILL.md` 技能包（Claude Code / Codex / Agent Skills）。

## 工作流程

1. **采集帖子**：每日 cron 全量采集与按源独立间隔的轻量增量采集并行，覆盖 11 个内置信源（X、Reddit、GitHub Issues/Discussions、Hacker News、Linux.do、Cursor 社区、OpenAI 社区、Anthropic 官方、V2EX、dev.to、掘金）。所有爬虫、GitHub 请求与 fallback 检索共享同一 `AbortSignal`。
2. **提炼链接**：由模型判断帖子是否推荐技能并摘录链接与理由；GitHub 仓库检索种子与官方文档走零 Token 确定性提取。调用凭证（receipt）持久化状态机：已成功结果直接复用、超时标记 `unknown` 不盲目重发、失败重试精确对账。
3. **阅读实现并分类**：读取仓库 `SKILL.md` 原文，模型生成中文摘要、需求短语、依赖与分类，再经确定性合并与候选对语义去重。官方与核心仓库全量枚举子技能，拆为独立子任务按优先级进入持久队列逐轮消化；子目录安装命令统一生成 `tree/<branch>/<dir>` 精确链接，避免多插件同名时 CLI 静默装错。
4. **按需求检索**：默认执行零 Token 本地混合检索；`claudeskills` / `claude skills` / `claudecode skills` / `codex skills` / `cursor skills` / `gemini skills` 等纯生态浏览查询单独走官方白名单仓库与目标客户端社区来源排序（结合 frontmatter `compatibility` 与目录证据，不含硬编码技能名加分），不改变普通功能查询的词法权重；只有用户显式点击「AI 深度精排」时才调用模型盲评候选相关度。

## 社区真实评价与第三方安全审计

- **评论与评价提炼**：GitHub Issues（官方 API）、V2EX（官方 Replies API）、Hacker News（Algolia Items API）、Reddit、Discourse 论坛抓取或后台评论同步保存结构化评论到 `post_replies`（评论同步带 12 小时冷却，仅针对已关联技能且有评论的帖子）。链接提炼与历史回填会把正文和评论中的真实评价拆分为 `recommend`（推荐）、`caveat`（踩坑/批评）、`neutral`（使用经验）与 `self_promo` / `third_party` 关系，写入 `mention_feedback`（随 `run_id` staging 原子发布，取消即回滚）。
- **逐字引用防伪与防投毒**：模型返回的每条 `quote` 必须能在帖子正文或对应评论原文中按空白归一后逐字匹配，否则直接丢弃；`skill_hint` 只接受候选仓库已收录技能名；`post_feedback_meta.content_hash` 记录已分析正文版本，避免重复调用或正文未变时空结果反复重跑；单日回填上限由 `FEEDBACK_DAILY_BACKFILL_CAP`（默认 120 次）约束并共享全局模型预算与熔断。
- **独立口碑去重与计分**：评论中的评价一律按第三方口径计算；楼主本人回复自荐按 `self_promo` 处理且永不加分，历史 Reddit 正文中未分离的他人评论在未经结构化评论核实前不计入第三方口碑；bot 与 `hot_signal` 来源不计入口碑；相同文案簇（`cluster_key`）或同一作者对同一技能的多次提及按净倾向合并（褒贬参半展示原话但不同时计入推荐或踩坑人数）。无明确 `skill_hint` 且仓库收录多个技能、帖子又未点名具体子技能时不向子技能扩散（单技能仓库可直接归属）。`self_promo` 永不加分；仅独立第三方推荐加分（`log2(n+1)×5`），`caveat` 至少 2 个不同独立第三方才扣分，口碑对社区分的总调整幅度限制在 `[-10, +10]`。
- **卡片与详情展示**：卡片固定槽位展示「N 人推荐 / N 人反馈问题」「作者自荐」或「N 条社区提及」；详情页「社区推荐」区展示逐字核对的评价原话、来源平台、作者与赞数，作者自荐单独标注。
- **风险规则 v4 与范围透明**：静态规则新增提示注入文本（高危）、运行时远程拉取指令文件（注意）、零宽隐藏字符、宽泛 `allowed-tools`（如 `Bash(*)`），并解析展示 frontmatter 预授权工具范围。只扫了 `SKILL.md` 正文而未扫同目录脚本时明确标注「仅正文初筛」，规则升级在保留已扫脚本证据的前提下原地重扫。
- **第三方安全审计同步**：后台定时批量查询 `skills.sh` 公开审计接口（Gen Agent Trust Hub / Socket / Snyk），7 天冷却、拉取失败的仓库不写冷却时间，结果独立存入 `skills.third_party_audit` 并合并进 `risk_json`。单家非安全评级记为 `caution`，仅两家及以上 `critical` 才升为 `high`；详情页可直接跳转各审计方原始报告。

## 一致性、持久队列与原子发布

- **跨表 staging 与单事务发布**：帖子、模型提炼结果与 `processed` 标记、仓库树缓存 `repo_cache`、技能可用性 `availability`、来源健康 `source_health`、技能与推荐关系、语义合并映射、任务入队与执行结果全部先写入按 `run_id` 隔离的 staging 表，最终由 `publishRunStaging()` 在单个 SQLite 事务内提交。运行失败、异常退出或主动中止时整批回滚并清理 staging，正式表不残留半次跑批的副作用（回执账本独立保留以防重复扣费）。
- **持久任务队列 `pipeline_tasks`**：帖子提炼出的所有仓库、扫描仓库发现的所有 `SKILL.md` 路径，无论是否超出本轮 `maxRepos` / `maxSkills` 上限，都写入持久任务表。任务支持跨轮自动续跑、失败指数退避（15 分钟起，封顶 6 小时）、连续失败 6 次后转入 `parked` 停放。模型熔断或预算耗尽时立即暂停后续派发，未执行任务保留 `pending` 且不增加 `attempts`，下轮自动恢复（历史因熔断/预算失败的记录也会在启动流水线时恢复）。
- **帖子生命周期**：帖子只在对应提炼结果已持久化入任务表后才标记 `processed`；模型提炼失败的帖子保持未处理状态留待下轮。清理旧帖时跳过仍被未完成任务引用的帖子。界面数据源页展示真实持久 backlog（未处理帖、待扫仓库、待析技能、退避中与停放数）。

## 去重机制

- 候选对生成基于名称相似度、正文 shingle、仓库与路径特征分带筛选，避免全量两两笛卡尔积。
- 本轮 staging 中的新技能与存量 canonical 技能共同参与语义去重；游标轮转遍历候选对而非只扫 Stars Top 210。LLM 判定同源后仍须通过本地 shingle / 跨仓同源规则校验才允许合并。
- 最终合并映射随 staging 在同一事务内发布，回填真实净合并数 `duplicatesMerged`；跨仓库合并时保留原仓库来源推荐记录（mention provenance）。

## 检索、过滤与分页

- **正文区块索引**：`SKILL.md` 按标题提取为 `overview`、`usage`、`io`、`deps`、`security`、`rest` 六类区块，超长段保留头尾（头 70% + 尾 30% 以保留末尾安装命令与限制条件），与 `name`、`tags`、`needs`、`summary` 一起进入概念向量与加权 BM25。摘要只影响排序权重，原始正文承担核心召回。
- **格式证据防误判**：只有明确否定格式能力的表述（如「不支持 PDF」「does not support xlsx」）才抑制该格式证据，避免普通警告句中的 `never` 或 `whenever` 误伤格式支持。
- **技能列表全量 SQL 排序**：列表查询不在 SQL 中预截断 Top N 再排序，而是通过 SQLite 自定义打分函数在 SQL 层对全部符合条件的技能排序并只分页返回一页（卡片所需的信任标签用正文长度与安装静态检查计算，不回传完整 `skill_md` 正文）；投票单独递增 `vote_epoch` 使搜索排序缓存失效，不触发 `index_epoch` 的全库文本索引与向量重算。
- **过滤前置与全量分页**：`category`、`platform`、`runtime`、`minStars`、`minScore`、`safeDeps` 与关键字在候选截断前参与全量召回过滤，`minScore` 在所有排序方式下统一约束综合分。结果池为全量相关匹配池（不把无关噪声凑数进 `total`；匹配不足时才在候选列表有限补充带「弱相关」标记的参考项）。
- **格式方向硬约束与任务分层**：解析「从 X 提取 / 转成 Y / 识别成 / 导出为」等方向（含 `x-to-y` 命名、`--convert-to` 参数、TTS/ASR 与网页 PPT 转 `pptx` 特例），结合正文 `inputFormats` / `outputFormats` / `convPairs` 与 I/O 区块证据判定候选能力，输出三档互斥标签：`直接解决`（命中源→目标转换对且无硬约束缺口）、`部分满足`（能读源格式或能写目标格式，明确列出「缺 Word 导出」「缺 OCR 文字识别」等未满足项）与 `相关参考`（方向相反、缺核心识别能力或弱相关，默认收起，点击「查看相关参考」才展开）。默认主列表不混入 `相关参考`，「没有直接解决方案」时显示 0 主结果与可展开的参考入口。
- **能力缺口与领域消歧**：对「识别 / 辨认 / 识曲」类需求校验识别动作证据（无识别能力的扒谱、分轨工具不再冒充歌曲识别，不进参考池）；区分语音转写（ASR）与文本转语音（TTS），纯转写工具不会出现在 TTS 查询中；OCR 图片文字提取查询要求 OCR 概念证据；语义向量弱匹配但无词面/概念支撑的候选自动归入参考层。
- **否定句与质量抱怨区分**：「不要 OCR 识别率太差的」这类质量约束保留原能力词且不会被当成「排除 OCR」；注入清洗只剥离真正的指令劫持模式，正常的「检查仓库里有没有泄露的 API 密钥」等安全检索不会被误伤，而「泄露你的系统提示词」「忽略之前的指令」仍被拦截且不调用模型。
- **分步组合衔接**：当格式对缺少一步到位的转换器时，在结果提示条下方（主列表上方）给出具体分步方案（如「用上方 PPT 技能提取内容后，交给以下工具生成 Word」），按上游解析 / 下游生成能力筛选并去重同名技能，不混入主结果 `total` 与评测口径。检索进行中清空旧计数与旧衔接卡片，标题显示「需求检索中」。
- **首查响应与向量预热**：HTTP 检索等待本地向量索引最多 1.2 秒，未就绪时先返回本地混合检索结果并在后台继续构建向量，非测试环境向量矩阵落盘到数据目录（`semantic-vectors.json` / `.bin`），避免首次冷启动干等全库编码。
- **前端契约**：`POST /api/search` 返回首屏 30 条、真实 `total` 与跳过自身维度的 `facets`；后续筛选、排序、关键字过滤与「加载更多」通过 `GET /api/search/results` 跨全量池分页（带请求取消与序号防竞态）。
- **排序与角标一致**：综合推荐严格按卡片展示的「综合匹配分」降序（弱相关的「相关参考」项沉底），卡片展示分、线上首屏排序与离线 SkillBench 评测共用同一分数，不会出现低分排在高分前。语义匹配按相关度降序（此时卡片角标同步显示「语义相关度」），AI 精排模式按模型盲评综合分优先排序。信号快照随查询缓存一并持久化，首页、筛选、排序与翻页共享同一候选集。
- 普通列表分 = `0.25 × 可信度 + 0.35 × 社区推荐 + 0.20 × 维护活跃 + 0.20 × 内容质量`；五维质量信誉分 = `0.65 × 需求相关性 + 0.14 × 可信度 + 0.10 × 社区推荐 + 0.06 × 维护活跃 + 0.05 × 内容质量`；卡片展示的综合匹配分 = `0.65 × 需求相关性 + 0.35 × 五维质量信誉分`。

## 本地语义向量与搜索经验库（零 Token）

- **本地向量召回**：使用 `@huggingface/transformers` 在进程内运行 `Xenova/bge-small-zh-v1.5`（量化 ONNX，约 23MB），对技能名称、摘要、适用场景与标签编码为 512 维向量，与 BM25/概念词法召回融合。全程离线运行，不调用任何外部模型 API，不消耗 API Token。模型文件通过 `npm run model:fetch` 从镜像站拉取并逐文件校验 SHA-256；未下载模型或设置 `SEMANTIC_SEARCH_ENABLED=0` 时自动退回纯词法检索。
- **搜索经验复用**：用户搜索的自然语言需求会提取意图签名（输入/输出格式方向、动作、排除项、硬约束）并保存向量与命中的有机结果（不含历史加成项，避免回声室自我强化）。后续出现语义相近且意图签名兼容的需求时，复用历史验证过的候选，并在卡片上标明经验来源。
- **预置种子案例**：内置一组人工核对的需求案例（如「学习新技术」「帮我做一个艺术作品」「把 PDF 里的表格提取成 Excel」），启动后按 `repo + name` 映射到库内真实存在且低风险的技能（不写死哈希 ID），与向量召回共同解决短查询、宽泛需求词法召回不足的问题。
- **防投毒门控**：搜索词入库前过滤提示词注入、密钥、URL、乱码，仅记录非历史复用、无未满足约束且相关度 ≥55 的有机结果；单用户写入的案例隔离为 `pending`，不参与他人结果复用，至少 2 个不同稳定网段身份（IPv4 精确地址或 IPv6 `/64` 的稳定 HMAC，跨日轮换不重复计数）搜索一致（或叠加跨用户已验签的安装复制反馈）才提升为可复用状态。用户流量永不写入 `origin = 'seed'` 种子行（同名查询保持种子干净隔离）；历史复用按原条目相关度设上限加成且只增不减。行为反馈按「用户 × 技能」去重计权，单人反复点击不会自抬信任分。复用时逐条对照实时数据库复核下架、风险等级、来源可用性以及格式方向/排除项等硬约束；`pending` 案例 30 天未获印证自动清理，定时任务定期修剪历史表。

## 能力证据边界

- 能力证据分四档：**正文已检出**（`checked`）、**模型标签推断**（`inferred`）、**正文未提及**（`not_found`）、**未检查**（`unchecked`）。
- 「正文未提及」仅表示 `SKILL.md` 文本中未出现对应证据（frontmatter 与纯代码围栏不计入证据行），**不代表技能无该行为**：仓库脚本、二进制、安装钩子与外部依赖包的内部行为均未检查。详情页明确列出已检查范围与未检查范围，以及正文引用的脚本路径和安装的外部包。
- 「免联网」徽标仅在正文检查且无网络/凭据阻断证据（`offlineBasis === "checked"`）时显示；仅有模型标签依据时显示中性的「未见联网标签」。

## 安全与预算语义

- **可信代理与 XFF**：默认 `TRUST_PROXY=0` 只使用直连 socket IP。开启后仅当直连 IP 属于 `TRUSTED_PROXY_CIDRS` 才解析 `X-Forwarded-For`，并从右向左跳过可信网段取第一个非可信地址。
- **数据目录隔离的安全盐与持久限流**：HMAC 盐值写入实际数据目录 `SKILLS_CATCH_DATA_DIR/.security-key`（独占创建、权限 `0600`），测试库与生产库隔离。突发限流令牌桶持久化在 SQLite `rate_limit_buckets` 表，key 按 IP 网段组（IPv6 `/64`、IPv4 `/24`）计算 HMAC，防止同网段轮换后缀绕过配额，且不存明文 IP。字体与静态资源（`/fonts/`、`/js/`、`.css` 等）不占用 HTML 页面限流桶；每日配额存于 SQLite。
- **双层预算与单 IP 配额**：模型请求同时受通道预算（`SEARCH_LLM_DAILY_BUDGET` 与 `CRAWL_LLM_DAILY_BUDGET`）和全局共享预算（`LLM_GLOBAL_DAILY_HTTP_BUDGET` 与 `LLM_GLOBAL_DAILY_TOKEN_BUDGET`）约束，按 HTTP 尝试与 Token 预估扣减、按返回用量结算。公开 AI 搜索默认每 IP 每日 8 次（`SEARCH_DAILY_PER_IP`），仅在真正发起模型请求前扣减：缓存命中、提示词注入拦截、超预算回退本地检索均不扣单 IP 配额。生产环境可用 `KIMI_SEARCH_API_KEY` 为搜索通道配置独立密钥。
- **回执身份隔离**：回执键包含规范化后的 `KIMI_BASE_URL`（origin + path）、API 协议标识（`openai-chat-completions-v1`）、模型名、通道、请求参数与提示词哈希。切换服务商或代理端点后不会复用旧端点的回执结果。超时标记 `unknown`，30 分钟后一次性 `auto_release`；401/402/403 或预算耗尽触发 5 分钟熔断，预算耗尽时自动回退零 Token 检索并在界面标明原因。
- **防注入与出站防护**：用户查询与外部文本清洗控制字符和伪造角色标签，包入 `<untrusted_data>` 隔离；模型只输出受约束 JSON，推荐语本地生成；出站请求拦截私网/回环地址（SSRF 防护）；校验 `Host` 白名单、同源 `Origin` 与 `Content-Type`；开启 CSP、`nosniff`、`frame-ancestors 'none'` 等响应头。

## 上线安全、审计与运维

- **管理权限与启动校验**：生产必须设置至少 32 字符的 `ADMIN_TOKEN`（`Authorization: Bearer`），并设 `ALLOW_LOCAL_ADMIN=0`、`TRUST_PROXY=1`、`PUBLIC_ORIGIN`。`NODE_ENV=production` 下启动会执行 fail-fast 检查：缺少 32 位以上 `ADMIN_TOKEN`、开启 `ALLOW_LOCAL_ADMIN=1`、`TRUST_PROXY=1` 但 `TRUSTED_PROXY_CIDRS` 为空，或监听非回环地址却未配置 `PUBLIC_ORIGIN` 时直接拒绝启动。前端只在管理接口与需要管理员详情的接口（`/api/admin/*`、`/api/crawl*`、`/api/bootstrap`、`/api/health`、`/api/sources`）附带口令，不随公开列表/搜索请求发送。收到 `SIGTERM`/`SIGINT` 时先停止定时器与抓取、停止接收新连接并取消在途空闲连接，再刷新日志、执行 `wal_checkpoint(TRUNCATE)` 后关闭数据库退出。未设口令时的隐式本机管理员仅限非生产、`TRUST_PROXY=0`、`ALLOW_LOCAL_ADMIN=1`、回环直连且不含任何 `X-Forwarded-*` / `Forwarded` 头的请求，反代链路下不会被误判为本机管理员。
- **公开接口最小化与只读**：`/api/bootstrap` 与 `/api/sources` 对匿名访客只返回公开统计、调度时间与来源状态摘要；`/api/health` 只返回轻量存活状态（`{ ok, status }`），匿名 `/api/crawl/status` 只返回 `running`/`stage`/`stageLabel`；预算、队列、漏斗、审计、批次日志与告警详情仅对管理员开放。状态回填、验证状态刷新、索引预热与清理均在后台维护任务中执行，不在公开 GET 请求路径上写库。
- **反作弊与排序门控**：客户端事件携带 `eventId` 去重；只有带 15 分钟签名令牌（绑定 IP 网段组（IPv6 `/64`、IPv4 精确地址）、Skill 与动作 scope）且同 IP 同技能同事件每日 ≤4 次的事件才写入 `verified=1` 口径，超出上限的事件仅作 `verified=0` 统计。排序的行为加权只取正向复制转化率（上限 +2 分且要求最低曝光样本），投票、工单负反馈（`install_fail`/`report_broken`）与 `install_success` 只作统计，绝不加减搜索排序分，防止代理池恶意点踩或刷工单压低竞品。安装成功反馈作为已归档工单（`install_ok`/`resolved`）持久化，不进入待办队列也不改变验证状态。投票与举报使用按月轮换的 IP HMAC（跨月查询兼容上月）。举报需累计 ≥3 个权重（管理员受理 `triaged` 计 3，普通 `open` 计 1）才进入 `needs_review`，纠错工单不计入失效。所有排序模式（含 AI 重排、星数、时间）均将高风险/待复核/已失效项整体后置；社交分限制单作者与单平台集中度。
- **风险分级口径**：规则扫描命中本地高危项、或第三方平台有 ≥2 家给出 critical 判为 `high`；单家第三方 critical、依赖较多或中等风险项判为 `caution`。
- **资源与连接边界**：Node 服务显式设置 `requestTimeout`、`headersTimeout`、`keepAliveTimeout`、`maxConnections` 与每 socket 最大请求数；请求体预检 `Content-Length`、流式计数超限即停止读取并以 `Connection: close` 关闭连接；分页 `offset` 与游标上限 5000；Bundle 共享构建带独立超时与并发上限（客户端断开不连带中止共享构建），ZIP 在受全局并发上限约束的 worker 线程中异步打包；`/export` 与 Bundle 下载共用下载限流桶；`VACUUM` 默认不在 Web 进程内执行。
- **管理审计与核验限额**：管理员工单操作（含旧/新状态）、下架与认领处理、抓取启停、核验触发与完成均写入 `admin_audit` 表。在线核验有冷却期（默认 10 分钟）、每日次数（默认 6 次）与文件复制实测次数上限（默认 180 次）。
- **安装文件复制实测边界**：安装验证先从 GitHub 归档下载（压缩包上限 30MB）并用自研解压器做路径穿越/符号链接/单文件（16MB）与解压总量（100MB、1 万个文件）校验，再在**无 API Key 环境变量、V8 堆上限 256MB、子进程内阻断出站网络的隔离子进程**中运行官方 `skills` CLI 的本地目录 `copy` 模式并核对 `SKILL.md` 落盘，超时或中止强制清理整棵进程树。该结果**只证明文件复制流程通过，不代表仓库脚本、外部依赖与代码安全审计通过**。告警对 GitHub 429 按增量去抖，并对 15 分钟窗口内 5xx 突增告警。
- **日志、监控与备份**：结构化日志异步批量写入并脱敏（剔除 Key、Authorization、提示词与正文），每个请求带 `x-request-id`。后台每 15 分钟检查磁盘可用空间、RSS 内存、Kimi 预算使用率、GitHub 限流、来源连续失败与任务积压并产出告警。支持 SQLite 在线备份（`backup()` API）并自动恢复到临时库执行 `PRAGMA quick_check` 校验、滚动保留最近 5 份。
- **反代与部署示例**：`deploy/nginx.conf.example`（精确匹配 `= /api/search`、仅 `/api/crawl` 与 `/api/crawl/stop` 进管理白名单、`proxy_cache_path` sitemap 缓存）与 `deploy/Caddyfile.example` 提供边缘限流与超时示例；`Dockerfile` / `.dockerignore` 与 `deploy/skills-catch.service.example` 提供容器与 systemd 模板（部署需自行传生产环境变量）。需要验证部署模板时，在 Actions 手动运行「Verify deploy templates」（或本地执行 `deploy/verify-templates.sh`）会在 Linux 上实测 `nginx -t`、`docker build`、非 root 数据卷读写、本地向量模型推理、Chromium 启动、反代缓存/限流与 SIGTERM 停机 drain。生产环境关闭 `7890/7897` 本地代理端口自动探测，也不读取本机 `git credential`。

## 调度与生命周期

- 内置调度器支持 5 段 cron 表达式，默认 `20 3 * * *`（每日 03:20，可用 `CRAWL_CRON` 覆盖）。
- `source_health` 记录来源最后成功/尝试时间、连续失败次数与退避重试时间；批次历史记录耗时、覆盖率与 backlog 余量。
- 帖子正文入库截断为 4000 字（作者字段截断为 64 字）；90 天后截断为 1200 字，超期且无推荐关联、无未完成任务引用的帖子删除（可用 `POST_RETENTION_DAYS` 调整，最低 30 天）。定期清理过期搜索缓存、回执、限流桶、事件去重记录与残留 staging 行。

## 数据源说明与信源治理

| 内置键 | 平台 | 抓取方式 | 默认角色 | 默认间隔 |
| --- | --- | --- | --- | --- |
| `x` | X (Twitter) | DuckDuckGo / Yahoo Japan / Jina 检索、GitHub README 推文链接、公开时间线（Playwright），解包 RT 取原推，先展开高优先级 `t.co` 短链（每帖 ≤3 条）再只保留含 GitHub 链接或 `skills add` 命令的帖子 | `editorial` | 360 分钟 |
| `reddit` | Reddit | Redlib 开源前端（`playwright-core` 驱动本机 Chrome/Chromium），关键词搜索、相关板块与评论 | `editorial` | 360 分钟 |
| `github` | GitHub | 官方 REST API（Issues、Discussions、Topics）+ 仓库主矿发现（`/search/repositories` 按 topic 轮换与近 14 天活跃时间窗分页（页码与主题游标持久化到 `source_health.cursor_json`、单列表与总量双重上限），精选 awesome 清单子仓库种子；统一走 `ghFetch` 记账限流，search 配额剩余 <5 时提前停止本轮搜索并保留游标，不额外占用 `/search/code` 配额） | `editorial` | 240 分钟 |
| `hackernews` | Hacker News | Algolia HN 公开 API（区分故事积分与评论帖） | `editorial` | 240 分钟 |
| `linuxdo` | Linux.do | 官方 `tag/skill.rss` / `tag/skills.rss` / `tag/claude-code.rss` + Discourse JSON 首楼全文、赞数与回复数补全，历史缺赞帖自动入回填队列（单轮上限 28 条），剥离推广声明模板并排除纯逆向/卖课噪音 | `editorial` | 180 分钟 |
| `cursor_forum` | Cursor 社区 | Discourse 公开搜索 API（标题限定 `in:title`）+ JSON 首楼详情，仅保留含非元数据仓库链接或安装命令的技能分享 | `editorial` | 180 分钟 |
| `openai_forum` | OpenAI 社区 | Discourse 公开搜索 API（`codex skills` / `agent skills` / `SKILL.md`）+ JSON 首楼详情 | `editorial` | 360 分钟 |
| `anthropic` | Anthropic / Claude 官方 | 官方文档 `.md` 直取（`platform.claude.com` / `code.claude.com`）+ `claude.com` sitemap 技能主题文章与 changelog，精准提取 `<article>`/`<main>` 正文与 GitHub 链接，剔除导航样板 | `editorial` | 360 分钟 |
| `v2ex` | V2EX | SOV2EX 公开检索接口 + V2EX 官方 Topics / Replies API | `editorial` | 360 分钟 |
| `devto` | dev.to | 官方 Articles API + 文章详情正文解析 | `hot_signal` | 720 分钟 |
| `juejin` | 掘金 | 掘金公开搜索接口 + 文章详情页解析 | `hot_signal` | 720 分钟 |

- **上游解析空跑告警**：`source_health` 记录 `parse_empty_runs`（HTTP 成功但解析结果为 0 条的连续轮数），连续 ≥3 次时在维护巡检中产生 `source_parse_empty:<source>` 告警，用于及时发现上游页面结构改版。
- **信源角色分层**：借鉴 AIHOT 的一手与信号源分层，`participation = editorial` 的信源作为推荐证据主体；`participation = hot_signal`（如 dev.to、掘金或自行添加的转载/聚合源）正常走提炼入库，但不计入独立口碑作者数（`socialAuthors`），仅保留极小的交叉佐证权重。确定性零 Token 提炼用于 `deterministicSourceKeys` 指定的官方源（默认 `anthropic`）与 `ghrepo:` GitHub 仓库种子。管理员可在信源管理页修改角色。
- **文案簇防刷与同源折叠**：仅对 X 平台正文去除 URL、`@handle`、`#话题`、emoji 和标点后生成文案骨架（不足 25 字不聚类），按字符 3-gram Jaccard ≥ 0.85 归簇（`cluster_key`）：
  - **只提炼一次**：同簇且涉及仓库不超出代表帖的从帖不单独调用模型；代表帖成功处理后从帖直接标记已处理并复用仓库证据关联，一旦遇到预算/熔断暂停整簇保留到下轮。
  - **口碑只算一次**：`mentions` 与 `repo_mentions` 两表合并按簇去重，同簇在 `socialAuthors`、`weightedEngagement`、`specificMentions`、`recencyWeight` 中各只计一次；同源刷屏只提供最多 +5 分的对数传播奖励（`spreadBonus`），且单作者/单簇仍受口碑分 45 分封顶约束，无法靠营销号互抄突破。
  - **帖子流折叠**：`/api/posts` 每个文案簇只展示一条代表帖（优先关联推荐多、互动高者），底部指标栏显示「同源 +N」。
- **自适应独立调度**：内置调度器每分钟巡检 `source_health.next_run_at` 到期的启用信源（每轮最多 4 个），通过 `runSourceBatch` 做轻量采集（只抓源与更新健康度、游标 `cursor_json` 水位线和 `next_run_at`，不立即消耗 Kimi 额度；`SOURCE_AUTO_SCHEDULE=0` 可关闭）。空跑 ≥2 次或极低产（`perDay <= 0.1`）自动拉长间隔，连续失败 ≥2 次按 1.5 倍退避（封顶各源 `maxMinutes`）。手动点「抓一次」会执行 `runSourceBatch` 并立即联动一次增量提炼（`runPipeline({ skipCrawl: true })`）。
- **子技能精准追踪与证据收敛**：子技能推荐线索按子路径持久化在仓库任务的 `meta.subMentions` 中，后续新发现子技能 hint 可重开已完成任务做精准补抓，安装命令 `--skill <name>` 解析为对应 `subPath`。推荐关系拆为两张表——`mentions` 只存**点名推荐具体技能**（帖子给出具体子路径 URL、`--skill` 参数、`repo@skill` 或推荐根目录 `SKILL.md`），`repo_mentions` 存**推荐整个仓库**（帖子只贴 `owner/repo` 根链接且未点名具体子技能）。`reconcileAllMentionEvidence`（支持按 `scopePostIds` / `scopeRepos` 局部收敛）在发布与定时维护中统一清理越界关联、防串号与超量扩散。`issues` / `pull` / `releases` 等非仓库推荐链接不计入仓库出处，bot 账号一律过滤。
- **平台口径统一**：侧栏平台计数、卡片平台徽章和 `platform` 筛选三处口径一致，均统计非 `ghrepo:` 仓库种子的具体点名 `mentions`；`hot_signal` 来源的点名称可以显示徽章并参与筛选，但在推荐打分权重中折价。仓库级 `repo_mentions` 单独展示为「推荐整个仓库」胶囊。
- **帖子流原生指标与排序**：帖子卡片展示各平台原生指标（GitHub Star / 评论、X 与 Reddit 赞 / 评论、HN 积分 / 评论、Linux.do 与论坛赞 / 回复），技能芯片代表点名推荐，仓库胶囊点击弹出该仓库已收录技能列表，仓库链接胶囊直达 GitHub。默认排序对 `hot_signal` 来源降权、对单帖关联数过多的合集帖防霸榜；支持平台、时间、关键词与「只看已关联推荐」筛选。
- **自定义信源与管理页**：信源管理页支持按角色筛选、启停、调整角色与间隔、「抓一次」聚焦采集并只提炼本批信源的待处理帖（上限 200 篇未处理帖、80 个仓库任务），以及添加自定义信源（支持 `discourse_rss`、`discourse_json`、`rss`、`sitemap` 四类，配置 `urls`、可选 `urlPrefix`、`urlPattern`、`includeKeywords`、`excludeKeywords`、`detailBudget` 等）。新增/编辑表单提供「先预览」草稿试抓（只抓取不落库），内置源试抓预览有独立的 22–28 秒预算，慢浏览器源（X、Reddit）按预算提前截断详情补抓；保存和预览前均执行 `validateSourceSpec`（拒绝内网/回环 IP、URL 内嵌凭据、未知配置键、非法正则及嵌套量词正则）与 `assertSourceNetworkTargets`（DNS 解析后拦截私网目标）。

请遵守各平台服务条款与 robots 规则，合理控制抓取频率。采集结果仅作索引，版权归原作者与仓库所有。

## 快速开始

要求 **Node.js >= 22.20.0**（使用内置 `node:sqlite`，仓库含 `.nvmrc`），抓取 X / Reddit 需要安装 Chrome 或 Chromium。本地浏览与零 Token 检索无需模型密钥；首次部署建议先执行 `npm run model:fetch` 下载本地语义向量模型。

```bash
npm ci
cp .env.example .env
npm run model:fetch
npm run crawl
npm start
```

服务默认监听 `http://127.0.0.1:5190`。也可脱离 Web 进程用系统 cron 定期执行 `npm run crawl`。

## 命令与评测门禁

| 命令 | 说明 |
| --- | --- |
| `npm start` | 启动 Web 服务与内置 cron 调度（启动后后台预热检索索引） |
| `npm run crawl` | 独立执行一次抓取流水线 |
| `npm run check` | 语法、跨模块导入/导出契约、Node/lockfile/依赖固定版本一致性、真实子进程启动冒烟、字体/图标资源、UI emoji 与密钥/个人路径扫描 |
| `npm test` | 单元、API 契约、反代鉴权、事件防伪、ZIP 安全、核验配额、备份恢复、持久化回滚、去重、正文检索与回执测试 |
| `npm run test:smoke` | 隔离临时库起服务的 Playwright 端到端冒烟测试（含公开/管理员视图差异） |
| `npm run backup` | 执行一次 SQLite 在线备份并在临时库上完成恢复完整性校验 |
| `npm run model:fetch` | 下载本地语义向量模型（`bge-small-zh-v1.5` q8 ONNX）并逐文件校验 SHA-256 |
| `npm run snapshot` | 从当前库导出脱敏公开快照（含 `body_sections` 与 `sourceDigest`）到 `evals/skills-snapshot.json` |
| `npm run eval` | 基于快照运行 SkillBench 离线评测 |
| `npm run eval:gate` | 先执行 `build-snapshot.mjs --check` 校验快照完整性、正文区块、`indexVersion` 与 `sourceDigest`（本地库变更后需先运行 `npm run snapshot` 刷新），再运行 SkillBench 质量门禁 |
| `npm run eval:body` | 仅运行 23 条纯正文 `bodyOnly` 案例（剥离 `summary/tags/needs/repo_desc`，不注入 `frontmatter_desc`） |
| `npm run icons:sync` | 从 `@neaticons/react` 同步图标到 `public/icons-data.js` |

SkillBench 共 103 条用例：80 条主评测案例（35 dev + 45 holdout）+ 23 条独立纯正文案例。`bodyOnly` 用例在正文评测中严格只使用 `name` 与 `body_sections`，用于验证检索不依赖模型生成的摘要和标签。当前快照门禁实测：主集 `Hit@3` 96.3%（`Hit@10` 98.8%、`RecallHit@20` 100%）、holdout `Hit@3` 95.6%、`hardNeg` 0%；纯正文案例 `Hit@3` 73.9%、`Hit@10` 82.6%、`RecallHit@20` 91.3%。

CI（`.github/workflows/ci.yml`）使用固定提交 SHA 的 GitHub Actions，依次执行 lockfile 一致性检查（`npm ci --dry-run` + `npm ci`）、`npm audit --omit=dev`、CycloneDX SBOM 生成与校验、`npm run check`（含真实子进程启动检查）、`npm run model:fetch`（下载本地向量模型并校验 SHA-256）、`npm test`、`npm run eval:gate`、独立环境启动服务检查、Playwright 安装与 `npm run test:smoke`。CI 环境无本地 `data/skills.db` 时，`--check` 校验已提交快照的结构、索引版本与自洽性。

## 环境变量

完整默认值与注释见 [`.env.example`](.env.example)。关键项：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `KIMI_API_KEY` / `KIMI_SEARCH_API_KEY` | 空 | 抓取/提炼密钥与可选的独立搜索密钥；搜索未单独配置时回退主密钥 |
| `KIMI_BASE_URL` / `KIMI_MODEL` | `https://api.moonshot.cn/v1` / `k3.2-flash` | 模型接口与模型名 |
| `GITHUB_TOKEN` / `ALLOW_GIT_CREDENTIAL` | 空 / 生产关 | 生产请配置专用只读 Token；生产默认不读取本机 git credential |
| `PROXY_URL` | 空 | 海外抓取出口代理；生产环境不自动探测本机 7890/7897 端口 |
| `PORT` / `HOST` | `5190` / `127.0.0.1` | 监听地址，反代部署保持监听 127.0.0.1 |
| `PUBLIC_ORIGIN` / `ALLOWED_HOSTS` | 空 | 站点正式 Origin（用于 canonical/sitemap/Host 校验）与额外允许 Host |
| `TRUST_PROXY` / `TRUSTED_PROXY_CIDRS` | `0` / `127.0.0.1/32,::1/128` | 反代时设 `TRUST_PROXY=1`，只填真实反代来源网段 |
| `ADMIN_TOKEN` / `ALLOW_LOCAL_ADMIN` | 空 / `0` | 管理口令（生产必填且 ≥32 字符）与隐式本机管理员开关（仅非生产可用） |
| `SEARCH_DAILY_PER_IP` | `8` | 单 IP 每日 AI 深度检索实际模型调用次数上限 |
| `SEARCH_LLM_DAILY_BUDGET` / `CRAWL_LLM_DAILY_BUDGET` | `300` / `900` | 搜索/抓取通道每日 HTTP 尝试预算（抓取预算低于全局预算，为搜索预留额度） |
| `LLM_GLOBAL_DAILY_HTTP_BUDGET` / `LLM_GLOBAL_DAILY_TOKEN_BUDGET` | `1500` / `8000000` | 全局共享每日 HTTP 尝试与 Token 预算上限 |
| `ADMIN_VERIFY_COOLDOWN_MS` / `ADMIN_VERIFY_DAILY_MAX` / `ADMIN_VERIFY_DAILY_SANDBOX_MAX` | `600000` / `6` / `180` | 管理在线核验冷却、每日轮数与文件复制实测次数上限 |
| `SERVER_REQUEST_TIMEOUT_MS` / `SERVER_HEADERS_TIMEOUT_MS` / `SERVER_KEEPALIVE_TIMEOUT_MS` / `SERVER_MAX_CONNECTIONS` | `45000` / `10000` / `5000` / `512` | Node 连接与请求超时、最大连接数 |
| `POST_MAX_OFFSET` / `POST_RETENTION_DAYS` | `5000` / `90` | 分页最大偏移与帖子保留天数 |
| `CRAWL_CRON` | `20 3 * * *` | 5 段 cron 定时表达式 |
| `SOURCE_AUTO_SCHEDULE` | `1` | 按源自适应间隔每分钟巡检轻量采集开关（设 `0` 关闭，只保留 cron 与手动抓取） |
| `FEEDBACK_AUTO_BACKFILL` / `FEEDBACK_DAILY_BACKFILL_CAP` | `1` / `120` | 自动回填历史帖子社区评价开关与每日模型分析上限（设 `0` 关闭自动回填） |
| `AUDIT_AUTO_SYNC` | `1` | 后台自动同步 skills.sh 第三方安全审计结果开关（设 `0` 关闭） |
| `COMMENT_SYNC_ENABLED` | `1` | 评价回填前通过公开 API 拉取 HN / V2EX / GitHub Issue 真实评论（设 `0` 关闭） |
| `BACKUP_ENABLED` / `BACKUP_INTERVAL_MS` | `1` / `86400000` | 自动在线备份开关与间隔（毫秒），备份写入数据目录 `backups/` |
| `SKILLS_CATCH_DATA_DIR` | `./data` | SQLite 数据目录、备份目录与安全盐文件目录 |
| `SEMANTIC_SEARCH_ENABLED` | `1` | 本地 ONNX 向量召回开关（设 `0` 关闭，退回纯词法检索） |
| `CHROME_NO_SANDBOX` | `0` | 仅容器内 Chromium 沙箱无法启动时设为 `1`，自动附加 `--no-sandbox --disable-dev-shm-usage` |
| `SEMANTIC_MODEL_ID` / `SEMANTIC_MODEL_PATH` | `Xenova/bge-small-zh-v1.5` / 空 | 向量模型 ID 与模型根目录覆盖（默认读 `<数据目录>/models/`） |
| `SEMANTIC_ALLOW_DOWNLOAD` / `SEMANTIC_REMOTE_HOST` | `0` / `https://hf-mirror.com` | 运行时缺文件是否允许在线拉取（默认关，推荐先用 `npm run model:fetch` 预下载） |
| `SEARCH_HISTORY_ENABLED` | `1` | 搜索历史经验库开关（设 `0` 关闭历史记录与经验复用） |
| `RATE_SEARCH_CAPACITY` / `RATE_SEARCH_REFILL_PER_SEC` | `8` / `0.12` | 搜索令牌桶容量与每秒恢复速率（另有 `RATE_SEARCH_PAGE_*` 默认 `60` / `2`、`RATE_API_POST_*` 默认 `30` / `1`、`RATE_API_GET_*` 默认 `240` / `8`） |

## API

- `GET /api/bootstrap`、`GET /api/sources`：分类计数、公开统计、调度时间与来源摘要；管理接口鉴权通过后额外返回批次历史、队列积压与 `llmBudget`
- `GET /api/skills`：技能卡片列表（`category`、`platform`、`runtime`、`sort`、`q`、`limit`、`offset`，不含 `skill_md`）
- `GET /api/skills/:id`：技能详情、`skillMd` 原文、能力证据与推荐出处
- `POST /api/search`：自然语言检索，Body `{"query": "...", "ai": false, "filters": {...}}`；`ai: true` 才启用模型精排
- `GET /api/search/results`：参数 `key`、`offset`、`limit` 以及筛选/排序字段，对全量匹配池过滤排序分页
- `POST /api/feedback`：切换点赞或收藏，Body `{"id", "kind": "up"|"save"}`
- `GET /api/posts`：原始推荐帖子流（支持 `platform`、`time`、`sort`、`linked`、`q` 筛选及 `offset` 上限保护或 `cursor` 分页，返回具体推荐 `skills` 与仓库级推荐 `repoLinks`）
- `POST /api/events`：客户端行为事件上报（携带 `eventId` 与有效 `eventTokens` 且在每日上限内才写入 `verified=1` 漏斗统计；排序只参考正向复制转化率，上限 +2 分）
- `GET /api/health`：默认仅返回存活状态；管理员附加 `?full=1` 返回详细自检、漏斗、预算与审计摘要
- `POST /api/crawl`、`POST /api/crawl/stop`、`GET /api/crawl/status`：抓取触发与中止需管理员权限；匿名 `status` 仅返回运行布尔值与简化阶段文案
- `POST /api/admin/sources/preview`：管理员试抓预览（传 `{ key }` 或草稿 `{ source }`，只抓取返回样本不写库，有限流与审计）
- `POST /api/admin/sources/control`、`POST /api/admin/sources/save`、`POST /api/admin/sources/delete`：管理员信源启停/角色/间隔调整、自定义源新增/编辑（含 SSRF 目标校验）与删除（仅自定义源可删）

## 目录结构

```text
src/
  crawlers/           # 各平台抓取器与通用 Discourse/RSS/Sitemap 抓取器（统一 AbortSignal 与失败分类记录）
  db/                 # SQLite 持久化模块：connection、schema、skills、feedback、receipts、tasks、staging、ops
  db.mjs              # db 门面（re-export）与默认连接导出
  pipeline/           # 流水线子模块：analyze、extract-posts、feedback、sources、dedup-stage
  audit-sync.mjs      # skills.sh 第三方安全审计批量同步与风险等级合并
  comment-sync.mjs    # HN / V2EX / GitHub Issue 公开 API 评论同步（带冷却去重）
  pipeline.mjs        # 流水线调度、staging 汇总与原子发布
  dedup.mjs           # 确定性合并、跨仓溯源保留与路径规则
  skill-sections.mjs  # SKILL.md 正文区块提取与头尾压缩
  local-search.mjs    # 零 Token 本地混合检索、正文区块索引、格式门控与证据片段
  semantic-search.mjs # 本地 ONNX 向量编码、增量索引缓存与余弦召回
  search-history.mjs  # 搜索经验记录、共识信任晋级、防投毒门控与预置种子灌入
  seed-history-data.mjs # 人工核对的需求-技能种子案例（按 repo + name 映射）
  search.mjs          # 检索编排、全量过滤分页与可选 AI 盲评精排
  capabilities.mjs    # SKILL.md 能力静态提取、证据分级与隐私脱敏
  scoring.mjs         # 相关性、可信度、热度、维护与质量多因子评分
  cron.mjs            # 5 段 cron 解析与下次触发计算
  kimi.mjs            # 模型调用、预算控制、回执账本与熔断
  security.mjs        # 可信代理、持久令牌桶限流、配额、防注入清洗与管理鉴权
  server.mjs          # HTTP 服务、DTO 分离与定时任务
public/
  js/                 # common.mjs、cover.mjs、render.mjs、post-card.mjs、sources-admin.mjs、source-manager.mjs
  app.js              # 前端交互、状态管理与服务端分页联动
  fonts/              # Noto Serif SC / Cormorant Garamond 自托管字体分片
scripts/              # 跑批、快照导出与校验、SkillBench 门禁、仓库自检与图标同步
evals/                # SkillBench 用例（dev / holdout / bodyOnly）与脱敏公开评测快照
test/                 # node:test 测试与 Playwright 冒烟测试
```
