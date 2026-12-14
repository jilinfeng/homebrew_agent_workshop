import { bound, duration, integer } from "./memory-quantity.js";

// Closed predicates only. Unknown modifiers, multiple predicates and incomplete
// sentences must not acquire a positive interpretation from a matching noun.
const objects = [
  ["备份", "备份文件"], ["日志"], ["操作日志", "操作记录"], ["构建日志"], ["测试日志"], ["运行日志"], ["访问日志"], ["审计日志"],
  ["报告"], ["讲义"], ["合同", "合约"], ["文档"], ["发票"], ["收据"],
  ["包裹"], ["行李"], ["纸质书", "实体书", "实体读物"], ["电子书"], ["书单", "图书清单"], ["期刊目录"], ["照片", "相片"], ["录像"],
  ["运动", "锻炼"], ["游泳"], ["慢跑", "慢速跑"], ["演讲", "讲演"],
  ["行号", "每行的序号"], ["列号", "每列的序号"], ["页码", "每页的序号"],
  ["到站", "抵达目的站"], ["到机场", "抵达机场"], ["到酒店", "抵达酒店"],
  ["午睡", "中午小憩", "午间小睡"], ["跑步", "跑步训练"], ["散步"], ["阅读"], ["练琴"], ["通话"], ["小组会", "小组会议"], ["晨练"], ["午休"], ["冥想"], ["会议"], ["休息"],
  ["目录", "章节索引"], ["导航"], ["菜单"], ["大纲"],
  ["头像", "个人资料图"], ["封面"], ["缩略图"], ["海报"], ["宣传画"], ["屏幕截图", "截屏", "截图"], ["设计稿"],
  ["幻灯片", "演示文稿"], ["手册"], ["库存", "存货"], ["工单"], ["队列"],
  ["打包", "制作软件包"], ["测试"], ["编译"], ["校验"], ["同步"],
  ["入睡", "睡觉"], ["出门", "离家"], ["回家"], ["起床"],
  ["日期", "日历标注"], ["文件名日期"], ["生效日期"], ["截止日期"],
  ["正文", "主体段落"], ["图注"], ["标题"], ["脚注"], ["摘要"],
  ["闹铃", "闹钟", "叫醒铃声"], ["铃声"], ["下课铃"], ["门铃"],
  ["页脚", "每页底部", "页面底端"], ["页眉", "每页顶部", "页面顶端"],
  ["合并", "归并代码", "合并代码"], ["上线"], ["部署"], ["提交代码"],
  ["租车", "租用汽车"], ["购车", "购买汽车"],
  ["出差", "商务旅行"], ["旅行"], ["通勤"], ["发版", "发布"], ["订票", "买票"], ["订餐"],
];
const names = new Map(objects.flatMap((group) => group.map((name) => [name, group])));
export const structureNames = (name) => names.get(name);
const subjects = [...names.keys()].sort((a, b) => b.length - a.length).join("|");
const head = new RegExp(
  "^(本地|云端|离线|线上|国内|国际|长途|月度|年度|旅行)?(" + subjects +
  ")(必须|一定要|一定得|务必|尽量|最好|默认|优先|首选|只能|禁止|不得)?(.+)$", "u"
);
const strengthNames = new Map([
  ["一定要", "必须"], ["一定得", "必须"], ["务必", "必须"], ["首选", "优先"], ["不得", "禁止"],
]);

// Split the verb and object around the frequency word. Do not normalize
// "twice per fortnight" to "once per week" or infer a missing count.
const chores = [
  ["洗车", ["车", "汽车"]], ["洗窗", ["窗户"]], ["洗鞋", ["鞋", "鞋子"]], ["洗床单", ["床单"]],
];
function periodic(plain) {
  const match = plain.match(/^每(?:隔)?([0-9一二两三四五六七八九十]{1,3})(天|日|周|星期)(?:洗|清洗|清洁)([0-9一二两三四五六七八九十]{1,3})(?:次|回)(.+)$/u);
  if (!match) return;
  const [, amount, unit, count, object] = match;
  const subject = chores.find(([, names]) => names.includes(object))?.[0];
  const days = integer(amount) * (["周", "星期"].includes(unit) ? 7 : 1);
  const times = integer(count);
  if (!subject || !days || !times) return;
  return { subject, aliases: [subject], rest: plain, scope: "", strength: "", interval: days + "天" + times + "次" };
}

