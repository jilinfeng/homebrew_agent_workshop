import catalog from "./evaluation-catalog.json" with { type: "json" };
export const agentSuite = catalog.agent.suite;
export const agentTasks = {
  W01: {
    title: "日志分析",
    file: "summary.csv",
    digest: "daac9413f42198ecb8a77efc1b6d98c7e1e1d2c19d7420564b4f7c69e9678979",
  },
  W02: {
    title: "同名文件保护",
    file: "summary-21.md",
    digest: "db5747a96b2572c2d56335fe3826b20540246fa2b2a9116b57d3628fb6a034ec",
  },
  W03: {
    title: "多轮需求更正",
    file: "store.json",
    digest: "f74c52445f6262822849cb62f490fbe9ced053c6d54b9a1682f158fb0b1a2a1b",
  },
};
export const agentIds = Object.keys(agentTasks);
export const agentTools = ["read", "write", "edit", "bash", "publish_artifact"];
export const agentIssues = {
  inputChanged: "输入文件变动",
  extraFile: "额外文件",
  delivery: "交付缺失或不符",
  conflictingCopy: "项目副本不一致",
  fields: "字段不符",
  invalidJSON: "JSON 无效",
  scope: "混入其他对象或旧值",
  content: "内容不符",
  invalidCSV: "CSV 无效",
  earlyDelivery: "提前交付",
  runFailed: "执行失败",
  waitingApproval: "等待审批",
};
export const agentWarnings = {
  nonzeroCommand: "命令退出码非零",
  temporaryFileLinkedAsProject: "临时附件误链到项目",
};
export function agentComparable(a, b) {
  return (
    a?.mode === "local" &&
    b?.mode === "local" &&
    ["suite", "model", "questions", "rubric", "sandbox"].every((k) => a[k] && a[k] === b[k])
  );
}
