// Only for automatic context. Direct memory_search and organizer directory
// lookup must still be able to find the same notes by keyword.
const globalTitle =
  /^(?:默认)?(?:回复语言|回答语言|语言偏好|输出格式|回答风格|回复风格|答复风格|称呼|语言习惯|language|response style|format|output format)$/iu;
export const generalPreference = (item) => item.kind === "preference" && globalTitle.test(item.title.trim());

// Counted publications are data, not a request to write copy. Keep a second
// deliverable ("周报和推广文案各一份") even when the report comes first.
export function reportOnly(topic) {
  const text = topic.normalize("NFKC");
  if (!/日报|周报|月报|季报|年报|报表|统计|汇总|数量表/u.test(text) &&
      !(/简表/u.test(text) && /数据|数量|[\d零一二三四五六七八九十百两]+[套组位篇条份]/u.test(text))) return false;
  const remaining = text
    .replace(/(?:文案|宣传稿|推广稿|短稿)的?(?:发布|投放|新增|撰写)?(?:数量|次数|篇数|条数|总数|数|量|了?[\d零一二三四五六七八九十百两]+[篇条份])/gu, "")
    .replace(/(?:发布|投放|新增)(?:了?(?:多少|[\d零一二三四五六七八九十百两]+)[篇条份]|的)(?:房源)?(?:宣传|推广|营销)?(?:文案|短稿|稿)/gu, "");
  return !/文案|宣传稿|推广稿|短稿/u.test(remaining);
}

export function copyPreference(item) {
  return item.kind === "preference" && !generalPreference(item) &&
    /(?:推广|宣传|营销|广告|房源)(?:文案|短稿|稿)/u.test(item.title) &&
    !/日报|周报|月报|报表|统计|数量|发布量/u.test(item.title);
}

const knowledge = [
  /^(?:翻译 +|计算[0-9一二三四五六七八九十]|怎样理解)|(?:如何|怎样|怎么)(?:擦拭?|去渍|画一)|适合做什么运动/u,
  // Generic definitions, troubleshooting, maintenance cycles and tutorials.
  // Ownership and explicit policy questions are handled before this list.
  /^(?!.*(?:应该|必须|需要|的|格式|顺序|名称|单位|位置|配置|标准|版本|偏好|风格|材料|配件|类型)).{2,16}是什么[?？。]?$/u,
  /(?:故障|异常|乱码|出错|失效|磨损|磨平|破损|坏)(?:了)?(?:该|要)?(?:怎么|如何)(?:办|处理|修复)|(?:需要|应该)?多久(?:换|更换|清洗|维护|保养)一次/u,
  /(?:一般|通常)(?:放|存放|保存|安装)在哪|(?:怎么|如何|怎样)用.{1,15}(?:做|制作|创建|生成)|(?:哪个|哪种)更(?:有营养|好|健康|安全|实用)/u,
  /(?:如何|怎样|怎么)(?:打包|(?:读取|解析)(?:命令行)?参数|安装|解压)|(?:上的|里的).{1,4}怎么(?:打|钻|修)/u,
  // Definitions, origin, composition and common classifications.
  /^(?:介绍一下|科普|解释一下|解释什么是|什么是|何为|普通人|一般人|成年人)|换算(?:成|为)|等于多少|为什么|一般(?:怎么|如何|需要)/u,
  /(?:谁|哪(?:个|位|一年|年)[^，。？]{0,8})(?:最早|首先)?(?:发明|发现|提出|创造|设计)|(?:发明|发展)史|(?:由谁|何时)(?:发明|提出|创造)|(?:起源|源自|诞生)于/u,
  /有(?:什么|何|哪些)用(?:途)?[?？。]?$|(?:工作|基本|实现|运行)原理|(?:产区|种类|品种|成分|起源|原理|用途|区别|好处|危害|特点|功能|特征|历史)(?:有哪|是什么|是啥|在哪|是什么样)/u,
  /(?:分为|分成|有)(?:哪几种|几种|哪些(?:常见|常用|典型)|什么种类)|有哪些(?:不同的?|主要的?)?(?:种类|类型|款式|品种|形状|颜色|成分|分类|用途|功能|特点|特征|材料|风格|流派|优点|缺点|优劣|好处|坏处)/u,
  // How an object is made, works or is repaired, versus an assignment.
  /(?:怎样|如何|怎么).{1,40}的[?？。]?$|(?:怎样|如何|怎么)(?:辨别|区分|判断|鉴别|制作|制造|生产|装订|制成|形成|工作|运作|运转|发声|保养|养护|清洗|修理|维修|修复|更换|转换成|换算为|换[?？。]?$)/u,
  /(?:用什么|用哪些|由什么|由哪些|由哪种).{0,16}(?:制成|做成|构成|组成|制造|制作)|(?:能否|能不能|可以|能)(?:防|挡|阻挡|抵挡|承受|耐|吸收|隔|避免|保护|降低|提高|改善|引起|导致|产生|用来)/u,
  /有哪些.{1,6}(?:成分|类型|款式|种类|风格|流派|优点|缺点|特点|用途|功能)|(?:有什么|有哪些|有何).{0,8}(?:技巧|窍门|方法|原理|原因)|(?:是什么|什么|何种)原因/u,
  /(?:怎么|如何|怎样)(?:调节?|修|清洁|维护|校准|去除|解决)|(?:多久|多长时间|多频繁).{1,12}(?:比较好|合适|为宜)|(?:能|可以|能否).{0,12}(?:充电|发电|保温|降温|隔热|供电|照明|防水)吗/u,
  // Technique, troubleshooting and open-ended advice. Keep short value
  // requests such as “怎么排” or “按什么顺序” on the normal recall path.
  /(?:怎么|如何|怎样)(?:提高|改善|消毒|生成|分析|编译|设计|转成|排查|测量|计算|鉴定|拆卸|种植|清理|去掉)|(?:坏了|断了|掉了|丢了|不动了|松了|失灵了|损坏了)(?:该)?怎么办/u,
  /(?:怎样|如何|怎么|几[个只张次点天份]|多少|多长|多久).{0,12}(?:最合适|比较合适|比较好|为宜)|(?:能够?|可以).{0,8}(?:清洗|水洗|加热|重复使用|回收)吗/u,
  /(?:产区|用途|风格|成分|材料|类别|类型)(?:都)?有哪些|有哪些(?:主要|典型|常用|常见)(?:产区|特征|做法|用法)/u,
  // General effects and comparisons.
  /有(?:何|什么|哪些)(?:影响|作用|利弊|风险|好处|坏处|意义|优缺点)|(?:会|能|是否|如何|怎样)(?:对.+产生)?影响|(?:影响|作用|利弊|优缺点)(?:是|有)(?:什么|哪些)|会导致|有(?:什么|何|哪些)(?:区别|差异|不同)/u,
  /(?:常见|常用|一般|通常|典型).{0,18}(?:什么|哪些|哪几|分为|哪种|怎么|如何|哪里|哪儿|多大|多久|多少|几种|多长|多高)|(?:是干什么用的|有什么用处|是做什么的|是什么意思|是指什么|的定义|起什么作用)/u,
  /^(?:what (?:is|are)|why (?:do|does|is|are)|who invented|how (?:is|are) .{1,60} made)\b/iu,
];