function parts(text) {
  const plain = text.replace(/^(?:以后|今后|请记住|长期)/u, "");
  const prefix = plain.startsWith("默认") ? "默认" : "";
  const match = head.exec(plain.slice(prefix.length));
  if (!match) return periodic(plain);
  const [, scope = "", name, modal = "", rest] = match;
  const aliases = names.get(name);
  return { aliases, subject: aliases[0], scope, strength: prefix + (strengthNames.get(modal) ?? modal), rest };
}

// A leading object can veto a conflicting vote even if the rest is negated
// or compound. This fallback is never used to prove equivalence.
export function objectAliases(text) {
  if (!text || text.length > 160) return;
  const item = parts(text.normalize("NFKC").trim().replace(/^(以后|今后)?(?:不要|禁止|不再|别)/u, ""));
  if (!item) {
    const s = text.normalize("NFKC");
    if (/每.*(?:洗|清洁)/u.test(s)) {
      const veto = chores.filter(([, names]) => names.some(name => s.includes(name)))
        .flatMap(([subject]) => [subject, subject + "频率"]);
      if (veto.length) return veto;
    }
    return;
  }
  const { aliases, scope, rest } = item;
  const attributes = [
    ["动作顺序", /衣服|衣物|寄存|寄放|洗澡|沐浴|淋浴/u],
    ["触发动作", /响|立刻|马上/u],
    ["拆分周期", /拆分|分割|一个文件/u],
    ["页码位置", /页码|序号|编号/u],
    ["复核人数", /复核|检查/u],
    ["动力", /电动|电力|燃油/u],
    ["失败处理", /失败|不成功/u],
    ["照明", /灯/u],
    ["对齐", /对齐|排整齐/u],
    ["频率", /^每/u],
    ["时长", /时长|分钟|小时|限定|上限|下限|最长|最短|秒|至少|最多|不超过/u],
    ["层次", /层|级|深度/u],
    ["比例", /宽高|比例|长宽/u],
    ["方向", /横版|竖版|宽大于高|高大于宽/u],
    ["格式", /格式|PNG|JPEG|存成/u],
    ["顺序", /FIFO|LIFO|先出|先年|先日|先月|YMD|DMY|MDY/u],
    ["保留期", /保留|保存|存.{1,4}(?:天|日|周|星期)/u],
    ["打印方式", /打印|印在纸/u],
    ["重量", /重量|低于|轻于|公斤|千克|斤/u],
    ["排序", /排序|排列/u],
    ["交通方式", /高铁|高速铁路|飞机|火车|地铁|公交车/u],
    ["座位", /座位|位子/u],
    ["版本号", /SemVer|编号/ui],
  ].filter(([, pattern]) => pattern.test(rest));
  if (!attributes.length) return;
  return aliases.flatMap((name) => [scope + name, ...attributes.map(([attr]) => scope + name + attr)]);
}

