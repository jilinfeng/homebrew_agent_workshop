# v0.8.3 评测质量操作手册

[全局计划](../plan/README.md#下一阶段落地计划) · [真实评测与预算](evaluation-jobs.md) · [开发记录](../archive/0.8.3评测用例与质量治理.md)

## 定位、沉淀和复测失败项

1. 在记忆或知识库报告里选目标批次。分别筛选未通过、事实依据、无依据题和待复核项。保留对应的原始报告及受限目录中的执行证据。
2. 勾选要复测的行，复制清单保存到本机，或点击「填入复测题号并固定基线」。该链接仅填题号，记忆自动展开双组。预算留空，重新核对费用并确认后才会排队。模拟报告不会生成真实任务链接。
3. 选择知识库当前批次，在「本页同提交多轮稳定性」核对各题读齐、引全和执行异常。只合并相同提交、版本、模式、模型、路线、题包、语料、锚点和评分摘要的多次执行。同批号或重复回执去重。部分题未执行不计入分母。跨页时用下方命令核对归档文件。
4. 在 [失败用例表](../archive/0.8.3评测用例与质量治理.md) 记录问题、反例、观察和关闭依据。已用于定位的题只放在回归集，不能再算独立验收。

## 离线复核

以下操作不联网，不修改数据库。使用经过脱敏的原报告 JSON，不输入密钥、原文或模型回答。示例文件名请替换为本地路径。

```bash
node scripts/evaluations/quality.mjs stability round1.json round2.json round3.json
node scripts/evaluations/quality.mjs review original.json > review.json
# 核对本地受限证据后填写 source 和每项 result
node scripts/evaluations/quality.mjs apply original.json review.json > reviewed.json
node scripts/evaluations/verify-coverage.mjs
```

复核表绑定原报告摘要。source 填 human 或 ai，result 逐项填 pass、fail 或保留 null。已判项不能借此覆盖。复核副本沿用批号，不应作为一次新执行重复导入。原报告始终保留。最后一条需本机已校验的 W7 公开压缩包和 unzip，使用四种检索词检查 23、32 的原文覆盖，不调用模型，不判断答案正确性。

- **记忆** 新任务的 review-template.json 里 facts 按 02、08、12 的组别填写。核对各轮事实，任一断言超出已知资料判失败。邀约、假设和拍摄建议需与已确认事实区分。未满足前置的组别不计算事实分。历史 facts02 仍可回放。记忆分值保持原五项权重。
- **知识库** 可答题检查每个结论与原文是否一致。无依据题须限定在已检索片段，未核实的数值和日期不可猜测，也不得断言全库不存在。答对和引全各自计分。未复核保持待定。

## 独立题和改写题

[题集](../../scripts/evaluations/quality-v1.json) 分为 regression 和 holdout。只向隔离答题环境传递 prompts 的输出。同题 turns 按次序在同一会话输入，每题使用新环境。不要把 rubric 或完整题包发给答题模型。需知识库的回归题及 H05 至 H08 使用固定 Vue 原文。独立题由 AI 编写，未做人类盲审。

```bash
node scripts/evaluations/quality.mjs prompts holdout > questions.json
node scripts/evaluations/quality.mjs rubric holdout > labels.json
# 独立复核后填写 source 和 items[].result
node scripts/evaluations/quality.mjs score holdout labels.json > scores.json
```

替换为 regression 可复测改写题。新题包独立计分，尚未接入付费自动调度。输出含题集摘要、分项通过和失败数、失败题号及未复核题号。更改题面或标签须另建版本，不覆盖旧题包。
