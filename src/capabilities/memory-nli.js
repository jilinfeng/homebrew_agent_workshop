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
const normalize = (text) =>
  text
    .normalize("NFKC")
    .trim()
    .replace(/[。.!！]$/u, "")
    .replace(/^(?:请记住,? *)?(?:以后|今后|长期)?,? */u, "");
const strength = (word) => ({ 务必: "必须", 一定要: "必须", 一定得: "必须", 首选: "优先" })[word] ?? word;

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
    /什么|哪些|哪种|哪个|哪项|哪里|哪儿|怎样|怎么|如何|何时|为何|是否|多少|多久|多长|多大|多高|多宽|多重|几时|几天|几次|几年|几周|几月|几个|几份|几分|谁|[吗呢]$/u.test(
      sentence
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
    predicate.match(
      /向东|向西|向南|向北|向外|向内|里面|外面|上面|下面|上层|下层|开始|结束|先|最后|当天|当日|次日|昨日|本周|下周|本月|上月|下月|主要|重要|借出|借入|借走|归还|返还|送回|交还|领取|领用|退回|寄出|发出|收件|发货|收货|签收|出发|启程|到达|抵达|入库|出库|转入|转出|开启|关停|生效|失效|入住|退房|入场|离场/gu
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

export function competingNote(note, id, names) {
  return note.id !== id && names.some((n) => note.title.includes(n) || note.content.includes(n));
}

export function openPair(item, old, plan, legacyTitle) {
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
  if (frameMatch(left, right) !== 1 || (!left.names.has(old.title) && old.title !== legacyTitle)) return;
  const names = [...new Set([...left.names, ...right.names])];
  // Also check unbatched signals and read-only neighbours. Their text never
  // goes to inference. A competing signal is a veto, not another vote.
  if (
    plan.signals.some((s) => s !== item && names.some((n) => s.text.includes(n))) ||
    plan.catalog.some((m) => competingNote(m.note, old.id, names))
  )
    return;
  return {
    names,
    pairs: [
      [left.sentence, right.sentence],
      [left.predicate, right.predicate],
    ],
  };
}

// Both directions on the whole sentence AND on the remaining action.
// Return only decisions bound to the original in-memory item/target pair.
export async function checkPairs(candidates) {
  if (!candidates.length || candidates.length > 16) return [];
  const pairs = candidates.flatMap((c) => c.pairs);
  const rows = await localScores(process.env.MEMORY_NLI_SOCKET, JSON.stringify(pairs) + "\n", 1500, 8192);
  if (
    rows.length !== pairs.length ||
    rows.some(
      (row) =>
        !Array.isArray(row) || row.length !== 2 || row.some((s) => !Number.isFinite(s) || s < 0 || s > 1)
    )
  )
    return [];
  return candidates.map(
    (_, i) => rows[2 * i].every((s) => s >= 0.995) && rows[2 * i + 1].every((s) => s >= 0.97)
  );
}