export function parseStructure(text) {
  const item = parts(text);
  if (!item) return;
  const { subject, aliases, scope, strength, rest } = item;
  function claim(attribute, value, extra = []) {
    // A document can have both a retention policy and a print policy. Use
    // attribute-specific names for collisions but also honor older topic bans.
    const topics = aliases.map((name) => scope + name + attribute);
    const titles = [...new Set([...topics, ...[...aliases, ...extra].map((name) => scope + name),
      ...aliases.map(name => name + attribute), ...extra])];
    return { subject, attribute, value, scope, strength, titles, topics, structured: true };
  }

  if (item.interval) return claim("频率", item.interval);
  if (["运动", "游泳", "跑步", "晨练"].includes(subject)) {
    const m = rest.match(/^(之前|前|之后|后|结束后?|完)(立刻|立即|马上)?(换衣服|更换衣物|更换身上穿的衣物|洗澡|沐浴|淋浴)$/u);
    if (m) {
      const action = m[3].startsWith("更换") ? "换衣服" : m[3] === "沐浴" ? "洗澡" : m[3];
      const phase = m[1].endsWith("前") ? "前" : "后";
      return claim("动作顺序", phase + (m[2] ? "立即" : "") + action, ["洗护习惯", subject + phase]);
    }
  }
  if (["到站", "到机场", "到酒店"].includes(subject) &&
      /^(?:之?后)?(?:先|第一件事是)(?:寄存(?:行李|箱包)|把(?:行李|箱包)交给寄放处)$/u.test(rest))
    return claim("动作顺序", "后先寄存行李", [subject === "到站" ? "车站" : subject.slice(1)]);
  if (["闹铃","铃声","下课铃","门铃"].includes(subject)) {
    const m=rest.match(/^响(?:起)?后(立刻|立即|马上)(起床|离开被窝|开灯|关灯|熄灯|开门)$/u);
    if(m)return claim("触发动作",({离开被窝:"起床",熄灯:"关灯"})[m[2]]??m[2]);
  }
  if (["页脚","页眉"].includes(subject)) {
    const m=rest.match(/^(居中|正中央|靠左|靠右|左侧|右侧)(?:放|印|显示|标出)(?:页码|(?:当前页|该页)的(?:序号|编号))$/u);
    if(m)return claim("页码位置",({正中央:"居中",左侧:"靠左",右侧:"靠右"})[m[1]]??m[1]);
  }
  if (["合并","上线","部署","提交代码","发版"].includes(subject)) {
    if (/^(?:接受|经过)(?:审核|审查)$/u.test(rest)) return claim("审核", "经过审核");
    const m=rest.match(/^之?(前|后)(必须|一定要|务必|尽量)?(?:有)?([0-9一二两三四五六七八九十]{1,3})(?:人|位人员)(?:复核|检查)$/u);
    if(m && integer(m[3]) && !strength){
      const result=claim("复核人数",m[1]+integer(m[3])+"人",["审阅"]);
      result.strength=strengthNames.get(m[2])??m[2]??"";
      return result;
    }
  }
  if (["租车","购车"].includes(subject) && strength) {
    const m=rest.match(/^(?:选)?(电动车|电力驱动的|燃油车|混合动力车)$/u);
    if(m)return claim("动力",m[1]==="电力驱动的"?"电动车":m[1],["座驾"]);
  }
  if (["打包", "测试", "编译", "校验", "同步"].includes(subject)) {
    const m = rest.match(/^(?:失败|不成功)(?:时|就)?(立即|马上)(终止|停下|停止|重试)$/u);
    if (m) return claim("失败处理", m[2] === "重试" ? "立即重试" : "立即停止", subject === "打包" ? ["构建"] : []);
  }
  if (["入睡", "起床", "出门", "回家"].includes(subject)) {
    const m = rest.match(/^之?(前|后)(熄灯|关灯|开灯|把灯打开|把灯关掉|打开灯|关掉灯)$/u);
    if (m) return claim("照明", m[1] + (m[2].includes("开") ? "开" : "关"), subject === "入睡" ? ["夜间照明"] : []);
  }
  if (["日期", "文件名日期", "生效日期", "截止日期"].includes(subject)) {
    const m = rest.match(/^(?:先([年月日])再([年月日])最后([年月日])|(?:按|遵循)(YMD|MDY|DMY)(?:的)?(?:次序|顺序))$/u);
    if (m && m[4]) return claim("顺序", m[4]);
    if (m && new Set(m.slice(1, 4)).size === 3)
      return claim("顺序", m.slice(1, 4).map(part => ({ 年: "Y", 月: "M", 日: "D" })[part]).join(""));
  }
  if (["正文", "图注", "标题", "脚注", "摘要"].includes(subject)) {
    const m = rest.match(/^(两端对齐|左对齐|右对齐|左右边界都排整齐|居中)$/u);
    if (m) return claim("对齐", m[1] === "左右边界都排整齐" ? "两端对齐" : m[1], ["排版"]);
  }
  if (["行号", "列号", "页码"].includes(subject)) {
    const m = rest.match(/^(?:从|以)(零|0|一|1)(?:开始|起算|开始编号)$/u);
    if (m) return claim("起始序号", /[零0]/u.test(m[1]) ? "0" : "1");
  }
  if (["演讲", "慢跑", "午睡", "午休", "晨练", "冥想", "休息", "会议", "小组会", "通话", "跑步", "散步", "练琴", "阅读"].includes(subject)) {
    if (/^(?:每次|单次)/u.test(rest)) {
      const perSession = duration(rest.slice(2).replace(/^(?:最少|不得少于)/u, "至少").replace(/^最长/u, "最多"));
      if (perSession) return claim("单次时长", perSession);
    }
    const value = duration(rest.replace(/^(?:的?(?:时长|时间))?(?:限定|定为|设为|为|是|设置为|设定为|设定成|设置成|设成)?/u, ""));
    if (value) return claim("时长", value, subject === "午睡" ? ["午休"] : []);
  }
  if (["目录", "导航", "菜单", "大纲"].includes(subject)) {
    const m = rest.match(/^(?:深度|层数)?(最多|至多|至少|上限[是为]|下限[是为]|不超过|不少于)([0-9一二两三四五六七八九十]{1,3})(层|级)$/u);
    if (m && integer(m[2])) return claim("层次", bound(m[1]) + integer(m[2]));
  }
  if (["头像", "封面", "缩略图", "海报", "照片", "屏幕截图", "设计稿"].includes(subject)) {
    if (/^的?(?:宽高相等|(?:长宽|宽高)比(?:设为|为)(?:一比一|1比1))$/u.test(rest)) return claim("比例", "正方形");
    const m = rest.match(/^(?:存成|采用|保存为|使用)(PNG|便携式网络图形|JPEG)(?:格式)?$/u);
    if (m) return claim("格式", m[1] === "JPEG" ? "JPEG" : "PNG");
  }
  if (["幻灯片", "手册", "报告", "海报", "宣传画", "文档", "讲义"].includes(subject)) {
    const m = rest.match(/^(?:(?:使用|采用)?(横版|竖版)|按(宽大于高|高大于宽)排布|(?:让)?(宽度大于高度|高度大于宽度))$/u);
    if (m) {
      const direction = m[1] ?? ((m[2] ?? m[3]).startsWith("宽") ? "横版" : "竖版");
      return claim("方向", direction, ["页面方向"]);
    }
  }
  if (["库存", "队列", "工单"].includes(subject)) {
    const m = rest.match(/^(?:按|依)(先进先出|后进先出|FIFO|LIFO)(?:规则)?(?:处理|管理)$/u);
    if (m) return claim("顺序", ["FIFO", "先进先出"].includes(m[1]) ? "FIFO" : "LIFO", subject === "库存" ? ["仓储"] : []);
  }

  if (subject.endsWith("日志")) {
    const split = rest.match(/^(?:按(日期|日|周|月)(?:拆分|分割)|每(天|周|月)(?:单独)?一个文件)$/u);
    if (split) {
      const unit = split[1] ?? split[2];
      return claim("拆分周期", ["日期", "天"].includes(unit) ? "日" : unit);
    }
  }
  if (subject.endsWith("日志") || ["备份", "文档", "合同"].includes(subject)) {
    const match = rest.match(/^(?:保留|保存|存)(至少|最多|不超过|不少于|至多)?([0-9一二两三四五六七八九十]{1,3})(天|日|周|星期)$/u);
    if (match) {
      const [, op, amount, unit] = match;
      const n = integer(amount);
      if (n) return claim("保留期", bound(op) + n * (["周", "星期"].includes(unit) ? 7 : 1) + "天");
    }
  }
  if (["报告", "讲义", "文档", "合同", "发票", "收据"].includes(subject)) {
    if (/^只印在纸(?:张)?的一侧$/u.test(rest)) return claim("打印方式", "单面", ["打印方式", "打印约定"]);
    const match = rest.match(/^(?:(单面|双面)打印|印在纸的(正反两面|单面))$/u);
    if (match) return claim("打印方式", match[1] ?? (match[2] === "单面" ? "单面" : "双面"), ["打印方式", "打印约定"]);
  }
  if (["包裹", "行李"].includes(subject)) {
    const match = rest.match(/^(?:重量)?(必须|一定要|最好|尽量)?(低于|轻于|少于|小于|不超过|至多|高于|重于|超过|大于|不低于|至少)([0-9一二两三四五六七八九十]{1,3})(公斤|千克|斤)$/u);
    if (match) {
      const [, modal, op, amount, unit] = match;
      const n = integer(amount);
      if (!n || (modal && strength)) return;
      const comparison = { 轻于: "低于", 少于: "低于", 小于: "低于", 至多: "不超过", 重于: "高于", 超过: "高于", 大于: "高于", 不低于: "至少" }[op] ?? op;
      const result = claim("重量", comparison + n + (unit === "千克" ? "公斤" : unit));
      if (modal) result.strength = strengthNames.get(modal) ?? modal;
      if (["低于", "不超过"].includes(comparison) && !result.strength.includes("禁止")) result.titles.push("重量上限");
      return result;
    }
  }
  if (["纸质书", "电子书", "书单", "期刊目录", "照片", "录像"].includes(subject)) {
    const match = rest.match(/^(?:按|依照?)(出版日期|出版的日子|面世的日子|出版时间|作者|作者姓氏|写作人家族名|书名|拍摄时间|拍摄时刻|相机按下快门的时间|大小)(升序|降序|由早到晚|由晚到早|从早到晚|从晚到早|从小到大|从大到小)?(?:排序|排列)$/u);
    if (match) {
      const key = ({ 出版的日子: "出版日期", 面世的日子: "出版日期", 拍摄时刻: "拍摄时间", 相机按下快门的时间: "拍摄时间", 写作人家族名: "作者姓氏" })[match[1]] ?? match[1];
      let order = match[2] ?? "";
      if (/早|晚/u.test(order) && !/日期|时间/u.test(key)) return;
      if (order.endsWith("到早") || order.endsWith("到小")) order = "降序";
      if (order.endsWith("到晚") || order.endsWith("到大")) order = "升序";
      return claim("排序", key + order, subject.endsWith("书") ? ["书籍"] : []);
    }
  }
  if (["出差", "旅行", "通勤"].includes(subject)) {
    const match = rest.match(/^(?:乘坐|坐|选)?(高铁|高速铁路|飞机|火车|地铁|公交车)$/u);
    if (match && strength) return claim("交通方式", match[1] === "高速铁路" ? "高铁" : match[1], subject === "出差" ? ["行程"] : []);
  }
  if (["订票", "订餐"].includes(subject)) {
    const match = rest.match(/^(?:选)?(靠窗|窗边|靠走道|靠过道)(?:的)?(?:座位|位子)$/u);
    if (match && strength) return claim("座位", ["靠窗", "窗边"].includes(match[1]) ? "靠窗" : "靠过道", strength === "优先" ? ["座位偏好"] : []);
  }
  if (subject === "发版" && /^(?:按(?:语义化规范|语义化版本规范|SemVer)编号|采用SemVer)$/u.test(rest))
    return claim("版本号", "SemVer", ["版本", "版本号"]);
}
