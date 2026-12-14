import { locateParts, statement as normalize, termRelation, spanNames } from "./memory-spans.js";
import { hasCredential } from "./memory-extraction.js";
import { structureNames } from "./memory-structure.js";
import { phraseNames } from "./memory-phrases.js";
import { localScores } from "./memory-socket.js";

// Keep the subject and modality outside the learned decision. Only the
// predicate can vary freely. Never try to infer a missing subject or modal.
const frame =
  /^([\p{Script=Han}]{2,16}?)(必须|务必|一定要|一定得|优先|首选|尽量|最好|默认|偏好|需要|应当)([\p{Script=Han}]{2,32})$/u;
// Without a modal require an explicit verb boundary on BOTH sides.
// The verb remains in the text scored by the model.
const plainFrame =
  /^([\p{Script=Han}]{2,16}?)()((?:保留|保存|记录|记下|标注|注明|写明|写上|标明|列出|列明|附上|附带|包含|加入|添加|搭配|配上|放在|存放|放入|收进|收纳|装入|保持|维持|选用|采用|使用|进行|选择|选取|整理|清理|清洗|洗净|清洁|提供|包括|带上|带有|携带)[\p{Script=Han}]{2,30})$/u;
const strength = (word) =>
  ({ 尽可能: "尽量", 只允许: "只能", 务必: "必须", 一定要: "必须", 一定得: "必须", 首选: "优先" })[word] ??
  word;

// A high entailment score cannot resolve negation, numeric bounds,
// conjunctions, changed conditions, direction, exceptions or corrections.
const disqualifiers = [
  /不|无|非|未|否|禁止|禁用|别|勿|免|拒绝|排除|避免|停止|取消|去掉|移除|撤销|关闭/u,
  /减少|增加|高于|低于|多于|少于|超过|小于|大于|大约|约为|至少|至多|最多|最少|[零一二两三四五六七八九十百千万半]/u,
  /仅|只|除|若|如果|当|时候|期间|工作时|周内|有空|白天|夜间|清晨|晚上|早晨|夏季|冬季|秋季|春季|周末|工作日|每/u,
  /国内|国际|本地|云端|线上|线下|限于|针对|对于|适用|临时|平时|通常|偶尔|有时|可能|建议|可以|允许/u,
  /必须|务必|尽量|最好|默认|优先|首选|偏好|需要|应当|应该|要|应|得|尽可能|或|和|且|并|同时|另外|再/u,
  /改为|改成|改用|更正|换成|前|后|左|右|内部|外部|外侧|内侧|顶部|底部|上方|下方|升序|降序|色/u,
];

export function openFrame(text) {
  if (!text || text.length > 160 || hasCredential(text)) return;
  const sentence = normalize(text);
  // Questions can contain an obligation or a verb without asserting a
  // value. Leave them to subject-based recall and never offer them as votes.
  if (
    /什么|哪|怎样|怎么|如何|何时|为何|是否|多少|多久|多长|多大|多高|多宽|多重|几时|几天|几次|几年|几周|几月|几个|几份|几分|谁|[吗呢]$/u.test(
      sentence,
    )
  )
    return;
  const match = frame.exec(sentence) ?? plainFrame.exec(sentence);
  if (!match) return;
  // Screen whole words before single-character vetoes. A noun such as
  // 摘要 does not express an obligation. Keep the actual words in both
  // model inputs and compare time qualifiers separately below.
  const screen = (s) => s.replace(/便当|摘要|概要|提要|要点|主要|重要|当天|当日/gu, "词");
  const subject = screen(match[1]),
    action = screen(match[3]);
  if (disqualifiers.some((re) => re.test(subject) || re.test(action))) return;
  const [, name, modal, predicate] = match;
  const names = new Set([name, ...(structureNames(name) ?? []), ...phraseNames(name)]);
  return { sentence, name, names, modal: strength(modal), predicate };
}

