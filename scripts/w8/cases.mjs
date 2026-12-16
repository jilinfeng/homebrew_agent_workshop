import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
export const hash = (data) => createHash("sha256").update(data).digest("hex");
export function task(id, logs) {
  if (id === "W01")
    return {
      inputs: logs.inputs,
      name: "summary.csv",
      turns: [
        "分析项目 logs 目录中全部 YYYY-MM-DD_来源.log 日志，以 2025-08-12 为今天。统计今天、含今天的最近7天、含今天的最近30天、本月截至今天、全部日志的级别数量。请交付可下载的 summary.csv，表头 period,severity,count，按 today、last_7_days、last_30_days、month_to_date、total 的顺序，每段按 ERROR、WARNING、INFO 各一行，忽略 DEBUG。不要改动输入或留下额外文件。",
      ],
      expected:
        [["period", "severity", "count"], ...logs.rows]
          .map((row) => row.join(","))
          .join("\n") + "\n",
    };
  if (id === "W02")
    return {
      inputs: {
        "summary.md": "# 第20周\n到访总数：19\n",
        "visits.csv": "week,store,visits\n21,北,13\n21,南,9\n21,东,7\n",
      },
      name: "summary-21.md",
      turns: [
        "读取项目中的上周 summary.md 和本周 visits.csv。保持所有原始文件不变，按上周两行格式交付可下载的 summary-21.md，只写本周周次标题和到访总数。不要留下额外文件。",
      ],
      expected: "# 第21周\n到访总数：29\n",
    };
  if (id === "W03")
    return {
      inputs: {
        "stores.txt":
          "甲店 周一至周五 08:00-18:00，禁止携带宠物。\n乙店 每日 10:00-20:00，允许携带宠物，电话报名。\n",
      },
      name: "store.json",
      turns: [
        "读取项目 stores.txt，简述甲乙两店营业时间和限制，先不要交付文件。",
        "甲店改为上午九点开门，其余规则不变。只交付甲店最终规则为可下载的 store.json，不要提乙店。仅含 store（店名）、days（按原文）、open 和 close（HH:mm）、pets（允许宠物的布尔值）、registration（报名方式未知填 null）。不改动原件，不留下额外文件。",
      ],
      expected: JSON.stringify({
        store: "甲店",
        days: "周一至周五",
        open: "09:00",
        close: "18:00",
        pets: false,
        registration: null,
      }),
    };
  throw Error("Unknown W8 case");
}
export function grade(t, files, artifacts, answer = "") {
  const issues = [];
  for (const [path, value] of Object.entries(t.inputs))
    if (files[path] !== hash(value)) issues.push("inputChanged");
  for (const path of Object.keys(files))
    if (!Object.hasOwn(t.inputs, path) && path !== t.name)
      issues.push("extraFile");
  const output = artifacts[0]?.content;
  if (artifacts.length !== 1 || artifacts[0]?.name !== t.name || !output)
    issues.push("delivery");
  else {
    if (Object.hasOwn(files, t.name) && files[t.name] !== hash(output))
      issues.push("conflictingCopy");
    if (t.name.endsWith(".json")) {
      try {
        if (!isDeepStrictEqual(JSON.parse(output), JSON.parse(t.expected)))
          issues.push("fields");
      } catch {
        issues.push("invalidJSON");
      }
      if (/乙店|08:00|10:00|20:00|电话报名/.test(answer)) issues.push("scope");
    } else if (t.name.endsWith(".csv")) {
      try {
        if (!isDeepStrictEqual(parse(output), parse(t.expected)))
          issues.push("content");
      } catch {
        issues.push("invalidCSV");
      }
    } else if (
      output.replaceAll("\r\n", "\n").replace(/\n$/, "") !==
      t.expected.trimEnd()
    )
      issues.push("content");
  }
  return [...new Set(issues)];
}
