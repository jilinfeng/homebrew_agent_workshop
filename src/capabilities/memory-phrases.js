import { duration, integer } from "./memory-quantity.js";

// A domain defines interchangeable noun phrases and a closed predicate. A
// topic match alone only vetoes competing writes. Never strip unknown words.
function lexicon(...groups) {
  return new Map(
    groups.flatMap((g) => {
      const names = g.split("|");
      return names.map((name) => [name, names]);
    })
  );
}

const formats = lexicon(
  "PNG|便携式网络图形",
  "JPEG|JPG",
  "SVG|可缩放矢量图形",
  "PDF|便携式文档格式",
  "CSV|逗号分隔值",
  "TSV|制表符分隔值",
  "ZIP",
  "JSON",
  "XML",
  "Markdown|MD",
  "WebP",
  "UTF-8|UTF8",
  "LF",
  "CRLF"
);
const formatNames = new Map([...formats].map(([k, [v]]) => [k.toLowerCase(), v]));

// Only normalize a full predicate in a known subject family. Preserve the
// modal, qualifiers, and distinctions such as "sugar" versus "white sugar".
const domains = [
  {
    subjects: lexicon("压缩包|打好的文件包", "安装盘", "安装包", "归档包", "交付物"),
    attribute: "使用说明",
    parse(rest) {
      if (/^(?:附上|附带|配有|包含)(?:使用指南|使用说明书|说明书)$/u.test(rest)) return "附带说明书";
    },
  },
  {
    subjects: lexicon("演示文稿|幻灯片", "教案", "教材", "手册", "讲义", "报告", "方案", "说明书"),
    attribute: "目录",
    parse(rest) {
      if (/^(?:附带|包含|附上|列出|列明|提供)(?:章节目录|章节索引|目录)$/u.test(rest)) return "包含目录";
    },
  },
  {
    subjects: lexicon("出差|商务旅行", "旅行", "郊游", "通勤", "徒步", "露营"),
    attribute: "随身物品",
    parse(rest) {
      const m = rest.match(/^(?:带上|带|携带|随身携带)(雨伞|伞|折叠伞|雨衣|水壶|手电筒|背包|毛巾)$/u);
      if (m) return m[1] === "伞" ? "雨伞" : m[1];
    },
  },
  {
    subjects: lexicon("衬衫|衬衣", "长裤", "上衣", "外套", "夹克", "围裙", "大衣", "背包"),
    attribute: "口袋",
    parse(rest) {
      if (/^(?:带有|有|配有|设有)(?:口袋|衣兜|衣袋)$/u.test(rest)) return "有口袋";
    },
  },
  {
    subjects: lexicon("租车|租用汽车", "购车", "住宿", "订票", "订房", "采购"),
    attribute: "开票",
    parse(rest) {
      if (/^(?:开票|开具发票|开发票)$/u.test(rest)) return "开具发票";
    },
  },
  {
    subjects: lexicon("购书|买书|购买图书|购入图书", "教材", "图书", "画册", "绘本", "词典"),
    attribute: "装帧",
    parse(rest) {
      const m = rest.match(/^(?:选用|选择|选|买|购买)?(精装本|硬皮本|平装本|精装版|平装版)$/u);
      if (m) return m[1].startsWith("平装") ? "平装" : "精装";
    },
  },
  {
    subjects: lexicon(
      "插图|配图",
      "封面",
      "图标",
      "图像|图片",
      "海报",
      "照片|相片",
      "缩略图",
      "头像|个人资料图",
      "屏幕截图|截屏|截图",
      "设计稿"
    ),
    attribute: "比例",
    parse(rest) {
      if (/^(?:保持|保留|维持)(?:原始|原有|原来)的?(?:比例|宽高比|长宽比)(?:不变)?$/u.test(rest))
        return "原比例";
    },
  },
  {
    subjects: lexicon(
      "会议纪要",
      "会议记录",
      "交接记录",
      "日报",
      "周报",
      "月报",
      "工作日志",
      "进度报告",
      "交接单",
      "待办清单"
    ),
    attribute: "事项",
    parse(rest) {
      const m = rest.match(
        /^(?:写明|列出|列明|记录|注明|标明)(待办|尚未完成|未完成|已完成|已经完成)的?(任务|事项|工作)$/u
      );
      if (m) return m[1].startsWith("已") ? "已完成" : "待办";
    },
  },
  {
    subjects: lexicon(
      "交换文件|用于传输的档案|用于交换的文件",
      "安装包",
      "备份|备份文件",
      "下载包",
      "归档包",
      "交付物"
    ),
    attribute: "校验信息",
    parse(rest) {
      if (/^(?:附上|携带|带|附带|包含)(?:校验和|checksum)$/u.test(rest)) return "校验和";
    },
  },
  {
    subjects: lexicon("牛奶|牛乳", "豆浆", "果汁", "咖啡", "红茶", "绿茶", "饮用水"),
    attribute: "饮用前处理",
    titles: ["饮品"],
    parse(rest) {
      const m = rest.match(/^(加热|弄热|冷藏|煮沸)(?:后|了再|后再)(?:喝|饮用)$/u);
      if (m) return m[1] === "弄热" ? "加热" : m[1];
    },
  },
  {
    subjects: lexicon(
      "插图|配图",
      "图标",
      "图表",
      "压缩包|打好的文件包",
      "归档包",
      "导出文件",
      "附件",
      "文档",
      "报告",
      "报表",
      "图像|图片",
      "设计稿",
      "屏幕截图|截屏|截图",
      "照片|相片",
      "头像|个人资料图",
      "海报",
      "封面",
      "缩略图",
      "配置文件",
      "数据文件",
      "行尾|每行末端",
      "源文件",
      "源代码|源码",
      "表格",
      "日志文件",
      "清单",
      "简历",
      "发票",
      "账单"
    ),
    attribute: "格式",
    titles: ["格式", "文件格式"],
    parse(rest) {
      const m = rest.match(
        /^(?:文件格式|格式)?(?:保存为|存为|存成|导出为|导出成|输出为|采用|使用|选用|用|设为|为)([a-zA-Z0-9\p{Script=Han}-]+?)(?:格式)?$/u
      );
      return m && formatNames.get(m[1].toLowerCase());
    },
  },
  {
    subjects: lexicon(
      "枕套|枕头套|包在枕头外的布罩",
      "床单",
      "被套",
      "毛巾",
      "浴巾",
      "衬衫|衬衣",
      "上衣",
      "外套",
      "袜子",
      "手套",
      "筷子|买筷|买筷子",
      "勺子|汤匙",
      "椅子|座椅",
      "桌子",
      "窗帘",
      "围巾",
      "杯子|水杯",
      "购物袋",
      "背包",
      "茶具"
    ),
    attribute: "材质",
    titles: ["材质"],
    parse(rest) {
      const m = rest.match(
        /^(?:材质|面料)?(?:使用|采用|选用|选|用|挑|买|为)(?:用)?(全棉|纯棉|百分之百棉纤维|竹制|竹材|竹子|实木|不锈钢|陶瓷|亚麻|真丝|羊毛|玻璃)(?:制作|做成)?(?:的)?$/u
      );
      if (m) return { 全棉: "纯棉", 百分之百棉纤维: "纯棉", 竹制: "竹材", 竹子: "竹材" }[m[1]] ?? m[1];
    },
  },
  {
    subjects: lexicon(
      "红茶|black tea",
      "绿茶|green tea",
      "乌龙茶",
      "咖啡|coffee",
      "拿铁",
      "美式咖啡",
      "豆浆",
      "牛奶",
      "奶茶",
      "果汁",
      "柠檬水",
      "可可"
    ),
    attribute: "配料",
    titles: ["饮品", "饮料"],
    parse(rest) {
      const m = rest.match(
        /^(不加|不放|免|省去|加|放|加入)(糖|冰|冰块|牛奶|牛乳|奶精|蜂蜜|盐|白糖|奶|柠檬)$/u
      );
      if (m)
        return (
          (["加", "放", "加入"].includes(m[1]) ? "加" : "不加") + ({ 冰块: "冰", 牛乳: "牛奶" }[m[2]] ?? m[2])
        );
    },
  },
  {
    subjects: lexicon(
      "工时|工作时长|耗费的工作时间",
      "耗时|耗用时间",
      "计时|记录时长",
      "会议时间",
      "时间戳",
      "运行时长",
      "考勤时间",
      "打卡时间",
      "时长"
    ),
    attribute: "精度",
    parse(rest) {
      const m = rest.match(
        /^(?:精确到|精确至|精度为|以)(小时|分钟|分|秒|毫秒|h|min|s|ms)(?:为最小计量单位|为最小单位)?$/u
      );
      if (m && rest.startsWith("以") === rest.endsWith("单位"))
        return { 分: "分钟", h: "小时", min: "分钟", s: "秒", ms: "毫秒" }[m[1]] ?? m[1];
    },
  },
  {
    subjects: lexicon("命令行程序|终端工具|命令行工具|CLI程序", "脚本", "测试程序", "编译器", "服务进程"),
    attribute: "输出流",
    parse(rest) {
      const m = rest
        .replace(/^正常结束/u, "成功")
        .match(
          /^(失败|出错|成功)(?:时)?(?:(?:把|将)(?:错误信息|报错信息|结果))?(?:输出到|写入|写)(标准错误流|标准输出流|stderr|stdout)$/u
        );
      if (!m || (rest.includes("信息") && m[1] === "成功") || (rest.includes("结果") && m[1] !== "成功"))
        return;
      return (
        (m[1] === "成功" ? "成功" : "失败") + (["标准错误流", "stderr"].includes(m[2]) ? "stderr" : "stdout")
      );
    },
  },
  {
    subjects: lexicon(
      "买书|购书|购入图书|购买图书",
      "买鞋|购鞋",
      "买衣服|购买衣服|添置服装|购买服装",
      "买菜|采购蔬菜",
      "买票|购票",
      "电影票|购买电影票|买电影票|去影院观影",
      "火车票|购买火车票",
      "机票|购买机票",
      "门票|购买门票"
    ),
    attribute: "购买渠道",
    titles: ["购买渠道"],
    parse(rest) {
      const m = rest.match(
        /^(?:去|选|在|通过)?(实体店|线下门店|实体门店|线上|网上|网络|线下|官网|官方网站)(?:买|购买|订票|购票)?$/u
      );
      if (m)
        return (
          { 线下门店: "实体店", 实体门店: "实体店", 网上: "线上", 网络: "线上", 官方网站: "官网" }[m[1]] ??
          m[1]
        );
    },
  },
  {
    subjects: lexicon(
      "常量名|常量名称|恒定值的标识符",
      "变量名|变量名称|程序中可变值的标识符|可变值的标识符",
      "类名|类名称",
      "函数名|函数名称",
      "表名",
      "列名",
      "文件名",
      "目录名",
      "字段名"
    ),
    attribute: "大小写",
    titles: ["代码风格", "命名"],
    parse(rest) {
      const m = rest.match(
        /^(?:全用|一律采用|全部使用|统一用|用|采用|使用)(大写字母|小写字母|全大写|全小写|uppercase|lowercase)$/u
      );
      if (m) return m[1].includes("大写") || m[1] === "uppercase" ? "大写" : "小写";
    },
  },
  {
    subjects: lexicon("按钮|按键控件", "卡片", "文本框|输入框", "对话框|弹窗", "图片", "边框"),
    attribute: "圆角",
    titles: ["设计"],
    parse(rest) {
      if (/^(?:四角都|的每个拐角均|四个角都)(?:要圆润|做成弧形|使用圆角|设为圆角)$/u.test(rest))
        return "四角";
    },
  },
  {
    subjects: lexicon("主干|主线|主分支|主干分支", "开发分支", "发布分支", "测试分支"),
    attribute: "提交策略",
    titles: ["分支"],
    parse(rest) {
      if (/^(?:直接|径直)(?:提交|递交)(?:改动|变更|代码)?$/u.test(rest)) return "直接提交";
    },
  },
];