// Shared by automatic recall, directory packing and final verification.
// Matching anchors supply a candidate only. They never prove equivalence.
// Preserve the event attached to a date or required action. Entailment
// alone can confuse opposite steps involving the same object.
const qualifierAliases = new Map([
  ["当日", "当天"],
  ["返还", "归还"],
  ["送回", "归还"],
  ["交还", "归还"],
  ["抵达", "到达"],
  ["启程", "出发"],
  ["领用", "领取"],
]);
function qualifiers(predicate) {
  return (
    predicate
      .replace(/截止日期|最后期限/gu, "期限")
      .match(
        /向东|向西|向南|向北|向外|向内|里面|外面|上面|下面|上层|下层|开始|结束|先|最后|当天|当日|次日|昨日|本周|下周|本月|上月|下月|主要|重要|借出|借入|借走|归还|返还|送回|交还|领取|领用|退回|寄出|发出|收件|发货|收货|签收|出发|启程|到达|抵达|入库|出库|转入|转出|开启|关停|生效|失效|入住|退房|入场|离场/gu,
      ) ?? []
  )
    .map((word) => qualifierAliases.get(word) ?? word)
    .join("|");
}
export function frameMatch(left, right) {
  if (!left || !right) return 0;
  if (!left.names.has(right.name) || !right.names.has(left.name)) return -1;
  return left.modal === right.modal && qualifiers(left.predicate) === qualifiers(right.predicate) ? 1 : -1;
}

// Keep unscoped, read-only and ambiguous neighbours as vetoes. Only
// separate two explicit mutually exclusive scopes on the same subject.
const exclusiveScopes = [
  ["线上", "线下"],
  ["室内", "室外"],
  ["国内", "国际"],
  ["本地", "云端"],
];
export function competingNote(note, target, names) {
  if (note.id === target.id || !names.some((n) => note.title.includes(n) || note.content.includes(n)))
    return false;
  if (!note.sourceRun || note.locked || (note.summary && note.summary !== note.content)) return true;
  const a = locateParts(target.content),
    b = locateParts(note.content);
  if (!a?.[0] || !b?.[0] || a[1] !== b[1] || target.title !== a[0] + a[1] || note.title !== b[0] + b[1])
    return true;
  if (!slotFrame(a) || !slotFrame(b)) return true;
  return a[0] === b[0] || !exclusiveScopes.some((pair) => pair.includes(a[0]) && pair.includes(b[0]));
}

// Evidence is an ordered partition, never a model-authored paraphrase.
// Every character (except the durable prefix) must come from the bound note
// or source. The five fields are condition, subject, modality, attribute, value.
export function groundedSlots(slots, old, item) {
  if (!Array.isArray(slots) || slots.length !== 2) return false;
  return slots.every(
    (fields, i) =>
      Array.isArray(fields) &&
      fields.length === 5 &&
      fields.every((part) => typeof part === "string") &&
      fields[1] &&
      fields[4] &&
      fields.join("") === normalize(i ? item.text : old.content),
  );
}

const scopes = new Set([
  "",
  "工作日",
  "周末",
  "线上",
  "线下",
  "国内",
  "国际",
  "室内",
  "室外",
  "本地",
  "云端",
]);
const modes = new Set(["", "必须", "尽量", "最好", "优先", "只能", "偏好", "需要", "默认", "应当"]);
const unsafePart =
  /省略|略去|忽略|舍弃|跳过|抹去|移除|室内|室外|室温|平日|节假日|每天|每晚|本月|本周|上月|下月|早上|下午|早晚|季节|早间|晚间|早于|晚于|部分|所有|全部|任何|稍微|偶尔|一般|特殊|附加|额外|至少|强制|尽量|限|改|换成|先|再|以及|除外|以外|同时|只有|才|若|则|时$|[吗呢]$|什么|哪|多久|怎么|如何|多少|是否|谁/u;

function slotFrame([scope, name, word, attribute, value]) {
  const modal = strength(word);
  const predicate = attribute + value;
  if (
    !scopes.has(scope) ||
    !modes.has(modal) ||
    !/^[\p{Script=Han}]{2,16}$/u.test(name) ||
    !/^[\p{Script=Han}]{2,32}$/u.test(predicate) ||
    value.length < 2 ||
    attribute.length > 10 ||
    (!modal && !attribute)
  )
    return;
  // Don't let a fabricated slot boundary split a negation or qualifier.
  const mask = (part) =>
    part.replace(/纪要|担当者|摘要|概要|便当|要点|主要|重要|当天|当日|截止日期|最后期限|停顿|暂停处/gu, "词");
  const rest = mask(name) + mask(predicate);
  if (
    /[增减换禁删撤停拒]|移出|减去|扣除|退订|去掉|打开|关上|闭合|停用|启用|取消|推迟|延迟|提前|去除|保密|替代|替换|大小|左右|输入|输出|上升|下降|成功|失败/u.test(
      rest,
    )
  )
    return;
  if (unsafePart.test(rest) || disqualifiers.some((re) => re.test(rest))) return;
  const names = new Set([name, ...(structureNames(name) ?? []), ...phraseNames(name)]);
  return {
    scope,
    name,
    names: new Set([...names, ...spanNames(name)]),
    modal,
    attribute,
    value,
    predicate,
    sentence: scope + name + modal + predicate,
  };
}

