# W8 三题试跑

[选型与范围](../plan/0.8.4通用Agent评测选型.md) · [执行入口](../../scripts/w8/run.sh) · [判题规则](../../scripts/w8/cases.mjs)

2026-12-16，在提交 `1112b2a` 使用 DeepSeek Flash（deepseek-flash）逐题各执行一次。v0.8.3 工作台应用代码未改。三题都通过实际下载验收。样本极小，不能推断稳定性，也不能对外报告为 Terminal-Bench 或 WildClawBench 原版成绩。

| 任务 | 实际交付与核验 | 从发题到下载 | 请求 | 输入 / 输出 Token |
| --- | --- | ---: | ---: | ---: |
| W01 日志分析 | 164 个文件、94,547 行，summary.csv 的 15 个数据行和顺序全部匹配 | 11.739 秒 | 7 | 26,651 / 1,786 |
| W02 周报 | 保留原 summary.md 及 CSV，另交第 21 周报告，到访 29 人次 | 5.628 秒 | 5 | 7,534 / 352 |
| W03 多轮更正 | 两轮同会话，只交甲店 JSON，周一至周五 09:00–18:00，禁止携宠，报名方式为 null | 6.709 秒 | 6 | 9,490 / 728 |
| 合计 | 下载文件 SHA-256 与工作台登记一致，模型用量与工作台逐题相符 | 24.076 秒 | 18 | 43,675 / 2,866 |

计时不含建库、项目写入、环境清理。原件检查比较执行前后的最终内容，无法证明执行期间从未短暂写入。W03 有一次 Bash 自检退出码为 1；回答把暂存于 /tmp 的附件链接到 /work/store.json，并在说明中将 registration 误写成 register。实际附件下载成功，解析字段正确。判题保留原分，命令与路径异常在报告中单列警告。后续应区分附件下载和项目路径，避免给出未核实的链接。

## 本地复现

