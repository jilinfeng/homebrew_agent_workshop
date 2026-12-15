export const trialLabels = {
  queued: "排队中", running: "整理中", expired: "请求过期，请重新检查", checked: "已检查，未调用模型",
  notReady: "会话未空闲或尚未到期", disabled: "授权已变更", sent: "模型调用完成，请核对写入",
  failed: "检查失败，请核对用量", global: "平台间隔或额度限制", busy: "前台任务进行中或距结束不足 2 分钟",
  dispatchBusy: "其他整理正在调度", modelFailures: "该模型最近三次整理失败或结果未知",
  platformCalls: "平台整理次数已用完", platformTokens: "平台剩余 Token 不足以预留本批用量",
  platformInterval: "距上次平台整理调用不足 60 秒",
  cooldown: "账号或范围冷却中，或账号日额度不足", budget: "单次或月度预算不足",
};
