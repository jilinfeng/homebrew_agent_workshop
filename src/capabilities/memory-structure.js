// Closed predicates only. Unknown modifiers, multiple predicates and incomplete
// sentences must not acquire a positive interpretation from a matching noun.
const objects = [
  ["备份", "备份文件"], ["日志"], ["操作日志", "操作记录"], ["访问日志"], ["审计日志"],
  ["报告"], ["讲义"], ["合同", "合约"], ["文档"], ["发票"], ["收据"],
  ["包裹"], ["行李"], ["书单", "图书清单"], ["期刊目录"], ["照片", "相片"], ["录像"],
  ["出差", "商务旅行"], ["旅行"], ["通勤"], ["发版", "发布"], ["订票", "买票"], ["订餐"],
];
const names = new Map(objects.flatMap((group) => group.map((name) => [name, group])));
const subjects = [...names.keys()].sort((a, b) => b.length - a.length).join("|");
const head = new RegExp(
  "^(本地|云端|离线|线上|国内|国际|长途|月度|年度|旅行)?(" + subjects +
  ")(必须|一定要|一定得|务必|尽量|最好|默认|优先|首选|只能|禁止|不得)?(.+)$", "u"
);
const strengthNames = new Map([
  ["一定要", "必须"], ["一定得", "必须"], ["务必", "必须"], ["首选", "优先"], ["不得", "禁止"],
]);

function integer(text) {
  if (/^[1-9][0-9]?$/u.test(text)) return Number(text);
  if (text === "两") return 2;
  if (!/^(?:[一二三四五六七八九]?十)?[一二三四五六七八九]?$/u.test(text) || !text) return;
  const digit = (ch) => "零一二三四五六七八九".indexOf(ch);
  if (!text.includes("十")) return digit(text);
  const [tens, units] = text.split("十");
  return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0);
}

function parts(text) {
  const plain = text.replace(/^(?:以后|今后|请记住|长期)/u, "");
  const prefix = plain.startsWith("默认") ? "默认" : "";
  const match = head.exec(plain.slice(prefix.length));
  if (!match) return;
  const [, scope = "", name, modal = "", rest] = match;
  const aliases = names.get(name);
  return { aliases, subject: aliases[0], scope, strength: prefix + (strengthNames.get(modal) ?? modal), rest };
}

// A leading object can veto a conflicting vote even if the rest is negated
// or compound. This fallback is never used to prove equivalence.
export function objectAliases(text) {
  if (!text || text.length > 160) return;
  const item = parts(text.normalize("NFKC").trim().replace(/^(以后|今后)?(?:不要|禁止|不再|别)/u, ""));
  if (!item) return;
  const { aliases, scope, rest } = item;
  const attributes = [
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
    const titles = [...topics, ...[...aliases, ...extra].map((name) => scope + name)];
    return { subject, attribute, value, scope, strength, titles, topics, structured: true };
  }

  if (["备份", "日志", "操作日志", "访问日志", "审计日志", "文档", "合同"].includes(subject)) {
    const match = rest.match(/^(?:保留|保存|存)(至少|最多|不超过)?([0-9一二两三四五六七八九十]{1,3})(天|日|周|星期)$/u);
    if (match) {
      const [, bound = "", amount, unit] = match;
      const n = integer(amount);
      if (n) return claim("保留期", bound + n * (["周", "星期"].includes(unit) ? 7 : 1) + "天");
    }
  }
  if (["报告", "讲义", "文档", "合同", "发票", "收据"].includes(subject)) {
    const match = rest.match(/^(?:(单面|双面)打印|印在纸的(正反两面|单面))$/u);
    if (match) return claim("打印方式", match[1] ?? (match[2] === "单面" ? "单面" : "双面"));
  }
  if (["包裹", "行李"].includes(subject)) {
    const match = rest.match(/^(?:重量)?(必须|一定要|最好|尽量)?(低于|轻于|不超过|高于|重于|至少)([0-9一二两三四五六七八九十]{1,3})(公斤|千克|斤)$/u);
    if (match) {
      const [, modal, op, amount, unit] = match;
      const n = integer(amount);
      if (!n || (modal && strength)) return;
      const comparison = { 轻于: "低于", 重于: "高于" }[op] ?? op;
      const result = claim("重量", comparison + n + (unit === "千克" ? "公斤" : unit));
      if (modal) result.strength = strengthNames.get(modal) ?? modal;
      return result;
    }
  }
  if (["书单", "期刊目录", "照片", "录像"].includes(subject)) {
    const match = rest.match(/^(?:按|依)(出版日期|出版时间|作者|拍摄时间|拍摄时刻|大小)(升序|降序)?(?:排序|排列)$/u);
    if (match) return claim("排序", (match[1] === "拍摄时刻" ? "拍摄时间" : match[1]) + (match[2] ?? ""));
  }
  if (["出差", "旅行", "通勤"].includes(subject)) {
    const match = rest.match(/^(?:乘坐|坐|选)?(高铁|高速铁路|飞机|火车|地铁|公交车)$/u);
    if (match && strength) return claim("交通方式", match[1] === "高速铁路" ? "高铁" : match[1], subject === "出差" ? ["行程"] : []);
  }
  if (["订票", "订餐"].includes(subject)) {
    const match = rest.match(/^(?:选)?(靠窗|窗边|靠走道|靠过道)(?:的)?(?:座位|位子)$/u);
    if (match && strength) return claim("座位", ["靠窗", "窗边"].includes(match[1]) ? "靠窗" : "靠过道");
  }
  if (subject === "发版" && /^(?:按(?:语义化规范|语义化版本规范|SemVer)编号|采用SemVer)$/u.test(rest))
    return claim("版本号", "SemVer", ["版本"]);
}
