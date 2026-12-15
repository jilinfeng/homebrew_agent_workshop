import { openFrame } from "./memory-nli.js";
import { compatibleBounds, duration } from "./memory-quantity.js";
import { parsePhrase, phraseVetoes } from "./memory-phrases.js";
import { objectAliases, parseStructure } from "./memory-structure.js";
import { outputTemplate, possibleCopyOrder } from "./memory-templates.js";

// Closed, whole-statement comparisons for supporting an existing note. A name
// can veto a conflicting write. A name alone can never authorize one.
const language = ["回复语言", "语言", "回答语言", "交流语言"];
const style = ["回答风格", "回复风格", "答复风格", "篇幅"];
const temperature = ["天气预报", "气象播报", "温标"];
const distance = ["路程", "出行长度", "距离"];
const currency = ["消费", "花销", "开支"];
const timeouts = ["请求超时", "连接超时", "读取超时"].map((name) => [name]);
const families = [language, style, temperature, distance, currency, ...timeouts];

function normalizeSentence(raw) {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(/[。.!！]$/u, "")
    .replace(/^请记住,? *(?=以后|今后)/u, "")
    .replace(/^(以后|今后|请记住|长期),? */u, "$1")
    .replace(/^(以后|今后|请记住|长期)请(?=把|将)/u, "$1");
}

// Closed two-column preferences. Both the list's purpose and the order
// must be proved by the whole sentence. Never infer a missing qualifier.
const columnNames = new Map([
  ["几楼", "楼层"], ["在几楼", "楼层"], ["整套多少钱", "总价"],
  ["每平米价格", "单价"], ["房间布局", "户型"],
]);
function columnOrder(text) {
  const match = text.match(/^(?:补一条我的习惯, *)?(?:以后|今后|往后)(?:我的|我|列出|列|写)?(购房候选清单|买房备选|租房候选清单|租房备选|房源对比表)(?:时|里)?[,]? *(必须|尽量|默认)?先(?:列出|列|写|展示)([\p{Script=Han}]{2,8}), *(?:再|后)(?:列出|列|写|展示)([\p{Script=Han}]{2,8})$/u);
  if (!match) return;
  const names = match.slice(3).map(v => columnNames.get(v) ?? v);
  if (names[0] === names[1] || !names.every(v => /^(楼层|总价|单价|面积|户型|租金|朝向)$/u.test(v))) return;
  const aliases = [["购房候选清单", "买房备选"], ["租房候选清单", "租房备选"], ["房源对比表"]]
    .find(group => group.includes(match[1]));
  const topics = aliases.map(name => name + "字段顺序");
  return { structured: true, subject: aliases[0], attribute: "字段顺序", strength: match[2] ?? "", scope: "",
    value: names.join("、"), topics, titles: [...topics, ...aliases] };
}

// A complete output preference, including any value explicitly retired.
// null means a recognized assignment with unverified intent or qualifiers.
// Do not fall back to treating the 选 in 筛选 as the assignment verb.
const formats = ["表格", "列表", "分点列表", "项目符号列表", "Markdown", "CSV", "JSON"];
export function formatPreference(text) {
  const head = /^(?:(以后|今后|往后|长期|更正|请记住),? *)?(?:我的)?((?:购房|买房|租房|房源|客户|商品|订单|简历)筛选结果|(?:门店|销售|工作)?(?:日报|周报|月报))(?:请)?(默认使用|默认用|(?:再)?改(?:为|用|成|回))(.+)$/u.exec(text);
  if (!head) return;
  const [, intent, subject, action, rest] = head;
  const correction = !action.startsWith("默认");
  // A report may also specify its accounting period ("周报改用工作周统计").
  if (!formats.some(v => rest.startsWith(v))) return correction && subject.endsWith("筛选结果") ? null : undefined;
  const values = /^([^, ]+)(?:, *不再(?:使用|用) *([^, ]+))?$/u.exec(rest);
  if (!values || (correction && !intent) || (!correction && values[2])) return null;
  const [, value, retired] = values.map(v => v === "项目符号列表" ? "分点列表" : v);
  if (!formats.includes(value) || (retired && (!formats.includes(retired) || value === retired))) return null;
  const titles = [subject, "我的" + subject, "的" + subject];
  return { structured: true, subject, attribute: "展示格式", scope: "", strength: "", value,
    correction, retired, titles, names: [subject] };
}