// Generic headings apply only to their own subject class.
const headings = new Map([
  ["交换文件", ["数据交换"]],
  ["压缩包", ["归档"]],
  ["命令行程序", ["脚本"]],
  ...["枕套", "床单", "被套"].map((s) => [s, ["床品", "面料"]]),
  ...["筷子", "勺子", "杯子"].map((s) => [s, ["餐具"]]),
  ...["电影票", "火车票", "机票", "门票"].map((s) => [s, ["购票"]]),
]);

const modes = lexicon(
  "必须|务必|一定要|一定得",
  "优先|首选",
  "仅|只",
  "只能|只允许",
  "默认",
  "禁止|不允许|不得",
  "尽量|尽可能",
  "最好",
  "偏好",
  "统一"
);
export function phraseNames(name) {
  const groups = domains.flatMap(({ subjects }) => subjects.get(name) ?? []);
  return [...new Set(groups)];
}
const names = domains.flatMap((domain) => [...domain.subjects.keys()]).sort((a, b) => b.length - a.length);
const head = new RegExp(
  "^(本地|云端|线上|线下|国内|国际|月度|年度|工作日|周末|默认)?(" + names.join("|") + ")(.+)$",
  "iu"
);
const modal = new RegExp("^(" + [...modes.keys()].sort((a, b) => b.length - a.length).join("|") + ")", "u");

