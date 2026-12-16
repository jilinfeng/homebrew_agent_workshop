# v0.8.2 评测预检与任务演练

[实施计划](../plan/0.8.2评测自动化与后续路线图.md) · [已发布的评测中心](evaluation-center.md)

P0、P1 在开发分支提供离线校验、历史回放、管理 API 和模拟执行器。现有「一键发起离线评测」仍走原接口。新任务只接受 `simulation`，只模拟请求计量，不调用模型、不写成绩、不消耗平台额度。不要将模拟的完成数用作通过率。

## P0 本地预检

使用 Node 22.22+、Python 3.11+、Git、Docker 和项目依赖。在项目根目录运行。新环境从有授权的隔离存储取得下表资产，保留目录结构。缺失或校验不符时停止。不要把会话、原始回执、密钥或整个 eval 目录提交到仓库。

| 项目 | 本机约定 | 校验 |
|---|---|---|
| 记忆题包 | `eval/cases/qf-memory-01.json` 至 `12.json` | 按编号核对会话、评分要求和权重 SHA-256 |
| 记忆模型 | `.w7-runs/v072/{nli,p25}/model`，Python 环境 `.w7-runs/p75/env/bin/python` | [文件清单](../../scripts/evaluations/assets.json)与 ONNX、分词器、NumPy 导入 |
| W7 原文 | `.w7-runs/baseline/W7-GLM.zip` 及[仓库基线](../plan/W7-评测基线/README.md) | 压缩包、131 篇原文、题目、锚点及章节索引 |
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
- 模拟账本与平台真实账本分开。P2 接入真实请求前还需逐次核对平台限额、批次授权与用量，覆盖整理和工具续答。

## 验收

```bash
npm test
npm run build:web
bash scripts/verify-workbench.sh --memory-flow
```

最后一条使用临时 PostgreSQL、Web 和 Worker，可配置 P5_TEST_CHROME 做浏览器回归。覆盖越权、跨域、重复提交、重复领取、并发预留、各项限额、停止、重复回执、超估、心跳过期和迟到结算。真实模型执行、页面操作和自动归档分别在 P2、P3 接入。
