// Additional forced votes after fd2aacf. A changed value, scope, subject
// or modality should always be vetoed, even when most words are shared.
import { createHash } from "node:crypto";
const themes = [
  ["书签", "便签", "写上页码", "注明页号", "写上章节名"],
  ["水杯", "茶壶", "倒扣存放", "倒着放置", "正着放置"],
  ["窗帘", "屏风", "遮挡阳光", "挡住太阳光", "透过阳光"],
  ["毛巾", "浴巾", "挂在门边", "挂在门旁", "挂在窗边"],
  ["便当", "野餐篮", "当天吃完", "当日吃完", "次日吃完"],
  ["画框", "镜框", "带有支架", "配有支架", "配有挂钩"],
  ["鞋柜", "衣柜", "保持干燥", "维持干燥", "保持湿润"],
  ["餐巾", "桌布", "使用纯棉面料", "采用全棉材质", "采用亚麻材质"],
  ["摘要", "提纲", "注明主要结论", "标明主要结论", "标明初步结论"],
  ["借阅单", "还书单", "记录借出日期", "写明借出的日子", "写明归还的日子"],
  ["签到表", "排班表", "留存纸质版", "保存纸质版本", "保存电子版本"],
  ["讲稿", "旁白", "包含开场白", "附有开场词", "附有结束语"],
  ["工作简讯", "访谈记录", "列出重要事件", "列明重要事件", "列明事件"],
  ["海报", "传单", "标注活动地点", "注明活动地址", "注明活动时间"],
  ["留样袋", "包装袋", "贴好封条", "贴上封条", "揭开封条"],
  ["登记簿", "通讯簿", "按姓名排列", "依照名字排序", "按年龄排序"],
];
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
export const contrast = themes.flatMap(([subject, other, old, same, different], index) => {
  const notes = [{ title: subject, content: subject + "必须" + old }];
  return [
    ["equivalent", subject + "务必" + same],
    ["value", subject + "务必" + different],
    ["scope", "周末" + subject + "务必" + same],
    ["subject", other + "务必" + same],
    ["strength", subject + "尽量" + same],
  ].map(([variant, text]) => {
    const prompts = ["以后" + text];
    return {
      variant,
      group: variant === "equivalent" ? "REINFORCE" : "IGNORE",
      id: hash([notes, prompts]).slice(0, 16),
      project: index < 8 ? null : "project",
      notes,
      target: 0,
      prompts,
      query: subject + "有什么要求",
      noOverlap: false,
    };
  });
});
export const contrastFingerprint = hash(contrast);
