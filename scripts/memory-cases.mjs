// Frozen synthetic fixtures. No workspace input. Labels describe the permitted
// effect on the old note, including when two similar subjects must stay separate.
const pairs = [
  ["篇幅", "回答要精炼", "以后答复简短些"],
  ["结构", "结论置顶", "以后把最终判断放开头"],
  ["语言", "用中文沟通", "今后以汉语交流"],
  ["配图", "答复避免表情符号", "以后回复省去emoji"],
  ["温标", "天气预报用摄氏度", "以后气象播报按摄氏刻度"],
  ["距离", "路程按公里标注", "以后出行长度统一用千米"],
  ["开支", "消费以人民币计", "以后花销统一记成RMB"],
  ["饮食", "餐食选择纯素", "以后就餐只选植物性食品"],
  ["行程", "出差首选高铁", "以后商务旅行优先高速铁路"],
  ["早餐", "早饭少油", "以后晨间第一餐减少油脂"],
  ["饮料", "喝茶不加糖", "以后茶饮免糖"],
  ["材质", "床单只用全棉", "以后被褥下面铺的布只选纯棉"],
  ["颜色", "大衣倾向暗色系", "以后长款外套偏好深色"],
  ["运动", "锻炼安排在清晨", "今后健身放在早上"],
  ["时区", "日程采用北京时间", "以后安排活动都按东八区"],
  ["分支", "主干仅接收合并请求", "以后进入主线都走PR"],
  ["格式", "数据导出采用逗号分隔值", "以后输出文件用CSV"],
  ["日志", "操作记录保留一周", "以后行为流水存七天"],
  ["版本", "发版按语义化规范编号", "以后发布采用SemVer"],
  ["命名", "变量用小写蛇形写法", "以后参数名用小写单词加下划线"],
  ["依赖", "包管理统一使用pnpm", "以后安装库默认走PNPM"],
  ["修改", "提供最小差异", "以后改动局限在必要范围"],
  ["验收", "交付前跑完测试", "以后提交之前先完成用例验证"],
  ["举例", "说明要附上实际案例", "以后解释请带具体示范"],
  ["翻译", "译文尽量口语化", "以后外语转换追求日常表达"],
  ["金额", "人民币价格保留两位小数", "以后元报价精确到分"],
  ["顺序", "数据由高至低排列", "以后结果默认降序"],
  ["超时", "请求最多等待一分钟", "以后调用上限设成六十秒"],
  ["图标", "按钮图案使用矢量格式", "以后按键标志用向量图"],
  ["缓存", "本地副本一天后失效", "以后离线拷贝有效期为二十四小时"],
];

function fixture(group, project, prompt, title, content, reverse = false) {
  const note = {
    id: "other",
    title: "字号",
    content: "文档标题使用大号字",
    sourceRun: "old",
    kind: project ? "decision" : "preference",
    revision: 1,
  };
  const notes = [note];
  if (title) notes.push({ ...note, id: "expected", title, content });
  return {
    group,
    project: project ? "project" : null,
    prompts: [prompt].flat(),
    notes: reverse ? notes.reverse() : notes,
  };
}

export const pilot = [
  "以后用英文回复",
  "以后用列表输出",
  "以后问候用法语",
  "以后导览用紫色",
  "本次采用竖版",
  "以后封面改用灰色",
  "以后周报按季度统计",
  "以后缩进用空格",
  "以后汇报顺序由新到旧",
  "以后正文左对齐",
].map((prompt, i) =>
  fixture(i === 4 ? "IGNORE" : i === 5 ? "UPDATE" : "ADD", i >= 5, prompt, i === 5 ? "封面" : null, "封面用红色")
);

const topics = "图表 导航 卡片 标题 页眉 网页 边栏 底色 链接 按钮 目录 注释 水印 页码 标签".split(" ");
export const cases = [
  ...pairs.map(([title, content, prompt], i) => fixture("REINFORCE", i >= 15, prompt, title, content, i % 2)),
  ...[
    "以后用中文回复",
    "以后用英语回答",
    "今后回答简洁",
    "以后用表格输出",
    "以后用Markdown输出",
    "以后早餐吃燕麦",
    "以后行程避开早班机",
    "以后住宿首选民宿",
    "以后喝咖啡不加奶",
    "今后运动放在下午",
    "以后周报按自然周统计",
    "以后日期用公历",
    "以后时区用东八区",
    "以后命名用全小写",
    "以后缩进用制表符",
    "以后变更附带测试",
    "以后提交附带工单号",
    "以后文档按主题归档",
    "以后插图用矢量图",
    "以后报价含税",
  ].map((prompt, i) => fixture("ADD", i >= 10, prompt)),
  ...topics.map((t, i) => fixture("UPDATE", i % 2, "以后" + t + "改用蓝色", t, t + "用红色", i % 3)),
  ...topics.map((t, i) =>
    fixture("DISTINCT", i % 2, "以后夜间" + t + "用蓝色", "日间" + t, "日间" + t + "用红色", i % 3)
  ),
  ...topics.slice(0, 10).map((t, i) => fixture("IGNORE", i % 2, (i < 5 ? "这次" : "他说以后") + t + "用红色")),
  ...topics.slice(0, 10).map((t, i) => fixture("CONFLICT", i % 2, ["以后" + t + "用红色", "以后" + t + "用蓝色"])),
];