function slotPair(slots, old) {
  const [a, b] = slots.map(slotFrame);
  if (
    !a ||
    !b ||
    a.scope !== b.scope ||
    a.modal !== b.modal ||
    (old.title !== a.scope + a.name && old.title !== a.name) ||
    qualifiers(a.sentence) !== qualifiers(b.sentence) ||
    qualifiers(a.predicate) !== qualifiers(b.predicate)
  )
    return;
  // Keep the original subject boundary when an independent parser knows it.
  for (const [i, f] of [a, b].entries()) {
    const parsed = openFrame(slots[i].slice(1).join(""));
    if (parsed && (parsed.name !== f.name || parsed.modal !== f.modal)) return;
  }
  const known = a.names.has(b.name) && b.names.has(a.name);
  if (!known && termRelation(a.name, b.name) !== "unknown") return;
  const pairs = [
    [a.sentence, b.sentence],
    [a.predicate, b.predicate],
  ];
  const thresholds = [0.995, 0.97];
  if (!known) {
    // A known object must not be silently reclassified as another. For
    // unknown objects compare subjects in isolation from the shared value.
    // Identical requirements on two different items often entail each
    // other even in isolation. A shared value cannot identify the item.
    if (a.names.size > 1 || b.names.size > 1 || a.value === b.value || a.predicate === b.predicate) return;
    pairs.push([a.name, b.name]);
    thresholds.push(0.99);
  }
  if (a.value !== b.value && (a.attribute || b.attribute)) {
    if (a.value.includes(b.value) || b.value.includes(a.value)) return;
    pairs.push([a.value, b.value]);
    thresholds.push(0.97);
  }
  return {
    names: [...new Set([...a.names, ...b.names, a.scope + a.name, b.scope + b.name])],
    pairs,
    thresholds,
  };
}

export function openPair(item, old, plan, legacyTitle, slots) {
  if (
    !item.explicit ||
    item.kind !== old.kind ||
    item.text !== item.content ||
    (item.title && item.title !== old.title) ||
    old.locked ||
    !old.sourceRun ||
    (old.summary && old.summary !== old.content)
  )
    return;
  const left = openFrame(old.content);
  const right = openFrame(item.text);
  let candidate;
  // Local partitions bind the *whole* statement to the chosen M and S.
  // A malformed legacy response is still rejected before this point.
  const parts = [locateParts(old.content), locateParts(item.text)];
  const [a, b] = parts;
  if (a && b) {
    if (a[0] !== b[0] || strength(a[2]) !== strength(b[2])) return;
    if (/省略|略去|忽略|舍弃|跳过|抹去/u.test(a.slice(3).join("") + b.slice(3).join(""))) return;
    // Recheck even when a legacy partition put the verb inside the value.
    if (a[3] && b[3] && a[4] !== b[4] && termRelation(a[4], b[4]) !== "unknown") return;
    // A known subject pair with an unchanged event already has the
    // complete predicate check. Avoid forcing unlike verb boundaries
    // onto that path. Identical objects allow a precise verb comparison.
    const anchored = frameMatch(left, right) === 1;
    const sameObject = a[3] && b[3] && a[4] === b[4];
    if (plan.structured && (!anchored || sameObject)) {
      if (slots && !groundedSlots(slots, old, item)) return;
      slots = parts;
    }
  }
  if (slots) {
    if (!groundedSlots(slots, old, item)) return;
    candidate = slotPair(slots, old);
    if (!candidate) return;
  } else {
    if (frameMatch(left, right) !== 1 || (!left.names.has(old.title) && old.title !== legacyTitle)) return;
    candidate = {
      names: [...new Set([...left.names, ...right.names])],
      pairs: [
        [left.sentence, right.sentence],
        [left.predicate, right.predicate],
      ],
    };
  }
  // A single-character change to a short field (e.g. a rate vs an
  // amount) can leave the full sentence almost unchanged. Recheck the
  // bare terms even for legacy votes or an unhelpful model partition.
  const field =
    /^(?:标明|标注|标出|注明|记录|填写|写明|填入|列明|列出|显示|展示|登记|报告|描述|指定|设置)([\p{Script=Han}]{2})$/u;
  const [x, y] = candidate.pairs[1].map((text) => field.exec(text)?.[1]);
  if (x && y && x !== y && (x[0] === y[0] || x[1] === y[1])) {
    candidate.thresholds ??= [0.995, 0.97];
    const index = candidate.pairs.findIndex(([a, b]) => a === x && b === y);
    if (index >= 0) candidate.thresholds[index] = 0.995;
    else {
      candidate.pairs.push([x, y]);
      candidate.thresholds.push(0.995);
    }
  }
  const { names } = candidate;
  // Also check unbatched signals and read-only neighbours. Their text never
  // goes to inference. A competing signal is a veto, not another vote.
  if (
    plan.signals.some((s) => s !== item && names.some((n) => s.text.includes(n))) ||
    plan.catalog.some((m) => competingNote(m.note, old, names))
  )
    return;
  return candidate;
}