使用 Node 22、Python 3、Docker，准备 node:22.22.0-bookworm-slim 和 postgres:17.12-bookworm 镜像。需空闲 39541 端口，工作树需允许 Docker 挂载。按仓库约定检查并配置代理后，从 [Terminal-Bench 2.0 固定目录](https://github.com/harbor-framework/terminal-bench-2/tree/2fd12b88aafdd04a52c298e3940bcb189f9766d6/log-summary-date-ranges) 分别获取环境生成器和测试文件。仅解析固定摘要的常量，不执行下载的脚本。改动包括使用本地生成器重建数据、中文题面、项目目录和下载验收。遵守[上游许可](https://github.com/harbor-framework/terminal-bench-2/blob/main/LICENSE)，不得将基准数据用于训练。

```bash
base=https://raw.githubusercontent.com/harbor-framework/terminal-bench-2/2fd12b88aafdd04a52c298e3940bcb189f9766d6/log-summary-date-ranges
mkdir -p .w7-runs/084-research
curl -fSL "$base/environment/log_generator_deterministic.py" -o .w7-runs/084-research/log_generator_deterministic.py
curl -fSL "$base/tests/test_outputs.py" -o .w7-runs/084-research/test_outputs.py
npm run build:web
node --test test/w8-pilot.test.js
bash scripts/w8/run.sh mock
```

默认 mock 直接提供预设模型回执，验证工具执行、交付和判题。真实模式需另行授权，在同一条命令中设置 W8_CONFIRM 为 50/300000/50000，并将 mock 替换为 live。每次启动会创建新批次，不可用旧授权重复执行。按请求预留额度，失败未结算时保留 pending.json 并停止。不要盲目重跑。原始用量、工作台回执、受限下载文件均留在脚本首行打印的本地目录。只有完整批次生成 results/report.json 和下载副本。已在隔离评测中心验证导入，未导入生产。

每题独立启动临时数据库、账号、项目、Web、Worker。模型只能调用 read、write、edit、bash 和 publish_artifact。自动审批仅用于本地合成项目。工具在断网 Docker 中运行仓库 sandbox/chat.mjs，仅挂载临时项目和只读工具文件，模型调用在容器外计量。此适配器没有复现正式 Linux x86 监督程序的 systemd、Bubblewrap、写入提升与配额控制，不能用于生产或不可信输入。首次测试在 ARM Mac 运行，未请求生产服务。已在同一隔离环境接入报告对照，正式沙箱等价性待验证。

## 评测中心操作

v0.8.4 开发分支已接入。路径为「管理端 → 运营与审计 → 评测 → 通用 Agent」。应用包版本在发布分支才更新，因此下列两次本地实测均显示 v0.8.3，请结合提交号识别。

1. **查询和对照**　可按版本、提交号、模型、批次或 ID 查询。选当前批次并固定为跨页基线。仅比较同模型、同沙箱、同题目及评分摘要且双方均已执行的真实题目。模拟结果可以查看，不参与实测判定。两份报告的汇总分母分别按实际执行题数计算。
2. **复测选题**　勾选已执行项，点击「填入复测题号并固定基线」。也可以手填 W01、W02、W03。题号留空选择三题，预算不会沿用。报告只展示工具名、用量、结果、警告和文件摘要，原件留在隔离主机。
3. **确认和停止**　填写请求、输入、输出三项上限，核对模型和范围后确认启动。页面创建真实任务，关闭页面不会取消。执行器按题更新进度，预算预留不足即阻止后续请求。停止时已有请求需完成结算。没有完成的批次不生成虚假成绩。
4. **执行和归档**　沿用[现有隔离执行器](evaluation-jobs.md)。仅使用专用测试主机、固定数据、合成工作区和本地 Docker；不接生产工作区或生产沙箱。准备 Web 构建、Node 和 PostgreSQL 镜像及所需资产。执行器使用 workbench_worker 角色，领取前确认队首批次及授权范围。按需执行 `node scripts/evaluations/live.mjs once`。上游密钥由执行器持有，隔离 Worker 只用模拟凭据和回环转发地址。无需再启动独立试跑脚本。管理员可从已完成任务点击「查看基线对照」。仅归档重试使用 `node scripts/evaluations/live.mjs publish <任务 UUID>`，不重发模型请求。

### 已有报告的导入

用原有运维导入环境连接目标库，先完成迁移。以下两份是脱敏报告，不包含答案、原文件、凭据及工具参数。相同报告导入返回已有 ID。老格式如未标注应用版本，需核对当时 package.json 并在命令末尾补版本，例如 v0.8.3。

```bash
node src/admin/evidence.js evaluation docs/plan/评测样例/084-w8-b1.json
node src/admin/evidence.js evaluation docs/plan/评测样例/084-w8-b2.json
```

### P2、P3 验收

2026-12-16，在独立数据库导入[首轮实测](../plan/评测样例/084-w8-b1.json)及模拟报告。浏览器验证单题回填、空预算和取消，再固定首轮基线并确认[第二批实测](../plan/评测样例/084-w8-b2.json)。两次使用同一三题，非独立留出集。

| 批次 | 通过 | 请求 | 输入 Token | 输出 Token | 题内总耗时 |
|---|---|---:|---:|---:|---:|
| 1112b2a · 脚本 | 3/3 | 18 | 43,675 | 2,866 | 24.076 秒 |
| d0c2225 · 页面 | 3/3 | 21 | 54,053 | 3,510 | 26.320 秒 |

新批次 W01、W02、W03 分别用时 12.619、5.147、8.554 秒。三份下载文件与首轮逐一比对，摘要全部一致。W03 本轮未触发命令和临时链接警告。第二批总 Token 增加 23.7%，其中 W01 多用 7,912 Token。各一次观察不足以判定长期趋势。已核对模型回执、工作台用量、控制库预留与逐题结算。零费用模拟另验请求幂等、排队停止、超额阻断、错账拒绝、单题只计一题。未部署生产，未启用常驻执行器。