export function parseClaim(raw) {
  if (!raw || raw.length > 160) return;
  const sentence = normalizeSentence(raw);
  const structured = outputTemplate(sentence) ?? formatPreference(sentence) ??
    parseStructure(sentence) ?? parsePhrase(sentence) ?? columnOrder(sentence);
  if (structured) return structured;
  const text = sentence.replace(/^(?:以后|今后|请记住|长期)?(?:默认)?/u, "");
  // The original six canonical forms encode a single unqualified preference
  // per family. Preserve their existing normalization of template defaults.
  function fixed(titles, attribute, value) {
    return { subject: titles[0], attribute, value, scope: "", strength: "", titles };
  }
  let m = text.match(/^(?:用|以|使用)(中文|汉语|英文|英语|简体中文|繁体中文)(?:回复|沟通|交流|回答)$/u);
  if (m) return fixed(language, "语言", { 汉语: "中文", 英语: "英文" }[m[1]] ?? m[1]);
  // Keep brevity, detail and ordering distinct, including weaker preferences.
  m = text.match(/^(?:回答风格偏好为|(?:回答|回复|答复)(?:保持|要)?)(简短|简洁|详细|先给结论)$/u);
  if (m) return fixed(style, "风格", m[1]);
  m = text.match(/^(?:天气预报|气象播报)(?:用|按|采用)(摄氏度|摄氏刻度|华氏度|华氏刻度)$/u);
  if (m) return fixed(temperature, "温标", m[1].slice(0, 2));
  m = text.match(/^(?:路程|出行长度)(?:统一)?(?:按|用|采用)(公里|千米|米|英里)(?:标注)?$/u);
  if (m) return fixed(distance, "长度单位", m[1] === "千米" ? "公里" : m[1]);
  m = text.match(/^(?:消费|花销)(?:统一)?(?:以|记成|按)(人民币|CNY|RMB|美元|USD)(?:计)?$/u);
  if (m) return fixed(currency, "币种", ["美元", "USD"].includes(m[1]) ? "USD" : "CNY");
  m = text.match(/^(请求超时|连接超时|读取超时)(?:时间)?(?:用|设为|设置为|设成|为)(.+)$/u);
  if (m) {
    const value = duration(m[2]);
    if (value) return fixed(timeouts.find(([name]) => name === m[1]), "时长", value);
  }
}

// A shared subject can have several attributes. On an incomplete or
// negative statement collect every possible veto, not just the first one.
function possibleTopics(raw) {
  if (!raw || raw.length > 160) return;
  const text = normalizeSentence(raw);
  const topics = new Set([...(phraseVetoes(text) ?? []), ...(objectAliases(text) ?? []),
    ...(openFrame(text)?.names ?? [])]);
  if (possibleCopyOrder(text)) topics.add("房源宣传稿内容顺序");
  if (topics.size) return [...topics];
}