function parts(text) {
  let plain = text.replace(/^(?:以后|今后|长期|请记住)/u, "");
  const leadingBan = plain.startsWith("禁止在");
  if (leadingBan) plain = plain.slice(3);
  const disposal = plain.startsWith("把") || plain.startsWith("将");
  if (disposal) plain = plain.slice(1);
  const drink = !disposal && plain.startsWith("喝");
  if (drink) plain = plain.slice(1);
  const m = head.exec(plain);
  if (!m) return;
  const [, prefix = "", name, raw] = m;
  const scope = prefix === "默认" ? "" : prefix;
  return domains.flatMap((domain) => {
    const { subjects, attribute } = domain;
    const aliases = subjects.get(name) ?? subjects.get(name.toLowerCase());
    if (
      !aliases ||
      (disposal && attribute !== "饮用前处理") ||
      (leadingBan && attribute !== "提交策略") ||
      (drink && attribute !== "配料")
    )
      return [];
    let rest = raw;
    if (drink || attribute === "购买渠道") rest = rest.replace(/^时/u, "");
    if (attribute === "提交策略") rest = rest.replace(/^上/u, "");
    const word = modal.exec(rest)?.[1];
    const strength = leadingBan ? "禁止" : prefix === "默认" ? "默认" : word ? modes.get(word)[0] : "";
    if (word && !leadingBan && prefix !== "默认") rest = rest.slice(word.length);
    const topics = aliases.map((n) => scope + n + attribute);
    const titles = [
      ...new Set([
        ...topics,
        ...aliases.map((n) => scope + n),
        ...aliases.map((n) => n + attribute),
        ...(domain.titles ?? []),
        ...(attribute === "饮用前处理" && /^(?:加热|弄热)/u.test(rest) ? ["热饮"] : []),
        ...(headings.get(aliases[0]) ?? []),
      ]),
    ];
    return [
      {
        domain,
        rest,
        claim: { subject: aliases[0], scope, attribute, strength, topics, titles, structured: true },
      },
    ];
  });
}
// Allow a previously unseen name when both sentences spell it out exactly.
// Only the attribute, its units and the surrounding assignment syntax vary.
// Modifiers, conjunctions and negations cannot become part of the name.
const fieldAliases = lexicon(
  "等待时长|等待时间",
  "间隔时间|时间间隔",
  "保留时长|保留时间",
  "行距|行间距",
  "字号|字体大小"
);
function namedSetting(text) {
  const plain = text.replace(/^(?:以后|今后|请记住|长期)/u, "");
  const m = plain.match(
    /^(?:把|将)?([\p{Script=Han}a-zA-Z]{2,16}?)(?:的)?(文件格式|保存格式|导出格式|等待时长|等待时间|超时时间|间隔时间|时间间隔|刷新间隔|保留时长|保留时间|行间距|行距|字号|字体大小|宽度|高度|边距|缩进|重试间隔|采样间隔|轮询间隔|缓存时长|时长)(.*)$/u
  );
  if (
    !m ||
    /不|非|仅|只|必须|尽量|禁|默认|之前|之后|不要|改|和|或|别|请|若|每|把|将|设为|用|为|的/u.test(m[1])
  )
    return;
  const [, subject, field, rest] = m;
  // These three also have a legacy short form without 时间.
  if (field === "超时时间" && ["请求", "读取", "连接"].includes(subject)) return;
  const aliases = fieldAliases.get(field) ?? [field];
  const attribute = aliases[0];
  const topics = aliases.map((key) => subject + key);
  const titles = [...topics, subject, ...aliases.map((key) => subject + "的" + key)];
  const data = { subject, attribute, topics, titles, names: [subject], structured: true, scope: "" };
  const setting = rest.match(
    /^(必须|务必|一定要|默认|尽量|最好)?(?:设置为|设为|定为|为|使用|采用|用|设成|设置成|设定为|设定成|是|取|(?=至少|至多|最多|不少于|不低于|不超过|上限|下限))(.+)$/u
  );
  if (!setting) return data;
  const strength = modes.get(setting[1])?.[0] ?? "";
  const raw = setting[2];
  let value;
  if (field.endsWith("格式")) value = formatNames.get(raw.toLowerCase());
  else if (["行距", "字号", "宽度", "高度", "边距", "缩进"].includes(attribute)) {
    const size = raw.match(/^([0-9一二两三四五六七八九十]{1,3}) *(像素|px|磅|pt|字符|空格)$/u);
    if (size && integer(size[1])) value = integer(size[1]) + ({ 像素: "px", 磅: "pt" }[size[2]] ?? size[2]);
  } else value = duration(raw);
  return { ...data, strength, value };
}

