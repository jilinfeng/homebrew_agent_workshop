// Whole output templates only. The surface text stays in the note, while
// comparisons use the subject, field, condition, modality and exact value.
function template(subject, attribute, scope, modal, value, names) {
  const title = subject + attribute;
  const strength = modal === "一定要" ? "必须" : modal ?? "";
  return { structured: true, subject, attribute, scope, strength, value,
    names, topics: [title], titles: [title, subject] };
}

const copyNames = ["房源宣传稿", "房源推广稿", "房源推广文案", "房源推广", "房子推广"];
function copyOrder(text) {
  const match = /^(?:以后|今后|往后),? *(?:(?:我的|我?写|撰写)?(?:房源宣传稿|房源推广稿|房源推广文案)|我?做(?:房源|房子)推广)(?:时)?,? *(?:我习惯)?(必须|一定要|尽量|默认)?(.+)$/u.exec(text);
  if (!match) return;
  const [, strength, order] = match;
  const content = /^(?:先(?:写|交|给)(?:正文|文案)|(?:文案|正文)放(?:在)?前面), *(?:(?:最后|末尾)再?|再)(?:列|给|写|说)(?:配图建议|配图思路|适合搭配哪些照片)$/u;
  if (!content.test(order)) return;
  const claim = template("房源宣传稿", "内容顺序", "", strength, "正文、配图建议", copyNames);
  // The original extractor kept the entire predicate in this legacy title.
  claim.titles.push("的房源宣传稿先写正文,最后列配图建议");
  return claim;
}

// An unverified order may veto a duplicate ADD. It is never evidence for
// REINFORCE, even if the model considers photos and videos interchangeable.
export function possibleCopyOrder(text) {
  return copyNames.some(name => text.includes(name)) && /正文|文案/u.test(text) &&
    /配图|照片|视频/u.test(text) && /先|前面|末尾|最后/u.test(text);
}

function fixedLabel(text) {
  const card = /^(?:以后|今后|往后)?我的(租房|买房|购房)推荐卡(?:里|中), *装修(?:情况)?(?:未知|不明确|未提供)时,? *(必须|一定要|尽量)?(?:写|标|标注)「(等租客确认|待业主核实|尚待核实|待确认|待核实)」$/u.exec(text);
  if (card) {
    const rent = card[1] === "租房";
    return template(rent ? "租房推荐卡" : "买房推荐卡", "装修标记", "装修未知",
      card[2], card[3], rent ? ["租房"] : ["买房", "购房"]);
  }
  const terrace = /^(?:以后|今后|往后)(?:我的|我做|写)(?:带)?露台(?:的)?(?:房源摘要|房子简介)(?:里|中)?, *(?:露台使用权(?:不明确|未知)|没说清谁能用这块地方)时,? *(必须|一定要|尽量)(?:写|标|标注)「(使用权待核|使用权待确认)」$/u.exec(text);
  if (terrace) return template("露台房源摘要", "使用权标记", "露台使用权未知",
    terrace[1], terrace[2], ["露台房源摘要", "露台"]);
}

export function outputTemplate(text) {
  return text.endsWith("」") ? fixedLabel(text) : copyOrder(text);
}

export const projectTagTitle = "出租需求卡内部代号";

// Classify each named card separately. A known finish on one listing must
// not suppress a missing-field label on the other.
function needsFinish(topic, names) {
  if (!topic.includes("推荐卡") || !names.some(name => topic.includes(name))) return false;
  const parts = topic.split(/(?=买房|购房|租房)/u);
  const relevant = /租房/u.test(topic) && /购房|买房/u.test(topic) && !/(?:均|都)(?:为|是|未|没|已|精装|简装|毛坯)/u.test(topic)
    ? parts.filter(part => names.some(name => part.startsWith(name))).join("。") : topic;
  const missing = /装修(?:情况)?(?:未知|不明确|没给|未|不详|待)|(?:没给|未说明|未提供)装修/u;
  return missing.test(relevant) || !/精装|简装|毛坯|豪装|中装|装修(?:情况)?(?:已知|已确定|明确|已确认)/u.test(relevant);
}

export function templateApplies(claim, topic) {
  if (claim?.attribute === "内容顺序" && claim.subject === "房源宣传稿")
    return /宣传稿|推广|文案|配图|宣传文|广告稿/u.test(topic);
  if (claim?.attribute === "装修标记") return needsFinish(topic, claim.names);
  if (claim?.attribute === "使用权标记") {
    if (!/摘要|简介|房源介绍/u.test(topic) || !topic.includes("露台")) return false;
    const positive = topic.replace(/(?:没有|没|无|不带|不含)露台/gu, "");
    if (positive !== topic && !/(?:有|带|含)露台/u.test(positive)) return false;
    const known = /(?:使用权|使用约定)(?:已经|已)?(?:明确|确定|归|属于)|露台(?:归|属于)/u;
    return !known.test(positive) || /使用(?:权|约定)(?:未|不明确|没)/u.test(positive);
  }
  return true;
}
