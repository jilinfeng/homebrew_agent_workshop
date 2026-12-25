# 个人与项目记忆

[返回文档首页](../README.md) · [记忆实现、评测集与优化路径](记忆功能实现与评测优化.md) · [语义整理试用与待补验收](../plan/README.md#待补验收)

跨项目复用、故障定位和离线计分见[记忆整理、召回与纠错实战手册](memory-recall/README.md)。

## v0.14.0 单通路整理、情景记忆与多版本回滚

`v0.14.0` 将旧版基础/语义双引擎及规则词典（`memory-phrases`、`memory-structure`、`memory-templates`、`memory-spans`、`memory-quantity`、`memory-claims`、`memory-nli`、`memory-extraction`、`memory-socket`、`memory-vectors`、`memory-semantic`）收敛为一条单次结构化整理路径，详见[设计文档](../plan/0.14.0-memory-rebuild.md)。

- **单通路片段整理（`memory-organizer.js`）。** 每次只处理 `memory_pending` 中合格的新增运行，按会话切分不超过 8,000 UTF-8 字节且不跨越被排除/未登记轮次的稳定片段。授权 `multiTurnConsent` 后包含清洗后的助手选项（剔除代码块、DSML、凭据及注入旧记忆的复述），并在同一次模型请求中生成语义提议（`ADD` / `REINFORCE` / `UPDATE` / `CONFLICT` / `IGNORE`）与可选情景摘要（`episodes`）。
- **服务端确定性校验与安全降级。** 校验严格 JSON Schema、来源归属、`option_run <= confirm_run` 先后顺序、原文逐字引用定位、目标版本与禁学围栏，以及新版高置信 `hasCredential`（`memory-credentials.js`，移除无上下文裸 3 位数字误杀规则）。中低置信或隐式 `UPDATE`、锁定或手工条目的 `UPDATE` 自动降级为 `memory_conflicts` 挂起待用户裁决（`keep_old` / `accept_new` / `split`），不再静默覆盖。
- **策略提示词（`memory-policy.js`）。** 工作区提供默认策略，项目支持 `inherit` / `append` / `override` 三种模式并独立维护 `policy_version`。编辑策略不会触发 `memory_reset()` 清空其他项目队列。
- **多版本与回滚（`memory_revisions`）。** 每次变更记录不可变版本（最多 20 版，最长 180 天），`reconcileFiles` 保留所有有效历史文件。回滚（`action: "rollback"`）核对当前修订后生成更高修订号并锁定，防止后续自动覆盖。删源触发器同步清理受影响的候选、开放冲突、情景和非用户历史版本，并重算 `p3_memories` 证据与 `option_runs`。
- **情景记忆与混合召回（`memory-episodes.js`、`memory-embeddings.js`）。** 情景记忆（每片段最多一条，单范围上限 500 条）默认在日常任务中静默，仅在回顾性问题（含时间/原因/历史讨论意图）中按共享预算（≤2 条、≤400 字节、计入总 6 条 / 800 token / 5% 窗口）注入。`memory_search` 新增 `type`（`semantic` / `episode` / `all`）与按用户时区左闭右开的 `after` / `before` 日期范围。`memory_context` 记录 `episodeVersions` 防止删源或更新后重放。可选 OpenAI 兼容 `/embeddings`（`pgvector` 不可用时自动退化为 `real[]` 存储）严格受授权、模型哈希与维度约束，前台查询预算 ≤35 ms（共用 80 ms 总截止时间），异常或超时自动降级回纯词法检索。
- **聊天回执（`workbench_scope.memory_run_review`）。** 回执状态扩展为 `saved` / `conflict` / `pending` / `episode` / `unconfirmed`，保留 `workbench_web` 无法直读 `memory_pending.consent` 的列级权限隔离。

迁移 `src/database/migrations/memory-v2.sql` 幂等扩展以上表与函数，并新增 6 参数 `workbench_scope.memory_admit` 重载以支持动态 token 预占（1,600–16,000）。

`v0.14.1` 修复单批 16 KB 预算溢出时未入选片段被误丢弃的问题（超额片段保留在 `memory_pending` 等待下一批处理，仅丢弃含凭据或空文本的无效运行），并扩展默认整理策略覆盖持久个人事实、背景、人物关系、日期及事件变更。`v0.14.2` 将整理输出上限提升至 6,000 token、单批片段数限制为 3 段，并在触发 `finish_reason=length` 截断时记录脱敏告警并安全抢救已闭合条目。

## v0.13.0 召回与修改

短追问可参考最近三条用户消息。切换任务或明确排除记忆时，应检查本轮实际注入的条目。管理端上下文诊断可查看追问召回及预算跳过情况。临时覆盖仅影响本轮，原记忆仍可能包含旧值。

工具修改已有条目需要审批和当前版本号。局部更正使用唯一匹配的原文和替换文本，匹配不唯一时应重新读取。审批期间版本发生变化时请重新核对内容再提交。

## v0.13.1 记忆使用边界与自动整理回执

本轮明确要求不使用记忆时，跳过自动注入、记忆工具读取和历史回放。该限制只对本轮生效，不删除已保存的记忆。

启用自动整理后，识别为明确长期偏好的消息会在回答下方显示整理状态。消息进入队列时显示「待整理」。后台处理后点击「刷新状态」或重新打开对话。当前范围内有效记忆的来源包含本轮消息时，界面才确认保存，重复表达给原条目补充来源也算。没有相应来源且已不在队列时显示「未确认」，包括条目后来被删除或归档的情况。回答生成时后台可能尚未开始，请以回执为准。阅读历史记录不触发整理或模型请求。

迁移 `memory-review-status.sql` 只允许 Web 角色在当前工作区查询队列里的运行编号。回执复用现有的来源数组与队列，旧消息不追补状态。

常规聊天中的明确编号或代号（如甲店、乙店、客户A）用于约束当前主题。单一标记的标题只匹配用户提到的对象，比较多个对象时可同时召回。未识别出明确标记时保留原有检索行为。这项规则不处理任意商号别名，也不替代工作区和项目权限。

### 真实回执离线复盘

使用 `45d387a` 的 `memory-12-v1` 双组回执，逐轮取会话开始前的可见条目和原始问题，按历史顺序重放选择逻辑。140 轮选中的记忆 ID 均与原回执一致，共 21 条引用。第 02 题两次推广任务已读到偏好，改动聚焦在正文视角、结尾与事实约束。第 11、12 题补充户型、预约状态与会议时间的提示约束。模拟模型检查实际请求中是否包含偏好和相应指引，不能据此重算真实模型的回答分数。

通过 `bash scripts/verify-workbench.sh --memory-flow` 验证整理回执、记忆边界与模型请求。设置 `P5_TEST_CHROME` 为浏览器可执行文件路径可同时验证页面刷新。

## W6.1 Markdown 记忆管理

「能力中心 → 记忆」可选择个人或具体项目，搜索标题、摘要和 Markdown 正文。打开编辑器可以预览、修改、锁定和删除条目。锁定保护手工内容免受后续自动整理覆盖，仍可由用户编辑。并发保存按版本检测，409 时请先保留自己的改动，再重新加载最新版。

个人文件位于工作区卷的 `memories/<workspace_id>/`。项目文件在 `projects/<workspace_id>/<project_id>/memory/`，与 Git 仓库及各工作副本分开。每个目录的 MEMORY.md 是生成的目录，entries 下保存带文件头的 Markdown。通过管理页修改，避免直接改盘导致哈希不符。PostgreSQL 只保留归属、版本、锁定状态、类型和内容哈希等控制信息。文件以版本命名，写入后才切换数据库指针，旧版本在提交后清理。

升级前先停止旧版 Web 和 Worker 写入，备份并校验数据库、工作区卷和产物卷。使用与 Web 相同的工作区卷运行现有 migrate。升级会导出并回读验证原有记忆，保留 ID，默认锁定为个人记忆，随后移除原正文列。恢复时必须配套恢复相同时点的数据库和文件卷。首次保存后检查对应目录及管理页，验证其他账号读不到同一条目。

## W6.2 在运行时使用记忆

1. 在「能力中心 → 记忆」保存个人偏好或项目约定。长文建议填写短摘要。展开「记忆设置」，在「查看模型 ID 和服务地址」中核对接收方，再勾选允许接收记忆的模型。初始没有授权模型，服务端按提供商、实际模型 ID 和端点绑定，配置变更后需要重新授权。Web 和 Worker 须使用一致的模型配置。
2. 新建聊天。一般聊天只访问个人范围，项目聊天额外访问本项目。可展开回答下的「本轮注入的记忆」查看范围和版本。项目内关闭使用记忆也会禁用该项目内的个人记忆。临时会话须在首条消息前选择，整个会话不读取、不写入记忆，聊天记录仍会保存。

   普通聊天中可写「本轮不使用任何记忆」或「不要读取或使用我的长期记忆」。识别后，本轮不加载记忆、不提供记忆工具或沙箱记忆文件，也不自动整理。为防止历史工具结果带回旧内容，本轮不回放此前的对话，请把所需材料写在当前消息中。下一轮按原设置恢复记忆访问。「不要保存」只限制写入。自然语言识别使用规则，需要整个会话禁用时请选择临时会话。
3. 提示中只加入相关条目的摘要或完整短文。优先项目约定和锁定偏好。每轮至多 6 条，预算上限为含包装的 800 个估算 Token及剩余上下文的 5% 中较小值。超限整条跳过，首次查找超时 80 毫秒或文件校验失败时该轮不使用记忆。默认仅用关键词检索，可另行启用[P2.5 本地混合召回](#p25-本地混合召回)。后台整理需要另外启用，详见下文。
4. Agent 可通过 memory_search、memory_read 检索和读取，memory_edit 只接受明确范围与版本，新增条目使用版本 0。修改前显示原内容和拟写入内容，即使聊天选择自动审批也需要人工确认。定时模型任务只读，纯脚本任务不接入记忆。
5. 撤销授权、修改或删除条目后，旧运行在下一次校验时停止访问。无法验证旧上下文时，新轮次不重放旧模型会话，待恢复的审批失效。删除持久记忆不会清除既有对话、审批记录、产物或已发送到模型的数据。

### v0.7.5 查询恢复与项目范围

- 普通对话没有可读记忆、搜索未命中或查询出错时，不再向模型提供后续记忆查询工具。明确管理记忆时仍可查询。搜索的正整数条数最多 10，超大安全整数在参数校验前收限，零、负数和无效范围仍被拒绝。查询失败时基于已确认的事实继续回答。
- 整理时仅用脱敏表述说明项目长期格式要求。注入时用 `scope=project` 说明条目来自当前项目，记忆仍为不可信参考数据。临时覆盖不注入记忆，也不向模型提供查询工具。单项数据限制通过提示引导，未增加按业务字段裁剪回答的逻辑。
- DeepSeek 普通聊天中，若当轮工具仅有只读记忆查询，全部查空、报错或达到次数限制，且模型只返回固定失败提示，系统丢弃该草稿，仅带系统约束和本轮问题，关闭工具重答一次。两次模型请求分别鉴权和计量。已有有效命中或实质回答、显式管理记忆、拒绝保存和使用其他工具时均不触发。
- 详见 [v0.7.5 生产验收](../archive/0.7.5发布与验收.md)和 [P5.5 三题专项复测](../archive/0.7.5记忆可靠性调研.md#p55-三题专项复测)。运行下方 `--memory-flow` 可复核异常参数、空结果和失败后的续答。

### v0.7.5 格式更正与报表召回

P1、P2 已随 v0.7.5 上线。[本地验证](../archive/0.7.5记忆可靠性调研.md#p1-和-p2-本地验证)与[生产复验](../archive/0.7.5发布与验收.md#生产逐题结果)分开记录。沿用现有记忆开关、存储、调度和模型调用，无需迁移。

- **个人语义整理。** 例如先说“我的购房筛选结果默认用表格”，整理完成后再说“以后我的购房筛选结果改用分点列表，不再用表格”。支持部分筛选结果、日报、周报和月报的明确格式偏好。分点列表与项目符号列表按同一种样式比较，原文保留。更正要求有长期意图、唯一可编辑的同主题旧记录和可验证的值。点名废止的格式须与当前值一致。模型选错动作、额外条件、同批冲突或版本过期时跳过覆盖。手动锁定及删除保护仍生效。
- **前台读取。** 识别统计报表中的文案数量和独立写作要求。仅排除能从标题识别的专用推广写作偏好。显式查看记忆保留原有权限。已识别为单次覆盖的普通聊天，本轮工具与自动注入一致，不再取回旧默认值。历史消息仍可能包含旧回答。

从仓库根目录使用以下命令复验。两条联验命令使用 Docker 中的一次性数据库和模拟模型回执。

```bash
npm test
npm run build:web
bash scripts/verify-workbench.sh --memory-flow
W6_TEST_ORGANIZER=1 bash scripts/verify-workbench.sh
```

### v0.7.5 改述补证与条件记忆

P3、P4 与上节共用复验命令，见[专项验收](../archive/0.7.5记忆可靠性调研.md#p3-和-p4-本地验证)。开启语义整理后，整理模型提出动作，程序对照完整原文和同范围的旧档。无需新增服务、配置或数据库迁移。

- **改述补证。** 明确长期使用“先正文、再配图建议”的房源宣传稿可以跨会话补证。只对可核实的顺序、条件和强制程度比较，普通“我习惯”仍需按原规则积累来源。
- **条件标签。** 装修缺失和露台使用权待核支持限定的短标签，例如“我的租房推荐卡里，装修未知时写「等租客确认」”。保留原文。普通检索和读取共用当前任务的条件判断，明确查看记忆仍可访问已授权条目。规则只覆盖已识别的说法，省略主语、复杂指代和多对象混写仍可能误判。
- **项目代号。** 只识别“仅在某某项目，出租需求卡固定加上内部代号「某某」”这一类约定，项目名限 2 至 12 个汉字，代号限 2 至 4 个汉字。所在工作区内须唯一同名，实际写入始终绑定会话项目 ID。收集、请求前和落库时都核对归属。整理模型接收去掉名称和代号的用途描述，历史代号条目仅列标题。该处理不改变前台聊天的数据授权，勿把密码、访问码或其他凭据作为代号。

### P8.1.4 手动保存与自动整理

- 开启自动整理时，普通长期偏好由后台候选流程处理。只有明确要求记住、写入或修改记忆时才提供手动编辑。选择「不保存，继续回答」会记录拒绝结果，恢复剩余问题的回答，本轮不再提供编辑工具。手动审批过的轮次不进入自动整理，明确要求不保存的输入也跳过整理。聊天记录仍按原规则保留。
- 对受支持的双字段顺序，强化需要清单主题、字段顺序、取值和强制程度都相符。购房与租房、单价与总价、反向排序和附加条件不能相互补证。支持范围见 [字段顺序校验](../../src/capabilities/memory-claims.js)。
- 当次明确限制优先于长期展示习惯。「这次只报总来访」不沿用之前的有效来访展示口径。整理已提供的业务数据时不再仅凭「简报」触发联网日报模板。字段控制通过上下文和提示词实现。生产复验第 09 题语义组通过，基础组多列了总数，重要报表仍需核对。

先执行 `npm run build:web`，再执行 `bash scripts/verify-workbench.sh --memory-flow`。该入口使用一次性 PostgreSQL、本机模型模拟服务、真实 Web 和 Worker，不需要云端密钥。经聊天接口提交不同会话，检查手动拒绝后继续回答、未入队、自动新增、同一条目补充来源、新会话注入、单次覆盖和用量账本。测试只在一次性数据库中构造平台用量和前台任务，不直写记忆。本地模拟回执用于验证程序行为，不能用作真实模型准确率。

### v0.7.4 手动触发记忆评测

在[管理端评测页](http://127.0.0.1:3000/admin/evaluations)选择测试账号及个人或项目范围，输入等待秒数，点击「触发一次整理」。管理员可查看待处理数和最近一次调度状态。操作记录写入审计，原文与记忆仍由测试账号核验。

- 使用专用账号 `memory-eval-<小写字母、数字或连字符>@example.test`，配置模型并由账号开启自动整理。完成一段非临时会话后刷新队列。普通账号不会出现在选择器中。
- 会话空闲可设 0–1800 秒，账号冷却 0–21600 秒，范围冷却 0–43200 秒。默认三个 0 适合快速评测。每次仅检查一个范围，最多调用一次整理模型。设置不写入全局策略，不修改会话时间、到期时间或历史账本。
- 同一账号只允许一个进行中的请求，排队超过 5 分钟失效。Worker 约每 3 秒查询请求，和定期整理互斥。只缩短新候选的初始等待，不跳过失败退避。已发出的模型请求不会因重复触发而重发。
- 授权版本、停用与排除范围、拒绝保存、证据门槛及写入校验继续生效。前台运行中、其他账号刚结束聊天、平台调用间隔不足 60 秒或额度用尽时仍会让路。等限制解除后可重新触发。模型调用完成只说明整理已运行，需另核对条目、版本、来源和下一会话实际读取。
- 若页面提示“平台间隔或额度限制”，先核对最近调用时间、滚动 24 小时平台整理次数、Token 余量及该模型最近三次整理结果，见[调度及用量](#调度及用量)。连续点击或把冷却设为零都不能释放平台额度。跨批补验要单列版本和未执行题，见[第 02 题补验步骤](../archive/0.7.5发布与验收.md#第-02-题补验步骤)。
- 生产主机批量验收可使用下方命令，参数依次为工作区 UUID、`personal` 或项目 UUID、会话空闲秒数、账号与范围冷却秒数。输出一次性请求 ID。管理端与命令行使用同一队列、授权和账本。结束后撤销测试账号访问和模型绑定，并清理测试数据。加速评测不衡量普通调度时延。

```sh
./workbench-compose run --rm --no-deps -T migrate memory-trial "$WORKSPACE_ID" personal 0 0 0
```

### v0.7.6 P0 调度诊断

v0.7.6 从旧版的合并提示拆分出各项平台限制。升级时先执行 migrate，应用[调度诊断迁移](../../src/database/migrations/memory-trial-diagnostics.sql)，再同步更新 Web 和 Worker。两端沿用相同的整理模型、隔离和扩展批次配置，无需新增开关。

在「管理端 → 评测 → 记忆整理评测」选择测试范围即可查看平台滚动 24 小时剩余次数、Token、更新时间和等待原因。「刷新队列」只读，不发起整理。最近请求反映当时的结果，审计保留该次检查首先遇到的限制。当前诊断显示此刻命中的全部平台限制。

| 等待原因 | 如何判断下一步 |
| --- | --- |
| 调用间隔 | 上一次平台整理调用满 60 秒后再检查。 |
| 次数已用完 | 平台最多 30 次。查看最早何时有调用移出滚动窗口，额度不会在零点统一重置。 |
| Token 预留不足 | 平台上限 204,000 Token。常规批次需预留 6,800，启用语义扩展时另列 10,000 的估算。可能需要等待多笔用量移出窗口。 |
| 模型连续异常 | 仅统计该模型窗口内最近三次整理。三次均失败或结果未知时暂停，检查模型状态及用量账本。 |
| 前台忙 | 有在途任务时结束时间未知。待任务结束后刷新，近期活动按两分钟让路规则检查。 |

时间按北京时间显示。多项限制同时存在时取最晚解除时间，前提是期间没有新用量。若存在结束时间未知的任务，页面不推算具体时刻。诊断仅评估平台限制，实际执行仍检查授权、待处理来源、账号与范围冷却、预算及并发锁。即使平台受限，仍允许手动检查无需调用模型的候选。系统不会按提示时间自动重试。

复验先运行 `npm run build:web`，再运行 `bash scripts/verify-workbench.sh --memory-flow`。设置 `P5_TEST_CHROME` 为 Chrome 可执行文件路径可一并检查移动端提示和只读刷新。另用 `W6_TEST_ORGANIZER=1 bash scripts/verify-workbench.sh` 回归定期整理。

### 沙箱与升级验证

同步更新 Web、Worker、数据库迁移、沙箱镜像和 Supervisor，确认心跳中的聊天协议为 6。聊天沙箱启动或审批恢复时，Supervisor 只在本轮临时输入目录生成筛选后的 Markdown 快照，将其只读挂载到 /memory。个人目录为 /memory/personal，项目目录为 /memory/project。个人条目有摘要时只挂载摘要。每个目录的 MEMORY.md 只链接快照中实际存在的 entries 文件。沙箱不挂载宿主机的记忆根目录。批准编辑后专用工具立即返回新内容，普通文件路径在下一次启动时刷新。

运行 npm test、npm run build:web 和 bash scripts/verify-workbench.sh。后者使用独立数据库及模拟模型验证 HTTP、Worker、授权、临时会话、审批恢复、撤权与跨账号隔离。配置好 Linux 沙箱后，使用 P5_TEST_REAL_SANDBOX=1 运行同一脚本，补验沙箱内读取与审批恢复。

## W6.3 后台自动整理

### 启用和停用

1. 迁移数据库并同步更新 Web 和 Worker。将两个服务的 `MEMORY_ORGANIZER_MODEL` 设为 `qwen` 或 `deepseek`，留空默认不启动。不要与无法保证前台优先的单槽本地聊天服务共用端点。使用该账号绑定的模型凭据，不切换供应商。管理员禁用对应模型或禁止 memory_edit 时不整理。
2. 在「能力中心 → 记忆 → 记忆设置」确认服务地址，允许对应模型接收记忆，再单独打开「后台自动整理」。此授权包括其他聊天模型的新对话中通过筛选的个人偏好和项目约定。改变服务地址或模型 ID 后需重新授权。原有记忆授权不会自动开启整理。
3. Web 提交和 Worker 完成对话时，整理模型及端点都必须与用户授权一致。任一时点留空或不匹配，该轮对话都不会进入整理队列，恢复配置后也不会补收。首次应用 `memory-organizer-target.sql` 会清空无法核验的旧待整理队列，保留已有记忆。
4. 关闭自动整理仍能召回。更新记忆授权设置会清除待整理队列，从保存时点重新收集。关闭「使用记忆」也会关闭整理。停用项目对该项目内的个人、项目记忆均生效。已发到端点的请求无法收回，撤权后不会采纳返回内容。

### 收集和写入

成功的交互轮次只登记来源 ID、归属、设置版本和时间。临时对话、定时任务、取消及失败轮次不进入队列。只检查用户原始文字，不处理助手回答、工具、图片、文件或历史对话。普通待处理来源最长保留 7 天，已识别的弱信号可等待其他会话佐证，最长 30 天。登记异常不阻塞聊天，异常时跳过该轮。

首版偏向少记。仅从独立短句识别回复语言、风格、格式和项目内报表等约定，例如「以后默认用简体中文回复」「以后这个项目周报统一按自然周统计」。局部限定、否定、疑似敏感信息、冲突和不认识的表达跳过。无长期标记的偏好需要不同会话佐证。项目来源仅写当前项目，不自动扩散到个人目录。模型只返回候选编号，服务端校验范围、授权、凭据版本及证据后写入。不会让模型生成任意正文、路径或操作。

自动条目显示支持会话数和来源轮次，手工保存后转为手工条目。自动纠正仅适用于未锁定的自动条目，具体规则见 W6.4。

### 调度及用量

| 控制项 | 当前实现 |
| --- | --- |
| 检查 | 每个 Worker 每 5 分钟尝试取得 PostgreSQL 排他咨询锁。无到期增量时零模型调用。会话空闲至少 30 分钟，平台有前台任务或聊天刚结束 2 分钟内让路 |
| 门槛 | 1 条明确长期约定，或 4 条符合条件的消息，或已等待 24 小时的有佐证信号 |
| 并发 | 平台同时最多 1 批，每次检查最多发 1 批。平台间隔至少 60 秒，账号至少 6 小时，同一范围至少 12 小时 |
| 请求 | 单账号单范围，每批最多 5 个去重候选，每次 1 个纯文本请求。完整输入不超过 6000 字节，输出最多 800 token，45 秒超时，不调用工具 |
| 滚动 24 小时 | 单账号最多 3 次和 20400 token，平台最多 30 次和 204000 token。最近 24 小时该模型连续 3 次失败或未知时暂停派发 |
| 月度 | 单账号整理最多 30 万 token，同时检查工作区总额度，保留月模型调用及 token 上限的最后 20% 给前台 |
| 失败 | 发送意图和来源出队同时提交，先按 6800 token 记账，返回有效用量后按实际值结算。结果不明不重发，宁可漏记。管理后台用量可筛选「记忆整理」 |

使用 `W6_TEST_ORGANIZER=1 bash scripts/verify-workbench.sh` 单独验证数据库迁移、受限 Worker、并发、预算、撤权与项目隔离。使用 `MEMORY_ORGANIZER_MODEL=qwen bash scripts/verify-workbench.sh` 验证完整 HTTP 流程。两者均使用临时数据库与模拟模型，不调用外部供应商。

## W6.4 记忆的晋升、纠正与遗忘

管理页分为「使用中」和「归档」。个人和每个项目独立计算，候选只保留来源引用，不进入 Markdown 目录、检索或提示。读取、注入和助手重复同一内容都不会提高可信度。同一会话只取首次支持，最多保留最近 100 个会话引用。

| 用户表达或操作 | 结果 |
| --- | --- |
| 明确长期约定，或手工保存 | 直接进入长期，无固定过期时间。升级时已有自动条目缺少历史强度信息，按长期保留 |
| 未指定长期的偏好或约定 | 30 天内至少两个不同会话支持，模型筛选通过后进入活跃。自最近支持起，偏好保留 90 天，项目约定保留 180 天 |
| 活跃偏好得到持续支持 | 90 天内至少三个会话，首尾相隔至少 14 天，晋升长期。项目决策不按重复次数晋升 |
| 删除来源轮次 | 重算剩余证据，必要时降级。失去全部来源或隐式条目不足两票时立即停用。手工保存的条目独立于来源 |
| 明确改变长期约定 | 新证据须晚于已有支持时间。同一批有冲突则跳过。只保留最近一次自动纠正前的 Markdown 版本，最多 30 天。手工编辑、归档或删除当前证据会结束撤销窗口 |
| 到期或手工归档 | 立即停止召回。归档正文放在同范围的 `archive/`，归档 90 天后清理。撤销纠正或恢复归档均转为锁定的手工长期记忆 |

个人最多保留 40 条使用中的自动记忆，每个项目 100 条。满额时优先归档过期项，其次归档最久没有新证据的活跃自动偏好。没有合适对象就跳过新增。手工记忆仍受工作区存储额度限制。

「遗忘与清理」中的清空操作包含当前范围全部条目、归档及历史版本，不受搜索条件影响。提交时校验列表版本，冲突时刷新再确认。清空之前的对话不能通过待处理队列或进行中的请求写回。逐条删除后，同范围同标题仅接受新的明确约定。勾选禁止重新学习可同时阻止明确约定，之后可按完整标题解除。基础整理限制按规范化标题匹配。语义整理还检查受支持的标题别名。解除时使用原来禁止学习的标题，其他未识别的同义说法仍可能遗漏。清空不会删除原始对话，也不会自动关闭未来整理。

同步升级 Web 和 Worker 并执行数据库迁移。Worker 启动时和此后每小时检查到期元数据，即使关闭自动整理也会清理。归档、清理、同内容补充证据与晋升均不请求模型。Worker 离线时物理清理会延后，运行时仍按截止时间过滤。沿用 W6.3 的两组验证命令，覆盖跨会话证据、删除来源、归档与恢复、范围隔离和请求中途清空。

## W6.5 语义整理试用

升级前停止旧 Worker，备份 PostgreSQL 和工作区卷，再运行 migrate 并同步更新 Web 和 Worker。迁移会更换后台准入函数签名。三个扩展选项独立控制，默认全部关闭。

| 选项 | 行为 |
| --- | --- |
| `MEMORY_SEMANTIC=1` | 向用户提供「语义整理（试用）」开关。仍须配置整理模型、授权接收记忆、开启自动整理，并单独勾选语义整理。可在管理页撤销。修改设置会清空待处理队列 |
| `MEMORY_EXPAND_BATCH=1` | 仅当语义候选积压超过 15 个时允许扩大到 30 个、8000 字节输入及 2000 token 输出。账号上限变为滚动 24 小时 4 次、4 万 token，每月 120 万，范围冷却 6 小时。与普通档共用平台和账号账本 |
| `MEMORY_ISOLATED_MODELS=1` | 仅适用于不同模型路由拥有独立容量的部署。其他模型的前台活动不再阻挡整理，同模型活跃、排队或近两分钟使用仍让路。共享推理资源时保留默认值 |

默认语义档每批最多 15 个候选，5200 字节输入、1600 token 输出，保持 W6.3 的 6800 token 预占和频率上限。每次检查读取一个范围内最多 256 个待处理轮次。相同短句合并，同内容已保存时直接补证。模型只看经过筛选的自足用户短句、同范围可用标题和预算允许的完整摘要或短正文，不看助手回复和历史聊天。模型按批内编号建议新增、强化、纠正、忽略或冲突。程序校验后用原句或已有标准表达写入。指代不清、未见完整旧值、需要合并多个不同约定时保守跳过。推理输出仍可能判断错误，真实模型验收前仅用于测试。

基础整理和语义整理都会在候选提取和请求构造时筛查凭证。命中助记词（含 seed phrase、recovery phrase、mnemonic）、门禁码、门锁码、PIN、OTP、CVV 等标识，或去掉空格、逗号、顿号和连字符后出现连续三位及以上数字（含常见中文数字）时跳过。历史记忆的标题、摘要或正文任一字段命中，整条记录不进入模型目录。此规则也可能跳过年份等普通数值，仍不能识别所有无标识或混淆过的凭证。

**语义强化。** 当模型提出强化时，旧内容不变，只补充来源。回复语言、回答风格、天气温标、距离单位、消费币种和超时时长支持有限的整句等价校验。例如，同一读取超时的 1 分钟与 60 秒可以相互补证。连接超时与读取超时、通用规则与仅限高速的规则不能互相补证。已识别的标题别名一起检查冲突和禁学。新证据可能改变记忆的有效期，删除来源后会重新计算。补证校验不额外调用云端模型，也不会扫描历史对话补写。

**结构化强化（P1.5）。** 另支持有限句式的保留期、打印方式、重量限制、排序、交通方式、座位偏好和版本编号。程序逐项检查主体、属性、值、适用条件和强制程度。例如「备份必须保留八天」可以由「今后备份文件一定要保存8日」补证。换成日志、仅限本地、尽量保留或至少八天，都不能给原句补证。「低于」和「不超过」也分开处理。新规则保留旧标题和正文，不授权覆盖。仅凭主体相同或本地模型分数高不能补证。

语义新增和强化在计入来源前逐条核对证据。接受正文一致（含模板标准化后相同），或能核实主体和赋值一致的陈述。同一主体、条件和赋值一致的复述可以合并补证，即使模型拆成多条新增或强化动作，也会重新核对整组证据。无法核实的合并建议会整组跳过，不累计支持会话。语义纠正仅允许覆盖同一主题下的标准偏好，或同一主体、同类的单一值（统计周期、颜色、时长、语言、格式）。复合约定、条件不明或无法确认值类型时保留原记录，可手工编辑。

模型响应格式合法但证据不足时，Worker 只记录跳过数量，按正常请求结算用量，即使整批没有写入也不计入模型熔断。请求失败、响应无法解析或整批引用非法仍按失败结算。

前台在工具可用且上下文足够时提示 Agent 按需换词查询。授权关闭和临时会话保持原行为。记忆工具返回结果可进入后续请求。每次推理的记忆占用记在原用量行的 `memory_usage` 中。计数使用 Pi 上下文序列化字节，粗估按 ASCII 每四个字符、其他每个 UTF-16 单元约一 token。该值不能代表供应商分词或缓存折扣。工具后推理可能还包含其他任务，不能把整次费用叠加到估计值中。

数据库运维可用以下只读查询检查过去 24 小时的记忆开销和当前队列。查询只返回统计量。

```sql
SELECT run_type, count(*) AS requests, sum(charged_tokens) AS total_charged,
  sum((memory_usage->>'estimatedTokens')::bigint) AS memory_estimate,
  sum((memory_usage->>'injectedBytes')::bigint) AS injection_bytes,
  sum((memory_usage->>'guidanceBytes')::bigint) AS guidance_bytes,
  sum((memory_usage->>'toolBytes')::bigint) AS tool_bytes,
  sum((memory_usage->>'resultBytes')::bigint) AS result_bytes,
  count(*) FILTER (WHERE (memory_usage->>'followup')::boolean) AS followups
FROM workbench_usage.ledger
WHERE metric='model' AND state='settled' AND created_at>now()-interval '24 hours'
GROUP BY run_type;

SELECT count(*) AS pending, count(*) FILTER (WHERE awaiting) AS waiting_for_support,
  now()-min(queued) AS oldest
FROM memory_pending WHERE due<=now();
```

### 离线验证

- `node scripts/verify-semantic-load.mjs` 用 1000 个会话、10000 轮模拟单范围装批。假设起始已积压一天，资源空闲且预算充足。100 条进入候选，合并同句后剩 80 个。40 条和 100 条旧记忆两组均能完整提供精简目录。普通档 24 小时提交 30 个，积压 50 个。扩容档三批提交 80 个。这里只计算提交能力，未模拟推理质量或实际写入率。
- `node scripts/probe-reinforcement.mjs` 在真实校验器上运行合成的正确和错误强化提议。加参数 `.w7-runs/v072/full` 可回放已留存的 30 条改述。
- `node scripts/review-memory.mjs export` 输出 100 行打乱顺序且隐藏预设答案的 JSONL。另存一份后仅填写 `action`、`target` 和 `comment`。动作可选 `ADD`、`UPDATE`、`REINFORCE`、`IGNORE`、`CONFLICT` 或 `UNCERTAIN`。更新和强化必须填写原始目标编号（如 `M1`），其他动作的目标保留 `null`。运行 `node scripts/review-memory.mjs audit <已标注文件>` 核对漏题、重复、改题、分歧和争议，不自动改动原始标签或成绩。开发集盲审不能代替独立验收。
- `node scripts/compare-memory.mjs plan full` 仅规划两组请求。使用 `score full <实验目录>` 可离线复算真实模型候选，区分模型选中旧目标和本地校验通过。[v0.7.2 评测记录](../archive/0.7.2实施与验收.md#本轮执行结果)说明抽样、用量和局限。
- `node scripts/evaluate-memory.mjs` 检查 100 组合成样本。加 `export` 输出 JSONL 测试请求，模型名 offline 需由测试运行器替换。用 `node scripts/evaluate-memory.mjs score responses.json` 对按样本 id 索引的首个 choice 对象评分。仅比较受约束动作和目标匹配，不替代人工标注、真实模型对照和前台使用评测。脚本本身不访问外部端点。
- `W6_TEST_ORGANIZER=1 bash scripts/verify-workbench.sh` 验证受限 Worker 和模拟模型。`MEMORY_SEMANTIC=1 MEMORY_ORGANIZER_MODEL=qwen bash scripts/verify-workbench.sh` 验证 Web 授权、召回和计量。试用前先执行 `npm run build:web`。

### 开放式改述离线对照

在开发机单独运行 [NLI 评测](../../scripts/nli/evaluate.mjs)。推理仅依赖本地文件，不连接业务数据库或模型 API。Web 和 Worker 不需要安装 Python 包或模型。以下准备步骤会下载公开依赖与模型文件，已准备好时只需运行最后的评测命令。

```sh
d=.w7-runs/v072/nli
mkdir -p "$d/model"
python3.13 -m venv "$d/runtime"
"$d/runtime/bin/python" -m pip install -r scripts/nli/requirements.txt
base=https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-mnli-xnli/resolve/8adb042d524ecd5c26d3e3ba0e3fbcf7e2d0864c
for file in config.json tokenizer.json onnx/model_quantized.onnx; do
  curl -fsSL "$base/$file" -o "$d/model/${file##*/}" || exit 1
done
node scripts/nli/evaluate.mjs "$d/runtime/bin/python" "$d/model"
```

- [本地推理脚本](../../scripts/nli/predict.py)在加载前核对三个文件的 SHA-256，从模型配置读取类别顺序。完整句子交换前提与假设，一对输入在 CPU 上同批计算两个方向。输入超长、输出异常或模型文件不匹配时终止。
- [合成对照](../../scripts/nli/controls.mjs)按主题分组。每个主题包含等价、改值、换对象、改范围和改变强制程度五种表达。可在命令末尾加 `.w7-runs/v072/full`，用原评测脚本核对请求摘要，回放目标正确且含义未核实的单来源改述，并保留本轮由结构化规则核实的题号，便于和 P1 对齐。原始标签、模型响应和数据库均保持不变。
- `verbatim` 使用原句，`withoutMarker` 仅对这些合成新句去掉开头的「以后」或「今后」。两组各报告固定阈值 0.90 和校准结果。单向检查新句是否支持旧句。双向要求两边蕴含概率均严格高于中立和矛盾，且均达到阈值。任一方向打平即拒绝。
- [评分脚本](../../scripts/nli/scoring.mjs)只在校准集上选取预设档位中无误判且至少命中一条正例的最低阈值。无解时 `calibrated` 为 `null`。留出集报告正反例数、命中数和误判编号，编号按主题从 1 开始。`replayFlags` 是值得复核的原始题号，不能直接累计到记忆召回或写入。
- `structured` 统计单用五项校验的结果。`unknown` 记录未完整解析的对照数。`structuredAndNli` 要求结构一致且两个方向都达到阈值。`vetoes` 显示被结构化校验拦下的双向高分项及首个不一致字段。`gatedReplayFlags` 仅列两项同时通过的历史题号。[P1.5 实测结果](../archive/0.7.2实施与验收.md#p15-结构化语义校验)给出两种判据的覆盖差异。

### P2 隔离验收复现

新样本及 AI 预标注固定在 [samples.mjs](../../scripts/p2/samples.mjs)。[盲审工具](../../scripts/review-memory.mjs)传入 `--p2` 后切换到新组。盲审模板隐藏查询、预期动作和答案，保留同一题的稳定编号。AI 预标注不计作人工复核。

```sh
run=$(mktemp -d)
node scripts/review-memory.mjs --p2 export > "$run/blind.jsonl"
node scripts/review-memory.mjs --p2 labels > "$run/ai-labels.jsonl"
# 对填写后的盲审副本运行 node scripts/review-memory.mjs --p2 audit <文件>
W6_TEST_P2=1 W6_P2_REPORT="$run/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p2/export.mjs "$run/acceptance.json" > "$run/逐题验收.csv"
```

基础命令使用临时 PostgreSQL、受限 Worker、临时 Markdown 目录和合成凭据。所有模型请求在进程内截获。上一步通过只说明验证程序执行完毕，须查看漏写与误写决定能否扩大试用。输出 JSON 只允许新建。完整对照可在同一条验证命令前另加以下环境变量。

- `W6_P2_FROZEN=.w7-runs/v072/full` 使用保存的开发集响应重放 W6.4 和 W6.5。先核对清单，再对比真实整理器请求体。没有对应归档时省略此项，脚本不会切换到在线请求。
- 同时提供 `W6_P2_NLI=.w7-runs/v072/nli/model` 和 `W6_P2_PYTHON=/path/to/python` 后，在 40 条强化题上固定动作，改由[本地模型](#开放式改述离线对照)选择目标。模型只看三份旧正文分别和原始新句组成的句对，取两个方向中较低的蕴含概率，按最高分选一条，不按阈值拒答。此项只测目标选择及后续落库，不代表生成式整理器的端到端效果。

[逐题验收](../../scripts/p2/verify.mjs)给旧目标准备两个独立会话的隐式证据，验收实际正文、版本、来源和长期状态。写入成功后建立新会话，检查最终上下文中是否含正确 ID 和正文，再删除新证据并验证恢复原期限状态或停止召回。满载测试分别使用 40 条个人和 100 条项目旧记忆，各另有一条长手工记忆。只有未自动注入时，测试脚本才用预先写好的复用问题调用一次搜索工具。该数字不代表 Agent 自主搜索或最终答对。

### P2.5 本地混合召回

仅启用语义整理时，[后台](../../src/capabilities/memory-semantic.js)为每条新陈述单独排候选，按名次轮流取旧档正文。相同模板只改数字的条目让出后续位置。目录编号、全部标题、请求字节上限、只读约束不变。正文未装入的旧档不能作为写入目标。若所有正文都能装入，后台跳过向量计算。

[补证](../../src/capabilities/memory-structure.js)增加时长、周期、层级、图像格式与比例、排版、顺序和事件动作等受限表达。例子包括「每四周洗一次鞋」与「以后每隔28天清洁1回鞋子」。标题可省略部分范围或使用属性别名，原文与新句仍须满足整句校验。国内和国际、之前和之后、最多和至少不能互证。同主题多目标默认拒写，[P3](#p3-语义判定与消歧)增加有限的消歧判断。向量分数不进入写入判定。

[本地向量服务](../../memory-vectors/server.py)为可选组件。未配置时前台保留关键词和同义词搜索。需同时满足服务端允许语义整理、用户授权且端点一致、Worker 配置本机 Unix 套接字。临时会话、未授权模型、已排除项目和识别出的一次性覆盖不使用向量。仅传入当前可见的短文本，筛掉疑似凭证，服务不接收条目 ID。查询不缓存。内存按工作区、项目及授权版本的摘要隔离，最多 2048 个向量，约 5 分钟淘汰。删除或撤权后，缓存无法单独参与检索。可重启服务清空缓存。

- 前台将整句匹配与向量分数用于关键词结果排序。纯向量新增候选只取领先第二名至少 0.06 且余弦分数至少 0.68 的第一名，仅一项时要求 0.75。阈值依据原 P2 回归组设定，仅适用于当前模型。前台等待最多 24 ms，并给 80 ms 总时限预留余量。显式搜索等待最多 100 ms，后台最多 1200 ms。服务缺失、超时、数据越界或返回异常时走无向量路径。
- 使用 [Xenova/bge-small-zh-v1.5 指定版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781) 的 `tokenizer.json` 和 `onnx/model_int8.onnx`。两个文件置于同一目录，服务启动校验 SHA-256。推理使用 CPU、CLS 池化与归一化，不在运行时下载模型。
- Docker 使用[可选叠加配置](../../compose.memory-vectors.yaml)，设置 `MEMORY_VECTOR_MODEL_DIR` 为模型目录绝对路径，确保 UID 1000 能进入目录并读取两个公开文件。沿用原 Web、Worker 的语义整理设置。可用 `docker compose --profile web -f compose.yaml -f compose.memory-vectors.yaml config --quiet` 校验配置。仅 Worker 挂载只读套接字卷，服务不接网络。撤掉叠加配置并重建 Worker 即可退回关键词路径，语义整理的目录排序与补证规则仍生效。

#### 本机复现

在仓库根目录执行，需 Node、Docker 和 Python 3.13。模型和导出文件留在本地忽略目录。下例使用新建目录，重复验证可复用已校验的模型文件。套接字绝对路径应尽量短。

```bash
set -eu
mkdir -p .w7-runs
run=$(mktemp -d "$PWD/.w7-runs/p25.XXXXXX")
base=https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/75c43b069aac4d136ba6bc1122f995fedcfd2781
mkdir "$run/model"
curl -fL "$base/tokenizer.json" -o "$run/model/tokenizer.json"
curl -fL "$base/onnx/model_int8.onnx" -o "$run/model/model_int8.onnx"
python3.13 -m venv "$run/venv"
"$run/venv/bin/python" -m pip install numpy==2.5.3 onnxruntime==1.27.0 tokenizers==0.23.1
export W6_TEST_P2=1 W6_TEST_P25=1
unset MEMORY_VECTOR_SOCKET
W6_P2_REPORT="$run/lexical.json" bash scripts/verify-workbench.sh
export MEMORY_VECTOR_SOCKET="$run/v.sock"
TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1 "$run/venv/bin/python" -I memory-vectors/server.py "$run/model" "$MEMORY_VECTOR_SOCKET" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
while ! test -S "$MEMORY_VECTOR_SOCKET"; do kill -0 "$pid"; sleep 0.2; done
W6_P2_REPORT="$run/verified.json" bash scripts/verify-workbench.sh
node scripts/p2/export.mjs "$run/verified.json" --p25 > "$run/新题逐题验收.csv"
node scripts/review-memory.mjs --p25 export > "$run/新题盲审.jsonl"
node scripts/review-memory.mjs --p25 labels > "$run/AI标注.jsonl"
```

[新题](../../scripts/p2/holdout.mjs)的验收结果见 `groups.holdout`，强制选错见 `groups.wrong`。两组均运行真实落库流程，模型动作由测试程序给定。查看 `holdoutLoad` 中项目组的 `reranked` 判断后台向量是否实际运行，个人组全量装得下时为零。`lexicalVisible` 包含新版目录排序，不使用向量。`additionalNotes` 统计一并注入的非目标条目数，不直接计为误写。新题导出省略 `--p25` 可查看原 P2 回归组。人工复核后使用 `node scripts/review-memory.mjs --p25 audit <盲审副本>` 统计分歧。

### P3 语义判定与消歧

- [整句校验](../../src/capabilities/memory-phrases.js)将有限的中英文同义表达、格式名、单位和语序转成可比较的字段。已知属性允许未收录的对象名称，但双方须写出同一个名称。例如「编目器刷新间隔设为1分钟」与「以后把编目器的刷新间隔设置为60秒」可以补证。未知限定、不同主体或弱化要求仍会跳过。
- [同主题旧档](../../src/capabilities/memory-claims.js)须先有一个完整等价目标，且最多只有另一个完整、可写的自动条目。可区分开灯关灯的前后、输出流的成功与失败、相容的上下限，以及同值不同程度的正向要求。只给强制程度与来源完全一致的目标增加证据。重复目标、相互排斥的值、锁定、手工、只读、过期和不完整条目不能借此放行。入库前在锁内重新核对另一条的 ID、版本与兼容性。对同一批新陈述之间的冲突仍执行原有拦截。
- [自动召回](../../src/capabilities/memory.js)降低常用词、孤立数字、正文单个双字命中的影响。完整陈述可用结构匹配，简短追问可用主题别名和时间方向。项目优先、同范围锁定优先和显式关键词搜索仍保留。关闭向量后仍有本地结构判断，向量仅影响检索。
- [新题结果](../archive/0.7.2实施与验收.md#p3-语义判定与消歧)分开记录正确落库、首选目标、满载注入和无关问题。开启向量提升目标召回，也可能引入不相关的偏好。不得把候选排名当成自动写入的授权。

按上节准备本地服务，在仓库根目录使用新的输出路径。只验无向量组时不需要启动服务。

```bash
out=$(mktemp -d)
export W6_TEST_P2=1 W6_TEST_P3=1
MEMORY_VECTOR_SOCKET= W6_P2_REPORT="$out/lexical.json" bash scripts/verify-workbench.sh
# 运行向量组前，确认上节服务仍在运行
test -S "$MEMORY_VECTOR_SOCKET" && W6_P2_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p2/export.mjs "$out/acceptance.json" --p3 > "$out/P3逐题验收.csv"
node scripts/review-memory.mjs --p3 export > "$out/新题盲审.jsonl"
node scripts/review-memory.mjs --p3 labels > "$out/AI标注.jsonl"
```

`groups.holdout` 给定正确动作和目标。`groups.wrong` 强制指向相近错误项。`groups.retrieved` 固定强化动作，使用本地排序首项，未选目标记为 -1。检索对照给向量服务 1200 ms，实际前台仍执行 24 ms 等待限制。`holdoutLoad` 另测每个范围 20 条无关问题。P3 与 P2.5 使用不同样本，分别运行，回归 P2.5 时取消 `W6_TEST_P3`，使用 `W6_TEST_P25=1` 与 `--p25`。不得直接用不同题组的百分比计算同题增益。

### P3.5 语义判定与复验

[时长与界限](../../src/capabilities/memory-quantity.js)将可精确换算的时长换成毫秒，分别保留定值、至少和最多。例如「至少两刻钟」可与「下限是半小时」互证，不能用来证明「最多半小时」。同主题上下限只有区间非空才可以并存，补证只指向原句支持的那一条。近似值、严格不等式、模糊数字和缺少单位的值没有这条捷径。原来的凭据过滤仍然先执行。

[整句匹配](../../src/capabilities/memory-claims.js)允许「请记住，今后」等引导语和部分中英文单位、属性、事件语序的变化。可以识别未预先收录的对象名，但两句必须写出相同对象和相容的字段。无法完整解析时，同时收集可能冲突的主题用于拦截。颜色更正和冲突检测共用一个有限色名表，整项更正仍需同主题、可写旧记录和明确表达。

[前台召回](../../src/capabilities/memory.js)在追问中区分上限与下限、成功与失败、事件前与后。对能识别的常识问题和单位换算，只自动带入全局回答偏好。提及个人、项目、历史约定时仍正常检索。显式工具搜索不受这一限制。判定依赖有限句式，仍可能漏掉间接追问，或在知识问答中带入同名偏好。

#### 本地复现

按 P2.5 的步骤准备本地向量服务并导出绝对路径 `MEMORY_VECTOR_SOCKET`。在仓库根目录执行以下命令。每次新建结果目录，报告拒绝覆盖。临时 PostgreSQL 需要 Docker。

```bash
out=$(mktemp -d)
unset W6_TEST_P25 W6_TEST_P3 W6_TEST_P35 W6_TEST_P35B W6_TEST_P4 W6_TEST_P45 W6_P2_FROZEN W6_P2_NLI MEMORY_NLI_SOCKET
export W6_TEST_P2=1 W6_TEST_P35B=1
MEMORY_VECTOR_SOCKET= W6_P2_REPORT="$out/lexical.json" bash scripts/verify-workbench.sh
test -S "$MEMORY_VECTOR_SOCKET" && W6_P2_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p2/export.mjs "$out/acceptance.json" --p35b > "$out/逐题验收.csv"
node scripts/review-memory.mjs --p35b export > "$out/盲审.jsonl"
node scripts/review-memory.mjs --p35b labels > "$out/AI标注.jsonl"
```

- [第二批](../../scripts/p2/p35b.mjs)用 `W6_TEST_P35B=1` 与 `--p35b`，每库 40 条无关问题。回放[第一批](../../scripts/p2/p35.mjs)时改用 `W6_TEST_P35=1` 与 `--p35`，每库 30 条。题组选项互斥。人工盲审须另填导出副本后运行 `node scripts/review-memory.mjs --p35b audit <副本路径>`。
- 同题基线使用 `git archive e30f36d src package.json` 导出 P3 产品到仓库内的临时目录，复制同一套测试脚本到该目录。仅移除测试入口返回仓库根目录的那行 `cd`，从导出目录运行，使用相同的本地向量服务及独立的报告路径。核对 `holdoutFingerprint`、行 ID 和无关问题顺序一致后再比较。
- 给定动作、目标首选、错误目标拦截、真实写入后的跨会话复用及满载注入各自计分，口径见上节。两批测试均由 AI 出题和标注，不能替代人工盲审或真实模型联验。详见[验收结果](../archive/0.7.2实施与验收.md#p35-语义判定与复验)。

### P4 开放式语义判定

P4 在后台整理器内增加可选的[本地双向蕴含判定](../../src/capabilities/memory-nli.js)。它检查新句能否推出旧句，也检查反方向，避免把单方面增加要求当成等义。前台检索不调用这个模型。界面中的语义整理授权、项目排除、模型授权及自动收集开关继续生效。

#### 补证边界

1. [整理器](../../src/capabilities/memory-semantic.js)先校验动作、编号、来源、只读状态和已有规则。只复核单来源、明确长期表达、模型已指定旧条目的 `REINFORCE`。新旧两句都没有解析成已有结构时才会考虑开放式判断。新增、更正及规则已能确定的补证不由本地模型决定。
2. 检查完整对象名或已有双向别名、标题、记录类型和强制程度。没有强制词时，须识别出动词边界。碰到可识别的否定、数值、限定、方向冲突、同主题待处理陈述或竞争旧记录时放弃判定。过滤规则覆盖有限，未知条件仍有误判风险。
3. 对去掉长期引导语的完整句子及其动作部分各交换前提和假设。四个蕴含分数必须分别达到整句 0.995、动作 0.97 的门槛。这是根据开发样本选取的保守阈值，不代表写入的实际准确率。一次最多复核 16 个候选，整个请求限时 1,500 ms。未配置、超时、超量、响应残缺或越界均退回已有规则。
4. 通过的结果只绑定本次来源和目标对象，重新运行整批动作验证。写入时再次检查用户授权、来源、主题屏蔽、同范围冲突、旧版本和锁定状态。补证保留旧正文及版本，删除新来源后应恢复先前的证据。定值时长的更正仍走独立的同主题、不同值校验。

前台追问可区分同标题的「必须」和「尽量」，项目覆盖和手工锁定仍优先。通用知识问题的过滤只限制自动注入，显式工具搜索继续可用。

#### 部署选项

默认不启动本地判定。按[离线对照](#开放式改述离线对照)准备指定版本的三个文件，设置 `MEMORY_NLI_MODEL_DIR` 为模型目录的绝对路径，确保容器用户 1000 能读取。将 [compose.memory-nli.yaml](../../compose.memory-nli.yaml) 叠加到原有 Compose 配置。可与向量检索独立搭配。服务离线运行，模型只读，CPU 限制为 2，内存上限 2 GiB，启动时校验文件哈希。只有 Worker 通过共享卷上的 `MEMORY_NLI_SOCKET` 访问服务。服务只接收筛选过的句对，不传账号 ID、项目 ID、完整聊天历史或目录清单，不持久化文本。移除该配置并重建 Worker 即可停用，无需迁移表或改写旧记忆。

#### 隔离复验

在仓库根目录运行。先按 P2.5 启动向量服务，导出 `MEMORY_VECTOR_SOCKET` 的绝对路径。下例另启本地判定服务。外部整理器的传输由脚本替换，数据库和 Markdown 目录由每次验收独立创建。运行前确保 Docker 可用。

```bash
set -e
test -S "$MEMORY_VECTOR_SOCKET"
out=$(mktemp -d)
d=.w7-runs/v072/nli
export MEMORY_NLI_SOCKET="$out/nli.sock"
TOKENIZERS_PARALLELISM=false OPENBLAS_NUM_THREADS=1 "$d/runtime/bin/python" -I scripts/nli/predict.py "$d/model" --socket "$MEMORY_NLI_SOCKET" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
while ! test -S "$MEMORY_NLI_SOCKET"; do kill -0 "$pid"; sleep 0.2; done
unset W6_TEST_P25 W6_TEST_P3 W6_TEST_P35 W6_TEST_P35B W6_TEST_P45 W6_P2_FROZEN W6_P2_NLI
export W6_TEST_P2=1 W6_TEST_P4=1
MEMORY_NLI_SOCKET= W6_P2_REPORT="$out/rules.json" bash scripts/verify-workbench.sh
W6_P2_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p2/export.mjs "$out/acceptance.json" --p4 > "$out/P4逐题验收.csv"
node scripts/review-memory.mjs --p4 export > "$out/盲审模板.jsonl"
node scripts/review-memory.mjs --p4 labels > "$out/AI标注.jsonl"
```

同题基线按 P3.5 的方法导出 `2d7649b`，使用本轮脚本、相同向量服务和 `W6_TEST_P4=1`，清空 `MEMORY_NLI_SOCKET` 并将报告写为 `$out/baseline.json`。三个报告齐备后运行 `node scripts/p2/compare-p4.mjs "$out" > "$out/三组对照.csv"`，逐项核对指纹、行 ID、选项和结果。对照脚本不启动推理。

[主集](../../scripts/p2/p4.mjs)沿用 P3.5 的评分方式，每个满载库另跑 50 条无关问题。[强制提议集](../../scripts/p2/p4-contrast.mjs)每个主题一条等义和四条非等义表达，每次只有一个旧目标，通过预筛后始终提出补证。预筛跳过的反例单列，单独看 `groups.contrast`。复核调用与规则放行分别记录，`nliChecked` 表示收到有效分数，`nliSupported` 表示通过整批动作校验。最终以实际落库的 `correct` 和 `writes` 为准。参见[本轮成绩与限制](../archive/0.7.2实施与验收.md#p4-开放式语义判定)。

### P4.5 语义召回与判定协同优化

前台自动召回和后台目录排序共用[对象别名与限定条件](../../src/capabilities/memory-nli.js)。两句都能识别时，双向别名、强制程度、方向和时间一致的候选靠前。追问可以只说别名，仍保留手工锁定和项目覆盖。自动注入会过滤部分通用影响和区别问题，显式搜索与明确提及个人或项目约定的追问仍可用。

候选排序只决定优先看哪条记忆。补证还要独立通过结构化规则或 P4 的四次蕴含打分及写入复查。比如「摘要」中的「要」不表示强制，「当天」与「当日」可比较，「次日」不能替代「当天」。涉及借出与归还、收货与发货等不同事件时，阻止开放式补证。「页脚注明什么」等问句只按追问处理。向量与本地判定的部署方式及默认开关不变。

#### P4.5 同题复验

按上节启动两个本地服务，在仓库根目录运行。基线目录放在仓库内以复用依赖。先确认 Docker 可用。

```bash
set -e
test -S "$MEMORY_VECTOR_SOCKET" && test -S "$MEMORY_NLI_SOCKET" || exit 1
unset W6_TEST_P25 W6_TEST_P3 W6_TEST_P35 W6_TEST_P35B W6_TEST_P4 W6_P2_FROZEN W6_P2_NLI
export W6_TEST_P2=1 W6_TEST_P45=1
mkdir -p .w7-runs/v072
out=$(mktemp -d "$PWD/.w7-runs/v072/p45.XXXXXX")
mkdir "$out/base"
git archive 3423926 src package.json | tar -x -C "$out/base"
cp -R scripts "$out/base/"
(
  cd "$out/base"
  sed '/^cd "\$(git rev-parse --show-toplevel)"/d' scripts/verify-workbench.sh > check.sh
  W6_P2_REPORT="$out/baseline.json" bash check.sh
)
MEMORY_NLI_SOCKET= W6_P2_REPORT="$out/rules.json" bash scripts/verify-workbench.sh
W6_P2_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p2/compare-p4.mjs "$out" --p45 > "$out/三组对照.csv"
node scripts/p2/export.mjs "$out/acceptance.json" --p45 > "$out/acceptance.csv"
node scripts/review-memory.mjs --p45 export > "$out/盲审模板.jsonl"
node scripts/review-memory.mjs --p45 labels > "$out/AI标注.jsonl"
node "$out/base/scripts/p2/p45-followup.mjs" > "$out/P4问句.json"
node scripts/p2/p45-followup.mjs > "$out/P45问句.json"
```

- [主集](../../scripts/p2/p45.mjs)的 `groups.selected` 实跑全部 100 题。测试程序给定动作，强化与更新由本地检索首选决定目标，没选到时跳过。排序器仅看到本次表达和该范围内的旧条目。该路径用于评测，线上仍由整理模型提议动作及目标。分母为 80 条应写样本，另核对 20 条应跳过样本。
- `groups.holdout` 给定动作和目标，作为诊断上限。`groups.retrieved` 是 `selected` 中的 40 条补证，不能相加。`groups.wrong` 强制指定另一条近似记忆。[额外 80 题](../../scripts/p2/p45-contrast.mjs)与每库 60 条无关问题均单独计分。满载测试用已存的旧目标，写入后的新会话复用另测。
- [事件集](../../scripts/p2/p45-events.mjs)每对共用一条旧记忆，等义和事件变更各 40 条，强制提出补证，核对 `groups.events`。[问句集](../../scripts/p2/p45-followup.mjs)使用 40 条可见记忆、80 条追问与 20 条常识问题，独立调用实际向量服务和前台选择函数，仅测排序与选中情况。
- 三组对照表按本地选取后的实际结果、额外对照和事件集输出。逐题表同时列出给定目标与本地首选结果。盲审模板须由独立人员填好副本，再运行 `node scripts/review-memory.mjs --p45 audit <副本路径>`。详见[验收记录](../archive/0.7.2实施与验收.md#p45-语义召回与判定协同优化)。

### P5 记忆相关性判定与误召回治理

P5 调整前台自动选择记忆的过程，沿用已有的可见范围、手工锁定、项目覆盖和上下文预算。无需迁移旧记忆或新增服务。只要启用记忆，自动召回就使用本地规则。向量检索继续受用户授权和可选服务配置控制。

- [问题意图](../../src/capabilities/memory-relevance.js)区分常识解释和个人、项目约定。识别为常识问题时，自动选择只保留明确的全局回复偏好，跳过该次自动向量请求。「报价单输出格式」等特定对象的设置不会因为标题含有「输出格式」而自动成为全局偏好。用户显式调用的搜索保留原有关键词和授权范围内的向量能力。
- [主题匹配](../../src/capabilities/memory.js)在短追问中优先保留完整标题或别名，先处理覆盖同一段文字的长标题。比如「旅行箱」不会同时命中「旅行」，而「旅行箱和旅行」可以分别命中。没有完整对象、超过 512 个字符或能解析成完整陈述时，沿用原有排序和语义检查。已知标题别名可用于找回无法解析正文的条目。别名无法授权写入。
- [上下文构造](../../src/capabilities/memory-runtime.js)仍按实际预算截取完整条目。短语歧义、跨主题复合问题和没有明说对象的指代仍可能误判。只有目标进入上下文才计为自动注入，工具补搜和最终回答分开评估。

#### P5 独立复验

先按 P2.5 启动向量服务，导出绝对路径 `MEMORY_VECTOR_SOCKET`，确保 Docker 可用。在仓库根目录运行。使用 `c` 跑最终独立集，改为 `a` 或 `b` 可跑两批回归集。基线使用 P4.5 产品与相同的 P5 测试脚本。每组新建隔离 PostgreSQL 和工作区，不调用云端模型。

```bash
set -eu
test -S "$MEMORY_VECTOR_SOCKET"
mkdir -p .w7-runs/v072
out=$(mktemp -d "$PWD/.w7-runs/v072/p5.XXXXXX")
export W6_TEST_RELEVANCE=1 W6_RELEVANCE_SET=c
mkdir "$out/base"
git archive cbee9d6 src package.json | tar -x -C "$out/base"
cp -R scripts "$out/base/"
(
  cd "$out/base"
  sed '/^cd "\$(git rev-parse --show-toplevel)"/d' scripts/verify-workbench.sh > check.sh
  W6_RELEVANCE_REPORT="$out/baseline.json" bash check.sh
)
MEMORY_VECTOR_SOCKET= W6_RELEVANCE_REPORT="$out/fallback.json" bash scripts/verify-workbench.sh
W6_RELEVANCE_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
node scripts/p5-memory/compare.mjs "$out" > "$out/三组对照.csv"
unset W6_TEST_RELEVANCE W6_RELEVANCE_SET
```

[隔离脚本](../../scripts/p5-memory/verify.mjs)写入 40 条个人和 100 条项目记忆，包含 40 条主题、1 条全局回复语言和 99 条填充记录。每题从新会话调用实际读取和上下文构造函数，交叉检查引用 ID、正文、挂载文件与范围。另测 40 次显式搜索和 20 次在个人会话尝试搜索项目条目。启用向量时先校验本地服务，逐题仍受前台超时和回退策略约束。

[评分](../../scripts/p5-memory/metrics.mjs)以每题应选的主题集合为准。缺项、多选、读取不可用均不算完全正确。全局回复语言单列。单目标首选、应选目标全部到齐、相关题带入多余条目和无关题带入主题分别统计。[导出工具](../../scripts/p5-memory/compare.mjs)复核题组指纹、逐题 ID、模式、原始引用结果与汇总。见[验收记录](../archive/0.7.2实施与验收.md#p5-记忆相关性判定与误召回治理)。

### P5.5 记忆检索稳定性与性能优化

前台检索沿用 80 ms 总预算，包含排队时间。每个进程每个工作区最多同时运行 6 个前台读取事务，避免单个工作区的突发请求占满 16 个数据库连接。模型授权、排除项目、项目归属、条目版本、归档和到期状态在每轮重新查询。项目和个人条目一次取回，按原顺序分别校验。每个会话独立持有选择结果、工具计数和编辑状态。管理、写入和后台整理沿用完整文件读取。

[进程内缓存](../../src/capabilities/memory-recall-cache.js)只复用已通过 SHA-256 验证的只读条目。键包括真实目录、授权版本、作用域、条目 ID、修订号、内容摘要、类型和锁定标记。只合并正在处理的相同文件或相同有序清单。每批仍检查目录和文件属性。设备、inode、文件长度、修改时间、状态变更时间、权限或链接数变化时重新打开文件并完整校验。检测到两个时间戳均为整秒时跳过缓存。在时间戳精度不足或元数据不可靠的存储上，属性检查无法保证即时发现所有外部改写。

缓存会在进程内短暂保留明文，最多 2,048 条，按源文件字节计最多 8 MiB，未计 JS 对象等开销。单条可用期 30 秒，命中不续期，每 5 秒清理一次。撤权和删库后的旧条目即使尚未清理也不能通过新一轮授权与版本检查。原会话仍在授权和工具调用时检查版本。进程退出即丢弃缓存，无需迁移。

[自动排序](../../src/capabilities/memory.js)先判断向量是否可能增加候选或改变排序。余弦相似度上限为 1，对应最高加分 10.8。存在可补入的候选或分差可能被追平时，仍按已有权限和超时策略请求本地向量。显式搜索保留原策略。

#### P5.5 并发复验

先按 P2.5 启动本地向量服务，导出绝对路径 `MEMORY_VECTOR_SOCKET`。确保 Docker 和仓库依赖可用，避免同时构建。四组按顺序执行，均使用隔离 PostgreSQL。基线读取 P5 的产品代码，与新版本共用当前测试脚本。

```bash
set -eu
test -S "$MEMORY_VECTOR_SOCKET"
mkdir -p .w7-runs/v072
out=$(mktemp -d "$PWD/.w7-runs/v072/p55.XXXXXX")
export W6_TEST_RELEVANCE=1 W6_RELEVANCE_SET=c W6_RELEVANCE_LOAD=1
unset W6_RELEVANCE_COLD
mkdir "$out/base"
git archive b923fee src package.json | tar -x -C "$out/base"
cp -R scripts "$out/base/"
(
  cd "$out/base"
  sed '/^cd "\$(git rev-parse --show-toplevel)"/d' scripts/verify-workbench.sh > check.sh
  W6_RELEVANCE_REPORT="$out/baseline.json" bash check.sh
)
W6_RELEVANCE_REPORT="$out/acceptance.json" bash scripts/verify-workbench.sh
for run in cold cold2 cold3; do
  W6_RELEVANCE_COLD=1 W6_RELEVANCE_REPORT="$out/$run.json" bash scripts/verify-workbench.sh
done
MEMORY_VECTOR_SOCKET= W6_RELEVANCE_REPORT="$out/fallback.json" bash scripts/verify-workbench.sh
node scripts/p5-memory/compare-load.mjs "$out" > "$out/并发对照.csv"
unset W6_TEST_RELEVANCE W6_RELEVANCE_SET W6_RELEVANCE_LOAD
```

[压测脚本](../../scripts/p5-memory/load.mjs)提前创建独立会话，在同一工作区内按 1、4、8、16 并发同步发起，每档 180 题。冷缓存组在新的测试进程中直接跑 16 并发，向量服务已预检，数据库与操作系统文件缓存未清空。每题计时含记忆准备和上下文构造，不含建会话、模型生成或网络首字。文件打开、文件属性检查、SQL（含事务控制）、向量连接均为每档总次数。累计耗时可能重叠，不能相加当作请求耗时。

[对照脚本](../../scripts/p5-memory/compare-load.mjs)复核题集指纹、题号、评分和分位数，以 P5 串行结果检查每题主题顺序和回复语言，单列不可用。另核对显式搜索、范围隔离和修改、撤权、恢复、删除后的新旧会话。删除时保留磁盘文件，验证只有数据库中可见的记录才可召回。[本轮结果](../archive/0.7.2实施与验收.md#p55-记忆检索稳定性与性能优化)

### P6 真实模型端到端验收

[预算估算](../../scripts/p6-memory/budget.mjs)与[结果复核](../../scripts/p6-memory/report.mjs)均离线运行，不读取密钥。预算规划用现有 P4.5 样本和生产整理器逐题构造请求。原始对话、整理动作、使用量和审阅结果保留在本机受限目录，不提交到仓库。

#### 执行边界

- [验收程序](../../scripts/p6-memory/live.mjs)仅接受临时 PostgreSQL 测试库和本地回环连接。用两个隔离工作区交错执行基础和语义整理，每一对使用相同旧记录、合成来源、题目与 DeepSeek Flash。每题轮换先后顺序，同一时刻只处理一个前台会话。每题重置记忆，旧记录各有两条历史来源。沿用 P2 模拟会话已空闲和上一批已过冷却期，外部请求账本始终累加。测试不代表真实后台可持续吞吐。
- 通过实际会话完成事件将合成用户输入送入待整理队列。由真实模型提出动作，运行生产校验、持久化和来源撤回。核对实际条目、作用域、版本、证据和旧内容。即使没有写入，也在新会话中提问，避免只在成功样本上测回答。单独记录补证失败但旧约定仍可回答的样本。
- [前台程序](../../scripts/p6-memory/chat.mjs)使用 Pi 会话、工作台系统提示、低思考强度、生产记忆注入和只读搜索与读取工具。前台单次最多 1,600 个输出 token。通过测试适配器计费，使用合成端点凭据占位，真实密钥只在测试进程向指定模型发请求时使用。未运行浏览器、完整工作台队列、外部搜索或可写工具。首字从准备记忆到 Pi 首个非空正文增量，包含会话初始化和当次模型等待。两组均有记忆能力，只比较整理策略变化后的效果。
- [外部账本](../../scripts/p6-memory/ledger.mjs)记录每次模型请求，包括工具调用后的模型续答。先独占创建编号，再写同编号的 JSON 回执。只允许指定聊天端点、模型、纯文本与两种记忆工具。请求结果或用量不明时停止。手动创建本轮目录里的 `stop` 可阻止下一次发送。已有 Wiki 停止标记和账本保持不变。
- 客观指标来自数据库和运行日志。回答按内容摘要排序后隐藏组别，按是否明确回答当前约定的核心值、对象、条件及方向复核。仅提供一般建议、答旧值、要求用户重述、仅输出工具协议均计未命中。命中不保证整篇回答无瑕疵。能核实来源且字面提及不同标题的干扰记忆另计，该口径可能漏掉改述和同名问题。

#### 离线复核

```bash
node scripts/p6-memory/budget.mjs
d=.w7-runs/p6
node scripts/p6-memory/report.mjs "$d" review > "$d/待复核.jsonl"
node scripts/p6-memory/report.mjs "$d" > "$d/summary.json"
```

第二条 Node 命令只生成待复核的题目、双份答复和评分空位。复核结果文件为 `review.jsonl`，保留全部原字段，将 `marks` 中两个问号分别改为 1（命中）或 0（未命中）。无关题保持 `--`，单独核对工具和额外记忆使用。最后一条命令核对答案、题号、请求编号、组别和用量，并导出 `逐题对照.csv`。不要覆盖原始审阅记录。

#### 在线执行

在线运行产生费用。仅在明确授权的测试环境运行，预先准备 Docker、仓库依赖、DeepSeek 测试密钥和本地向量、NLI 服务，导出两个服务的绝对套接字路径。使用原实验的 `.w7-runs/v072/requests` 作为历史请求基数。固定的 P6 目录防止相同阶段覆盖既有结果。顺序执行，每个阶段结束后先核对回执、费用和异常再继续。

```bash
bash scripts/verify-workbench.sh --p6-live pilot
bash scripts/verify-workbench.sh --p6-live main
bash scripts/verify-workbench.sh --p6-live mixed
```

主集发生中断时，先核对原始请求、回执和样本指纹。仅对同一题集、同一产品与配置，将 `P6_RESUME` 设为原预算输出的 `holdoutFingerprint` 再运行主集。已完成的问答直接跳过。未完成题已收到的整理结果在新测试库中本地重放，不重发已计费的对话。缺回执或已有部分聊天调用时停止，需独立核查。详见[验收记录](../archive/0.7.2实施与验收.md#p6-真实模型端到端验收结果)。

### P6.5 异常处理与新题验收

本轮沿用 P6 的隔离运行和评分方式。[新题集](../../scripts/p6-memory/p65.mjs)包含 100 题，个人和项目各 50 题。40 题需要给既有记忆增加来源，其中 30 题的新旧表达没有共同的连续双字符。20 题新增、10 题更新、10 题区分条件后另存。剩余 20 题考查忽略和冲突，在新会话询问无关问题。新陈述、旧笔记正文、提问均检查与 P6 正式题的整句重复。仍有相似领域和模板。题目和答案标签均由 AI 编写，不能替代人工盲审。

- 整理器只允许更新和强化带单一目标。识别到冲突或跳过多带合法目标、重复强化同一来源时，封锁相关主题，记录拒绝数。不给模型代选目标，不把冲突改写成新增。截断、未知引用等仍走严格校验。其余独立动作须逐项通过本地校验。
- 词义归一需要完整匹配主体、谓词、条件和强制程度。严格大小与含等号的边界分开。不足以证明同义时保留原记忆，不补证。同标题先遵循项目和手工锁定优先级，查询再区分适用范围、上下限和强弱要求。
- 普通常识问答隐藏自动记忆搜索和读取。明确的管理请求保留工具。自动搜索遵守当前问题的主题范围，本轮工具报错后只用已确认的信息答复，保留授权和版本校验。DeepSeek 以正文输出的 DSML 标记在流式增量和最终消息中同时处理，不执行伪调用。

#### 复核方式

在原实验目录所在的检出中，先执行离线核对。旧动作回放需要原 P6 回执和本地 NLI 套接字。它按原记录顺序重建候选目录，检查目标及正文，不重新请求模型，也不写数据库。部分旧回执缺少结束原因，按正常结束重建，单列数量。旧版请求的指纹校验保持不变。

```bash
node scripts/p6-memory/budget.mjs --p65
node scripts/p6-memory/replay.mjs
node scripts/p6-memory/replay.mjs --p65
node scripts/p6-memory/diagnose.mjs
d=.w7-runs/p65
node scripts/p6-memory/report.mjs "$d" review > "$d/待复核.jsonl"
node scripts/p6-memory/report.mjs "$d" > "$d/summary.json"
```

带 `--p65` 的回放使用新题原始动作，单列被拦截的既往误写。诊断脚本按本地解析状态拆分未正确写入的样本，并检查可重建的候选集合是否受到短标题修复影响。归因可能随本地代码变化，原始计分以保存的主集记录为准。

评分仍按 P6 的 `review.jsonl` 格式，先核对双份答案再运行最后一条命令。以模型提出正确强化目标、实际补证、新会话核心答案命中、写对且答对分别计数。重复动作和安全跳过保留在应写分母内。报告中的原始标记数统计最终可见回答，不能推断提供方从未返回过异常片段。

仅在已授权的全新实验目录中在线执行。预检沿用 P6 的 10 条，主集和混合批次使用新题。沿用上节的环境准备和中断处理方法，按顺序使用 `bash scripts/verify-workbench.sh --p65-live pilot`、`--p65-live main`、`--p65-live mixed`。每阶段先检查上一阶段的完成标记和请求回执。专用目录 `.w7-runs/p65/` 独立累计三阶段、两组及工具续答，最多 600 次、输入 250 万和输出 25 万 token。用量不明时停止。保留旧账本与 Wiki 停止标记，禁止删除记录以重置额度。

### P7 开放式语义校验

本轮改动位于[整理协议](../../src/capabilities/memory-semantic.js)、[本地判定](../../src/capabilities/memory-nli.js)和[同名条目检查](../../src/capabilities/memory-claims.js)。沿用已有工作区授权、模型配置、用量预留和事务复核。`MEMORY_SEMANTIC` 保持默认关闭。使用本地 NLI 需要按上文准备模型和 `MEMORY_NLI_SOCKET`，前台检索沿用现有向量套接字。

#### 从提议到补证

1. 语义整理开启、已配置本地 NLI、有可写旧条目且批次不超过 5 个来源组时，在同一个整理请求内要求模型为单个来源的 `REINFORCE` 提供 `slots`。按旧句、新句顺序，各给出前置条件、主体、强制程度、属性或动作、值五段。没有足够目录空间时沿用原协议，不增加云端请求和单批输出上限。
2. 将各段原样拼接，与所指旧条目及新来源分别核对。仅规范化字符、句末标点和开头的长期约定标识。主体和值不能为空。缺字、补字、调序或伪造的分段不参与写入。省略整组字段只能使用既有校验路径。结构化字段不能授权新增或更新，也不能提供要存入的正文。
3. 原有完整结构能确定的同义关系先用确定性校验。开放式路径要求双方均未命中既有完整解析，只有明确、可追溯、目标唯一且范围相同的提议才能提交本地模型。主体更名要核对旧标题和候选别名。保留条件与强度，排除数字、否定、复合条件和方向等高风险变化。同标题的重量约束只允许单位和比较符相同且建议值比硬限制更严格的组合，等值规则另行保留。前后复核人数分别验证。
4. 本地 NLI 对整句、谓词和需要复核的主体与值分别双向判定。两方向均须达到对应阈值，整句 0.995，谓词和值 0.97，未知主体 0.99。部分仅差一字的两字字段另作 0.995 的独立检查。最多 32 对、1.5 秒，响应缺项、超时、越界或非数值时不新增任何语义补证许可。每份决策只用于原来源与原目标。复核后保留原记忆正文、版本和证据，追加经过校验的来源。
5. 对明确新增、具有可辨认强度的短句，与可写、完整且强度及事件条件一致的旧条目做额外重复检查。每批最多 10 组，按整句、主体、谓词独立核对。发现可能重复仅阻止新增，不自动选择强化目标。局部模型不可用时跳过受该检查影响的候选。目录被裁剪或开放式框架无法解析时仍可能漏掉重复项。

#### 独立验收与离线复核

[P7 新题](../../scripts/p6-memory/p7.mjs)沿用 P6.5 分组，正文、提问和新陈述与前两轮主集做整句去重。沿用 P6 的隔离、评分和停止规则。独立目录 `.w7-runs/p7/` 累计所有阶段和工具续答，上限 600 次、输入 250 万、输出 25 万 token。在线命令使用 `bash scripts/verify-workbench.sh --p7-live pilot`，核对回执后依次运行 `main`、`mixed`。在线运行要求独立授权和未被占用的实验目录。不要清空账本重跑。

下列离线命令需已启动本地 NLI 服务并设置绝对套接字路径。审阅文件按 P6 的方法隐藏组别、按回答内容摘要排序。对照脚本从本地归档读取旧校验器和主集冻结版，仅使用合成回执。归档目录已存在时直接复用对应版本。

```bash
umask 077
d=.w7-runs/p7
node scripts/p6-memory/budget.mjs --p7
node scripts/p6-memory/p7-controls.mjs
node scripts/p6-memory/report.mjs "$d" review > "$d/待复核.jsonl"
# 准备好 review.jsonl 后复核评分
node scripts/p6-memory/report.mjs "$d"
if [ ! -d "$d/baseline" ]; then
  mkdir "$d/baseline"
  git archive bf3ecc7 src package.json | tar -x -C "$d/baseline"
fi
if [ ! -d "$d/frozen" ]; then
  mkdir "$d/frozen"
  git archive 723a950 src package.json | tar -x -C "$d/frozen"
fi
node scripts/p6-memory/p7-audit.mjs
```

[反例集](../../scripts/p6-memory/p7-controls.mjs)强制提出带分段的强化动作，在相同主体或近似表达中分别改变主体、值、强度、否定、条件、数字、并列关系和方向。每类 16 条，另设 16 条同义对照。该项只检查本地判定，不计入真实写入率。[同题回放](../../scripts/p6-memory/p7-audit.mjs)保留云端给出的操作和目标，分别对比 P6.5、去掉分段的 P7、完整 P7 和修补后的候选。缺少原始提议的题不补造数据。回放不能测量旧提示词会怎样改变模型输出，也不能代替数据库落库和新会话提问。

对已完成的 P7 主集，可以用下面的命令在一次性 PostgreSQL 中重放语义组。程序在发送前替换网络传输，核对样本指纹、来源和旧档目录顺序，只消费已有整理回执。保留未送出的样本。检查落库、注入和撤回，不重新生成聊天。报告路径需尚未存在。

```bash
W6_TEST_P2=1 W6_TEST_P7_REPLAY=1 W6_P2_REPORT="$d/db-replay.json" bash scripts/verify-workbench.sh
```

### P7.5 原文定位与语义等价判定

当前协议使用[本地原文解析](../../src/capabilities/memory-spans.js)。上节的 `slots` 为历史协议。可用本地 NLI 且目录有足够空间时，程序为符合语法的新陈述和可写完整旧记录生成 `spans`，按原有 S、M 编号对应。每个编号代表一条完整短句，五段依次为条件、主体、强制程度、动作和值。先装入目录，再尝试附加分段，不能挤掉候选。模型只选择动作、来源编号和目标编号。校验器根据已绑定的原句重新定位，不采用模型返回的正文。缺少分段提示仍可从原文解析。历史回执若带分段，依然要求逐字拼回原句。

[等价判定](../../src/capabilities/memory-nli.js)先核对条件和强制程度，明确区分同义、范围扩大、缩小、部分相关和未知。新增别名只用于匹配主体，还需检查整句和谓词。未知主体仅凭共同要求不能合并。明确互斥且标题与原文一致的范围可分别检查，未限定范围、锁定和来源不明的同主题邻居仍会拦截。事务内再次核对。疑似重复的新增只能被拦下，不能据此强化。每批最多比较 10 组新增候选，超出范围仍有漏判风险。单次时长和起始序号由[结构解析器](../../src/capabilities/memory-structure.js)比较，不由模型猜测单位或边界。

#### 离线复核

从仓库根目录运行，先按前文启动本地向量和 NLI 服务。需要 P7 原始合成回执、Docker 和一个新的输出目录。下列命令不发送模型请求。两轮 PostgreSQL 使用一次性数据库，校验器仍走实际写入、注入和来源撤回路径。第二轮仅在测试程序中移除旧强化分段，不能当作新提示词的实测结果。

```bash
set -eu
umask 077
test -S "$MEMORY_NLI_SOCKET" && test -S "$MEMORY_VECTOR_SOCKET" || exit 1
d=$(mktemp -d .w7-runs/p75-check.XXXXXX)
node scripts/p6-memory/p75-check.mjs > "$d/local.json"
node scripts/p6-memory/p7-controls.mjs > "$d/old-controls.json"
node scripts/p6-memory/p7-controls.mjs --refs > "$d/ref-controls.json"
for refs in 0 1; do
  W6_TEST_P2=1 W6_TEST_P7_REPLAY=1 W6_P75_REFS=$refs W6_P2_REPORT="$d/result$refs.json" bash scripts/verify-workbench.sh
done
node scripts/p6-memory/p75-report.mjs "$d" > "$d/逐题回放.csv"
W6_TEST_P2=1 W6_TEST_P45=1 W6_P2_REPORT="$d/verify.json" bash scripts/verify-workbench.sh
```

[阶段结果及待办](../archive/0.7.2实施与验收.md#p75-原文定位与语义等价回放)列出正式成绩和回放差异。CSV 最后两列保留 P7 的问题与回答，不包含 P7.5 新生成的问答。

### v0.7.6 P1 记忆评测报告

进入「管理端 → 评测 → 记忆双组」。v0.8.0 起详见[评测中心操作说明](evaluation-center.md)。有两批报告时，可分别选择基线和当前批次，筛选退步、未通过或未执行的题。最近 30 份评测报告共用同一归档列表。没有记忆报告时仍可在记忆双组页查看调度。

使用迁移账号把脱敏报告挂载到迁移容器，沿用 `node src/admin/evidence.js evaluation /evidence/report.json` 导入。只导入一次，先导入基线，再导入当前批次。报告上限 64 KiB。参考 [v0.7.5 本地](../plan/评测样例/075-local.json)和[生产](../plan/评测样例/075-production.json)。这两份历史样例保留了原始分数，生产第 02 题双组均未执行。

- `suite` 固定为 `memory-12-v1`。填写版本 `version`、提交 `revision`、环境 `local` 或 `production`、正整数批次号 `batch` 和模型 `deepseek-flash`、`glm` 或 `qwen`。表单显示的导入时间与测试时间分开理解。
- `cases` 必须覆盖 01–12 的 `basic`、`semantic` 两组各一次。未执行填 `pending`，不填用量和分数。前置失败填 `precondition`，记录真实用量，保留在分母。所有执行项的 `calls` 包含整理调用 `organizer`，`tokens` 为输入与输出合计。
- 完成评分后填 `points`，按当轮、写入、读取、跨会话复用、边界分别记 15、30、15、20、20 分或零分。满分且 `prohibited` 为 false 才填 `passed`，其余填 `failed`。通过转为失败或前置失败计为退步，任一侧未执行则不可比。
- 仅允许导入结构化字段。请在受控环境完成评分与脱敏，勿上传原始会话、客户资料或密钥。导入程序重新构造白名单记录。不同模型或工具范围的差异只能用于排查。

用 `node --test test/memory-report.test.js` 复算样例，按 P0 的联验命令验证导入、权限和切换基线。
