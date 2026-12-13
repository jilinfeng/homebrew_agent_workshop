// Closed, whole-statement comparisons for supporting an existing note. A name
// can veto a conflicting write. A name alone can never authorize one.
const language = ["回复语言", "语言", "回答语言", "交流语言"];
const style = ["回答风格", "回复风格", "答复风格", "篇幅"];
const temperature = ["天气预报", "气象播报", "温标"];
const distance = ["路程", "出行长度", "距离"];
const currency = ["消费", "花销", "开支"];
const timeouts = ["请求超时", "连接超时", "读取超时"].map((name) => [name]);
const families = [language, style, temperature, distance, currency, ...timeouts];

export function parseClaim(raw) {
  if (!raw || raw.length > 160) return;
  const text = raw
    .normalize("NFKC")
    .trim()
    .replace(/[。.!！]$/u, "")
    .replace(/^(?:以后|今后|请记住|长期)?(?:默认)?/u, "");
  let m = text.match(/^(?:用|以|使用)(中文|汉语|英文|英语|简体中文|繁体中文)(?:回复|沟通|交流|回答)$/u);
  if (m) return { titles: language, value: { 汉语: "中文", 英语: "英文" }[m[1]] ?? m[1] };
  // Keep brevity, detail and ordering distinct, including weaker preferences.
  m = text.match(/^(?:回答风格偏好为|(?:回答|回复|答复)(?:保持|要)?)(简短|简洁|详细|先给结论)$/u);
  if (m) return { titles: style, value: m[1] };
  m = text.match(/^(?:天气预报|气象播报)(?:用|按|采用)(摄氏度|摄氏刻度|华氏度|华氏刻度)$/u);
  if (m) return { titles: temperature, value: m[1].slice(0, 2) };
  m = text.match(/^(?:路程|出行长度)(?:统一)?(?:按|用|采用)(公里|千米|米|英里)(?:标注)?$/u);
  if (m) return { titles: distance, value: m[1] === "千米" ? "公里" : m[1] };
  m = text.match(/^(?:消费|花销)(?:统一)?(?:以|记成|按)(人民币|CNY|RMB|美元|USD)(?:计)?$/u);
  if (m) return { titles: currency, value: ["美元", "USD"].includes(m[1]) ? "USD" : "CNY" };
  m = text.match(/^(请求超时|连接超时|读取超时)(?:用|设为|为)([1-9][0-9]?)(分钟|秒)$/u);
  if (m) return { titles: timeouts.find(([name]) => name === m[1]), value: Number(m[2]) * (m[3] === "分钟" ? 60 : 1) };
}

export function aliasTitles(title, content) {
  // A negation or qualifier may fall outside the grammar. Connect it only
  // for vetoes, never for positive evidence or unit conversion.
  const veto =
    /^(?:以后|今后|默认|请记住|长期)?(?:不要|不再|别|禁止|改为|改用)?(?:使用|用|以)?(?:简体中文|繁体中文|中文|汉语|英文|英语)(?:回复|沟通|交流|回答|$)/u;
  const subject = title.replace(/(?:不能|不再|禁止|不要|别|不得|设)$/u, "");
  const family =
    parseClaim(content)?.titles ??
    families.find((names) => names.includes(title) || names.includes(subject)) ??
    (veto.test(content) ? language : null);
  if (!family) return [title];
  return family.includes(title) ? family : [title, ...family];
}

export function sameVerifiedClaim(left, right) {
  const a = parseClaim(left),
    b = parseClaim(right);
  return !!a && a.titles === b?.titles && a.value === b.value;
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
        sameVerifiedClaim(m.text, old.content) &&
        sameVerifiedClaim(m.content, old.content)
    )
  );
}