export function parsePhrase(text) {
  const named = namedSetting(text);
  if (named?.value != null) return named;
  for (const { domain, rest, claim } of parts(text) ?? []) {
    // A selection modal may take a material directly ("首选羊毛").
    const value =
      domain.parse(rest) ??
      (claim.attribute === "材质" && ["优先", "偏好"].includes(claim.strength)
        ? domain.parse("选" + rest)
        : undefined);
    if (!value) continue;
    if (claim.attribute === "提交策略" && claim.strength !== "禁止") continue;
    // Preserve the universal quantifier whether it was parsed as a modal
    // or as part of the casing verb. "Default" and "prefer" remain distinct.
    if (claim.attribute === "大小写" && !claim.strength && /^(?:全用|全部使用|一律采用)/u.test(rest))
      claim.strength = "统一";
    return { ...claim, value };
  }
}
export function phraseVetoes(text) {
  const plain = text.replace(/^(?:以后|今后|请记住|长期)?(?:不要|别|不再|请勿)/u, "");
  const named = namedSetting(plain);
  if (named) return named.topics;
  const topics = parts(plain)?.flatMap(({ domain, rest, claim }) => {
    if (/^[0-9]/u.test(rest)) return [];
    if (
      domain.attribute === "格式" &&
      !/格式|保存为|存成|存为|导出|输出|png|jpeg|jpg|zip|svg|pdf|csv|tsv|json|xml|markdown|webp|utf-?8|lf/iu.test(
        rest
      )
    )
      return [];
    return claim.topics;
  });
  return topics?.length ? topics : undefined;
}
