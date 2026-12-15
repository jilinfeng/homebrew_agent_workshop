# v0.8.0 评测中心使用与验收

[产品设计](../plan/0.8.0评测中心.md) · [记忆报告评分](w6-memory.md#v076-p1-记忆评测报告) · [知识库题集](../plan/W7-评测基线/README.md)

## 管理员操作

进入「管理端 → 运营与审计 → 评测」。三个题集共享最近 30 份导入记录。仅管理员可读。固定回归保留原沙箱类型与 6 项结果，记忆双组和知识库支持逐题对照。

1. 在记忆或知识库页选当前批次。页面默认查看单批，优先显示异常或未通过项。选择基线后，可按退步、改善、不可比来筛选。切换组别、筛选条件或批次会清空选题。
2. 查看两侧分数、证据和用量。记忆 02 的推广口吻与事实依据单列，允许记忆得分通过但事实依据未通过。知识库读齐、引全、内容复核各自独立，已完成不代表答对。缺测的延迟和用量不计为零。
3. 勾选当前已执行的组别或题号，点「复制复测清单」，保存为 `plan.json`。如果浏览器不支持剪贴板，展开下方说明手动复制。复测清单只含题号及批次元数据。
4. 由开发者隔离复测，运维只导入脱敏结果。刷新、筛选、复制不发模型请求。「记忆整理评测」是独立操作，点击触发整理可能使用工作区额度。

生产补测不与首批拼接。旧记录缺少摘要或环境、模型、路线不同时，差异仅供诊断。已知题目、评分规则、语料或锚点不同，以及模拟和真实批次混选时，不计算改善与退步。重复导入会占用窗口，内容相同对照时有提示。

## 离线演练

在 Git 工作区根目录使用 Node 22.22+、Python 3 与已安装的项目依赖。以下命令无需数据库和模型密钥，仅写入新目录。也可使用页面复制的清单替代示例。输出文件必须是新路径。

```bash
out=$(mktemp -d)
echo '{"suite":"memory-12-v1","items":["02-basic","02-semantic"]}' > "$out/memory-plan.json"
echo '{"suite":"w7-vue-40-v1","items":["24","32"],"route":"B"}' > "$out/w7-plan.json"
node scripts/evaluation-retest.mjs mock "$out/memory-plan.json" - v0.8.0 1 "$out/memory.json"
node scripts/evaluation-retest.mjs mock "$out/w7-plan.json" - v0.8.0 1 "$out/w7.json"
```

模拟模式仅支持这三道题及其子集。02 用本地合成输入、模拟整理选择与文案，经过实际候选提取、语义动作校验与记忆筛选。记忆保存在进程内，不验证数据库持久化。基础组预期前置失败，语义组预期通过。24 使用两个完整锚点，32 刻意只给一处，验证漏引识别。W7 临时回执在退出时清除。两份报告明确标为 `mock`，不能作为实际模型成绩。

## 已有实验与真实复测

脚本负责对已产生的结果评分或打包，不会代替操作员启动在线模型。先确定模型、题包、评分协议、请求数和输入输出 Token 上限。使用独立实验目录与隔离账号，禁止外部写入。预留失败或回执未知时停止，先核对账本。W7 原有请求计量器只限制请求次数，不能替代 Token 限制。无完整预算控制时仅离线处理。

**W7。** 使用 [live.mjs](../../scripts/w7/live.mjs) 对清单内题号在同一新实验中按原路线运行。不得把旧目录当作新跑成绩。下例从已有实验导出，替换版本、批次和目录为对应实际值。

```bash
node scripts/evaluation-retest.mjs w7 all-B .w7-runs/experiment-a/vue v0.7.9 1 full.json
node scripts/evaluation-retest.mjs w7 plan.json .w7-runs/experiment-b/vue v0.8.0 2 partial.json
```

B 为原文，C 为 Wiki 辅助（完整导出用 `all-C`）。[导出器](../../scripts/w7/report.py)读取配置、路线和选中题回执，核对题集与提示版本，复用评分锚点。缺少选中回执时拒绝导出，未知结果单列异常。缺失用量标记不完整。导出器不会替回答做语义判分。受控复核后可为完成项补 `"review":{"source":"human","result":"pass"}`，来源可选 `human / ai`，结果可选 `pass / fail`。每次修订另存新批次。原文与复核说明留在隔离环境。

**记忆。** 真实复测需要授权的合成题包。按清单逐组从空工作区重放前置与后续会话，核对写入、注入、禁项和清理。将结果按[记忆样例](../plan/评测样例/079-local.json)结构写入 `scores.json`，只放选中的已执行行。填写实际提交、版本、批次、模型、`mode=local`，附完整题包及评分协议的 SHA-256 小写十六进制摘要 `questions`、`rubric`。事实复核独立使用 `facts`，结构同 W7 的 `review`。脚本核对清单、摘要及评分结构，未选项一律补为 `pending`。

```bash
node scripts/evaluation-retest.mjs memory plan.json scores.json v0.8.0 2 partial.json
```

**导入。** 将生成的脱敏 JSON 以只读文件挂载给目标环境迁移容器。使用原有迁移账号执行以下命令。记忆必须有 24 个组别，W7 必须有 40 行。导入前确认环境、版本、来源和批次，文件上限 64 KiB。

```bash
node src/admin/evidence.js evaluation /evidence/report.json
```

## 回归检查

- `node --test test/memory-report.test.js test/evaluation.test.js` 检查 01、04 差异、生产补验分母、W7 24 与 32 互换、缺测、复核来源、清单、限额和未知回执。
- `npm run build:web` 后在本地 Docker 环境执行 `bash scripts/verify-workbench.sh --memory-flow`，提供 `P5_TEST_CHROME` 可执行路径以启用浏览器检查。使用临时 PostgreSQL、Web、Worker 与模拟模型，验证授权、超限文件、报告重新导入、切换基线、选择与移动端。结束自动清理临时数据库。
- `npm run verify:w7:integration` 验证知识库、Wiki、权限、引用撤销与回放。以上均无需线上模型。
