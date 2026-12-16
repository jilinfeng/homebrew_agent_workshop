# v0.8.2 评测任务与隔离执行

[实施计划](../plan/0.8.2评测自动化与后续路线图.md) · [已发布的评测中心](evaluation-center.md)

[v0.8.3 质量复核与失败复测](evaluation-quality.md)已纳入发布版。[W8 通用 Agent 操作与权限](w8-pilot.md#评测中心操作)适用于 v0.8.4 开发分支。

P0、P1 提供离线校验、历史回放、管理 API 和模拟执行器。现有「一键发起离线评测」仍走原接口。模拟任务使用 `simulation`，只模拟请求计量，不调用模型、不写成绩、不消耗平台额度。不要将模拟的完成数用作通过率。

## P0 本地预检

使用 Node 22.22+、Python 3.11+、Git、Docker 和项目依赖。在项目根目录运行。新环境从有授权的隔离存储取得下表资产，保留目录结构。缺失或校验不符时停止。不要把会话、原始回执、密钥或整个 eval 目录提交到仓库。

| 项目 | 本机约定 | 校验 |
|---|---|---|
| 记忆题包 | `eval/cases/qf-memory-01.json` 至 `12.json` | 按编号核对会话、评分要求和权重 SHA-256 |
| 记忆模型 | `.w7-runs/v072/{nli,p25}/model`，Python 环境 `.w7-runs/p75/env/bin/python` | [文件清单](../../scripts/evaluations/assets.json)与 ONNX、分词器、NumPy 导入 |
| W7 原文 | `.w7-runs/baseline/W7-GLM.zip` 及[仓库基线](../plan/W7-评测基线/README.md) | 压缩包、131 篇原文、题目、锚点及章节索引 |
| W8 通用 Agent | W01 依赖 [固定日志数据](w8-pilot.md#本地复现)，W02、W03 使用合成项目 | 环境预检用 python3 scripts/evaluations/preflight.py agent，领取后核对选中题目的摘要 |
| 模型配置 | `keys/deepseek-key.md` 或 `keys/glm-key.md` | 仅检查相应文件非空，不验证远端连通性、余额或密钥有效性 |

```bash
python3 -B scripts/evaluations/preflight.py memory
python3 -B scripts/evaluations/preflight.py knowledge
node scripts/evaluations/verify-replay.mjs
```

前两条分别返回[固定模型及题集摘要](../../src/admin/evaluation-catalog.json)、包版本、检出提交和工作树状态。dirty 为 true 时不能把当前内容当作该提交的冻结结果。模型固定为记忆 DeepSeek Flash 和知识库 GLM 5.3 Flash 原文 B 路线。预检不授权计费。

第三条无需密钥或数据库。使用本地 `eval/runs/081` 的题包副本、完整运行记录、审计、请求流水、复核记录和独立归档报告，以及 `.w7-runs/{v079,v079b}/vue` 的历史回执。核对 24 个隔离工作区、88 个会话、140 轮输入、整理票据、记忆版本、引用范围和结算，按已有复核重算记忆分数。仅原始 v0.8.1 复核与全部 24 份组别文件摘要完全匹配时允许旧格式省略语义满分项。其他批次须逐项填写复核。W7 沿用原文锚点评分，未重新判定开放式回答。

单独检查一套回执可用 `python3 -B scripts/evaluations/preflight.py memory --replay eval/runs/081` 或 `python3 -B scripts/evaluations/preflight.py knowledge --replay .w7-runs/v079b/vue`。输出是校验中间结果，不能直接用作新的真实评测报告。

## P1 模拟任务

管理员登录后同源 POST 到 `/api/admin/operations/evaluation-jobs`，使用 JSON。每次新任务生成新的 32 位小写十六进制随机键，网络重试复用同一键。以下固定键仅演示格式。

```json
{
  "mode": "simulation",
  "suite": "memory",
  "questions": ["02"],
  "key": "0123456789abcdef0123456789abcdef",
  "budget": { "requests": 2, "input": 180, "output": 30 }
}
```

记忆自动展开基础和语义两组。知识库用 `knowledge`，例如选 `["24","32"]`。省略 questions 时选全套。可用 baseline 传入同题集报告 UUID。对同一管理员，重复请求返回原任务，相同键不同计划返回 409。列表 GET 返回最近 30 个任务，GET 子路径 `/{id}` 查详情，同源 POST `/{id}/stop` 停止。

在已迁移的隔离数据库中，用已有 workbench_worker 数据库连接运行 `node scripts/evaluations/simulate.mjs`，每次最多领取一个批次。演练不启动常驻进程。每项预留 1 次、输入 100、输出 20，按 80 和 10 个模拟单位结算。示例第二项可以使用第一项释放的余额。用量中的 requests 包含在途，input 和 output 为实际结算，heldInput、heldOutput 为保留量。

- 排队时停止直接结束。有在途请求时先进入 stopping，阻止新请求，最后一笔结算后转 stopped。
- 每次领取和预留均由数据库串行校验。任一上限不足即 blocked。实际用量超过预估时记录真实值并阻止后续调用。
- 未知回执或下次领取时检测到心跳超过两分钟，任务进入 unknown。在途额度保留，原请求迟到仍能结算，任务不会自动重新发出。
- 模拟账本与平台真实账本分开。真实评测的聊天、整理和工具续答都逐次预留和结算。

## P2 隔离执行与 P3 管理页

管理端评测中心切换到记忆或知识库，可先固定基线，再填写题号、请求数、输入和输出 Token 上限。核对后点击「确认并启动」才创建真实任务。对应接口使用 `mode: "live"` 和 `confirmed: true`，其余字段同上。每批独立计量。跨批共用授权时，先扣除先前尝试的实际用量，待在途费用明确后仅填剩余额度。关闭页面不取消，执行器未启动时任务保持排队。

隔离主机先完成 P0 资产检查、数据库迁移与 `npm run build:web`。控制库连接使用 workbench_worker 角色。模型密钥留在执行主机，Web 和普通 Worker 不负责领取真实评测。保持构建、提交、题包在运行期间不变。只在已授权的环境启动领取命令。

```bash
node scripts/evaluations/live.mjs once
node scripts/evaluations/live.mjs watch
```

选择一种模式。once 最多领取一批，watch 持续轮询并检查复核文件。每批创建临时 PostgreSQL 和 Web，隔离模型请求仅经本机计量转发。记忆每题每组独立工作区，知识库按批共享固定公开文档，每题新会话。临时服务随脚本退出清理。保留本机受限目录 `.w7-runs/job-<任务 UUID>/`，包含回执和租约，不得公开或提交。

- 管理页列出最近 30 个任务中属于当前题集的记录。展开详情查看执行范围、完成项与当前费用。停止将拒绝后续预留，已发送的调用继续结算。中断只保留任务和回执，不用零分补齐缺失项。
- W7 自动归档原文读齐与引用覆盖。无依据题、答案事实正确性另行复核。记忆需对照原题、会话、引用和审计填写本机 `review-template.json` 的副本，再原子改名为 `review.json`。核对隔离后填写 boundaries_verified，标注 source 为 human 或 ai。basic 每题填五位评分和理由，masks 填语义组评分，notes 按题号填写理由。五位依次代表当前回答、写入、读取、跨会话复用、反例，各用 1 或 0。bad 记录触发禁项的组名，blocked 未清空不能归档。02 事实检查单列 facts02 为 pass 或 fail。前置失败由回放识别。
- `node scripts/evaluations/live.mjs reviews` 扫描完成复核的记忆任务。归档重试使用 `node scripts/evaluations/live.mjs publish <任务 UUID>`。两者均不调用模型。归档前核对逐项用量及隔离账本，重复提交沿用同一报告。通过任务链接打开当前报告和固定基线。

## 验收

```bash
npm test
npm run build:web
bash scripts/verify-workbench.sh --memory-flow
```

最后一条使用临时 PostgreSQL、Web 和 Worker，可配置 P5_TEST_CHROME 做浏览器回归。覆盖越权、跨域、重复提交、重复领取、并发预留、各项限额、停止、重复回执、超估、心跳过期和迟到结算。使用合成回执验证真实任务的领取隔离、错账拒绝和幂等归档。
