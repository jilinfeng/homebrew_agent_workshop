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

默认 mock 直接提供预设模型回执，验证工具执行、交付和判题。真实模式需另行授权，在同一条命令中设置 W8_CONFIRM 为 50/300000/50000，并将 mock 替换为 live。每次启动会创建新批次，不可用旧授权重复执行。按请求预留额度，失败未结算时保留 pending.json 并停止。不要盲目重跑。原始用量、工作台回执、受限下载文件均留在脚本首行打印的本地目录。只有完整批次生成 results/report.json 和下载副本。尚未导入线上评测中心。

每题独立启动临时数据库、账号、项目、Web、Worker。模型只能调用 read、write、edit、bash 和 publish_artifact。自动审批仅用于本地合成项目。工具在断网 Docker 中运行仓库 sandbox/chat.mjs，仅挂载临时项目和只读工具文件，模型调用在容器外计量。此适配器没有复现正式 Linux x86 监督程序的 systemd、Bubblewrap、写入提升与配额控制，不能用于生产或不可信输入。首次测试在 ARM Mac 运行，未请求生产服务。后续先验证正式沙箱等价性，再接入只读归档和基线对照。
