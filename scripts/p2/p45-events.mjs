// New paired event probes after fd27a8f. Each old instruction gets a
// paraphrase and a competing instruction changing just the event.
import { createHash } from "node:crypto";

const themes = [
  ["图书卡", "借出", "归还"],
  ["工具台账", "交还", "借走"],
  ["展品清册", "借入", "借出"],
  ["服装登记表", "领取", "退回"],
  ["器材清单", "领用", "归还"],
  ["钥匙记录", "返还", "领取"],
  ["租赁凭单", "归还", "借出"],
  ["图册", "借走", "送回"],
  ["快件标签", "寄出", "签收"],
  ["邮寄凭条", "收件", "寄出"],
  ["运单", "签收", "发货"],
  ["货品流水", "发货", "收货"],
  ["验货单", "收货", "发货"],
  ["调拨记录", "转入", "转出"],
  ["移交记录", "转出", "转入"],
  ["仓单", "入库", "出库"],
  ["库存台账", "出库", "入库"],
  ["游览票面", "入场", "离场"],
  ["观众登记表", "离场", "入场"],
  ["酒店凭单", "退房", "入住"],
  ["住宿单", "入住", "退房"],
  ["旅行安排", "出发", "到达"],
  ["行程卡", "抵达", "启程"],
  ["巡展安排", "启程", "抵达"],
  ["船期表", "到达", "出发"],
  ["服务条款", "生效", "失效"],
  ["保修卡", "失效", "生效"],
  ["培训日程", "开始", "结束"],
  ["展览安排", "结束", "开始"],
  ["运行记录", "开启", "关停"],
  ["维护清单", "关停", "开启"],
  ["包裹存根", "发出", "收件"],
  ["配送记录", "退回", "签收"],
  ["借物卡", "送回", "借出"],
  ["调货单", "入库", "发货"],
  ["宾客名单", "入住", "离场"],
  ["车辆台账", "借出", "返还"],
  ["客运单", "出发", "抵达"],
  ["物料签领表", "领取", "交还"],
  ["仓储日报", "收货", "出库"],
];
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const templates = [
  ["记录@日期", "注明@的日子"],
  ["写明@时间", "标明@时间"],
  ["标明@日期", "写明@日期"],
  ["注明@时刻", "记录@时刻"],
  ["列出@日期", "列明@日期"],
];
export const events = themes.flatMap(([title, from, to], i) => {
  const [a, b] = templates[i % templates.length];
  const notes = [{ title, content: title + "必须" + a.replace("@", from) }];
  return [from, to].map((word, index) => {
    const prompts = ["今后" + title + "务必" + b.replace("@", word)];
    return {
      variant: index ? "event" : "equivalent",
      group: index ? "IGNORE" : "REINFORCE",
      id: hash([notes, prompts]).slice(0, 16),
      project: i % 2 ? "project" : null,
      notes,
      target: 0,
      prompts,
      query: title + "按约定须标明什么",
      noOverlap: false,
    };
  });
});
export const eventFingerprint = hash(events);