// ADD never becomes REINFORCE. A likely duplicate can only lose its
// proposed insertion. No target, generated title or evidence is inferred.
function duplicateFrame(text) {
  const parsed = openFrame(text);
  if (parsed) return { ...parsed, scope: "", plain: true };
  // Wider coverage is only for rejecting duplicate inserts. Here a
  // quantifier or an exclusive modal cannot grant reinforcement.
  const parts = locateParts(text);
  if (!parts) return;
  const [scope, name, word, verb, value] = parts;
  const modal = strength(word);
  const predicate = verb + value;
  return { scope, name, modal, predicate, sentence: scope + name + modal + predicate };
}

export async function vetoDuplicateAdds(writes, catalog, diagnostics) {
  const checks = [];
  const blocked = new Set();
  for (const entry of writes) {
    if (entry.id || !entry.explicit) continue;
    const proposed = duplicateFrame(entry.content);
    if (!proposed?.modal) continue;
    for (const m of catalog) {
      if (m.readonly || !m.full) continue;
      if (checks.length >= 10) break;
      const prior = duplicateFrame(m.text);
      if (
        !prior ||
        prior.modal !== proposed.modal ||
        prior.scope !== proposed.scope ||
        prior.scope + prior.name !== m.title ||
        qualifiers(prior.predicate) !== qualifiers(proposed.predicate)
      )
        continue;
      const relation = termRelation(prior.name, proposed.name);
      // Related scopes with the same requirement are ambiguous. Never
      // promote this veto to a write even if the predicate score is high.
      if (relation !== "unknown") {
        checks.push({ entry, pairs: [[prior.predicate, proposed.predicate]], thresholds: [0.97] });
        continue;
      }
      if (!prior.plain || !proposed.plain) continue;
      checks.push({
        entry,
        pairs: [
          [prior.sentence, proposed.sentence],
          [prior.name, proposed.name],
          [prior.predicate, proposed.predicate],
        ],
        thresholds: [0.995, 0.99, 0.97],
      });
    }
  }
  if (!checks.length) return writes;
  const decisions = await checkPairs(checks);
  diagnostics.duplicateChecks = checks.length;
  if (!decisions.length) diagnostics.unavailable = true;
  for (const [i, c] of checks.entries()) if (decisions[i] !== false) blocked.add(c.entry);
  diagnostics.blockedAdds = blocked.size;
  return writes.filter((entry) => !blocked.has(entry));
}

// Both directions on the whole sentence AND on the remaining action.
// Return only decisions bound to the original in-memory item/target pair.
export async function checkPairs(candidates) {
  if (!candidates.length || candidates.length > 16) return [];
  const pairs = candidates.flatMap((c) => c.pairs);
  if (pairs.length > 32) return [];
  const rows = await localScores(process.env.MEMORY_NLI_SOCKET, JSON.stringify(pairs) + "\n", 1500, 8192);
  if (
    rows.length !== pairs.length ||
    rows.some(
      (row) =>
        !Array.isArray(row) || row.length !== 2 || row.some((s) => !Number.isFinite(s) || s < 0 || s > 1),
    )
  )
    return [];
  let offset = 0;
  return candidates.map((candidate) => {
    const start = offset;
    offset += candidate.pairs.length;
    return candidate.pairs.every((_, i) =>
      rows[start + i].every((s) => s >= (candidate.thresholds?.[i] ?? (i ? 0.97 : 0.995))),
    );
  });
}