export function aliasTitles(title, content, { barrier = false } = {}) {
  // A negation or qualifier may fall outside the grammar. Connect it only
  // for vetoes, never for positive evidence or unit conversion.
  const veto =
    /^(?:以后|今后|默认|请记住|长期)?(?:不要|不再|别|禁止|改为|改用)?(?:使用|用|以)?(?:简体中文|繁体中文|中文|汉语|英文|英语)(?:回复|沟通|交流|回答|$)/u;
  const subject = title.replace(/(?:不能|不再|禁止|不要|别|不得|设)$/u, "");
  const claim = parseClaim(content);
  const family =
    (barrier ? claim?.titles : claim?.topics) ??
    claim?.titles ??
    possibleTopics(content) ??
    families.find((names) => names.includes(title) || names.includes(subject)) ??
    (veto.test(content) ? language : null);
  // Related media need not be the same object. Treat overlapping layout
  // assignments as a potential duplicate only, never as proof of identity.
  if (claim?.attribute === "方向" && ["海报", "宣传画"].includes(claim.subject)) {
    const related = claim.subject === "海报" ? "宣传画" : "海报";
    return [...new Set([title, ...family, claim.scope + related + "方向"])];
  }
  if (!family) return [title];
  return family.includes(title) ? family : [title, ...family];
}

const fields = ["subject", "attribute", "scope", "strength", "value"];

export function compareClaims(a, b) {
  if (!a || !b || fields.some((field) => a[field] == null || b[field] == null)) return "unknown";
  return fields.find((field) => a[field] !== b[field]) ?? "equivalent";
}

export function supportsClaim(items, old, priorTitle) {
  const claim = parseClaim(old.content);
  return (
    claim &&
    (claim.titles.includes(old.title) || old.title === priorTitle) &&
    items.every(
      (m) =>
        m.explicit &&
        m.kind === old.kind &&
        (!m.title || claim.titles.includes(m.title)) &&
        compareClaims(parseClaim(m.text), claim) === "equivalent" &&
        compareClaims(parseClaim(m.content), claim) === "equivalent"
    )
  );
}

// Only an already proven, explicit reinforcement can coexist with a second
// automated note. Never select by similarity, recency or model confidence.
function consistentWeights(a, b) {
  const hard = a.strength === "必须" ? a : b;
  const soft = hard === a ? b : a;
  if (hard.strength !== "必须" || !["最好","尽量"].includes(soft.strength)) return false;
  const parse = value => /^(低于|不超过|高于|至少)([1-9]\d*)(公斤|斤)$/u.exec(value);
  const x = parse(hard.value), y = parse(soft.value);
  if (!x || !y || x[3] !== y[3] || x[1] !== y[1]) return false;
  // A softer target can be more ambitious, never relax a hard limit.
  return ["低于","不超过"].includes(x[1]) ? Number(y[2]) < Number(x[2]) : Number(y[2]) > Number(x[2]);
}

export function compatibleNeighbour(target, neighbour) {
  if (!neighbour.sourceRun || neighbour.locked || neighbour.expired || neighbour.stage === "archived" ||
      target.kind !== neighbour.kind || (neighbour.summary && neighbour.summary !== neighbour.content)) return false;
  const a = parseClaim(target.content);
  const b = parseClaim(neighbour.content);
  if (!a?.structured || !b?.structured || a.subject !== b.subject || a.attribute !== b.attribute ||
      a.scope !== b.scope || a.strength.includes("禁止") || b.strength.includes("禁止")) return false;
  // A hard and soft instruction agreeing on the exact same value are
  // compatible. Only the note whose modality matches the source gains a vote.
  if (a.strength !== b.strength)
    return (a.value === b.value && ([a.strength, b.strength].every(v => ["必须","尽量","最好"].includes(v)) ||
      ["必须","优先"].every(v => [a.strength,b.strength].includes(v)))) ||
      (a.attribute === "重量" && consistentWeights(a,b));
  if (["照明", "动作顺序", "复核人数"].includes(a.attribute)) return a.value[0] !== b.value[0];
  if (a.attribute === "输出流") return a.value.slice(0,2) !== b.value.slice(0,2);
  // An upper and a lower bound may both apply. Require a nonempty interval
  // in the same normalized unit. Two upper bounds remain ambiguous.
  return (/(?:时长|间隔|超时时间)$/u.test(a.attribute) || ["间隔时间", "层次", "保留期"].includes(a.attribute)) &&
    compatibleBounds(a.value,b.value);
}