export function impersonalQuestion(topic) {
  // "请帮我" is politeness, not ownership. Keep an explicit reference to
  // the user's past instructions even when they ask about their effects.
  const text = topic
    .trim()
    .replace(/^(?:请问|请)?(?:帮我|帮忙|告诉我|给我|我想知道|我想了解|我想问(?:一下)?)?[，, ]*/u, "");
  if (
    /我|咱|之前|上次|记得|偏好|习惯|约定|记忆|本项目|这个项目|当前项目|项目里|项目中|本库|团队|按原|以前|惯例|以后|今后|当初|定的|规定|默认|项目(?:规则|要求|配置|设置|约束)|上回|记住|原来|平时|要求|按.{0,8}(?:规则|配置|设置)|\b(?:my|our|we|previously|remember)\b/iu.test(
      text
    )
  )
    return false;
  // The preposition 为 and the interrogative 什么 straddle a word boundary.
  if (
    /(?:设定|设置|设|定|改|替换|导出|保存|另存|存|转换|输出|选择|选|显示|标记|命名|指定|统一)为什么/u.test(
      text
    )
  )
    return false;
  return knowledge.some((re) => re.test(text));
}

// Keep the longest explicit subjects at each mention. A separate mention
// still counts ("旅行箱和旅行"), even when the same word is nested elsewhere.
// A word filling a question slot ("头像使用什么照片") is secondary.
export function focusSubjects(rows, topic) {
  if (topic.length > 512) return rows;
  const text = topic.normalize("NFKC").toLowerCase();
  const spans = [];
  const titles = new Set(rows.filter(r => !r.veto).map(r => r.item.title.normalize("NFKC").toLowerCase()));
  for (const row of rows) {
    if (generalPreference(row.item)) continue;
    for (const name of new Set(row.subjects)) {
      const term = name.trim().normalize("NFKC").toLowerCase();
      if (term.length < 2) continue;
      for (let start = text.indexOf(term); start >= 0; start = text.indexOf(term, start + term.length)) {
        if (/^[a-z0-9_]/u.test(term) && /[a-z0-9_]/u.test(text[start - 1] ?? "")) continue;
        if (/[a-z0-9_]$/u.test(term) && /[a-z0-9_]/u.test(text[start + term.length] ?? "")) continue;
        spans.push({ row, start, end: start + term.length });
      }
    }
  }
  if (!spans.length) return rows;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const selected = new Set();
  let last, keep;
  for (const span of spans) {
    if (last && span.end <= last.end && (span.start !== last.start || span.end !== last.end)) continue;
    if (!last || last.start !== span.start) {
      const slot = /(?:什么|哪种|哪些|怎样的|什么样的)$/u.test(text.slice(0, span.start));
      keep = !slot || !selected.size;
    }
    // An abbreviated alias on an accessory can have the same span as the
    // complete subject. Prefer an exact title when one exists for this span.
    const term = text.slice(span.start, span.end);
    const title = span.row.item.title.normalize("NFKC").toLowerCase();
    if (keep && !(titles.has(term) && title !== term && title.startsWith(term))) selected.add(span.row);
    last = span;
  }
  return rows.filter((row) => selected.has(row) || generalPreference(row.item));
}
