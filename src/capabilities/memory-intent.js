// Durable statements are evidence for the organizer. Manual edits and
// opt-outs must never fall back to it, even if no approval is requested.
const optOut = /(?:不要|不用|无需|别|禁止|不必|不允许|请勿|不想|不能|不需要|不准|不再|不).{0,10}(?:记住|记下|记入|记到|记忆|保存|写入|记录|存入|存储|学习)|仅限本轮/u;
const manual = /记住|记下来|记一下|帮我记下|(?:存入|记入|记到|加入|添加|新增|修改|更新|编辑|写入|保存|写进|删除|清空).{0,14}记忆|(?:记忆|偏好).{0,8}(?:改成|改为|更新为|删除)/u;
const oneTimeHint = /(?:今天|今日|这次|本次|本轮|临时|暂时|只交付|仅交付|today|this time|only this)/iu;
const durableUpdate = /(?:以后|今后|长期|固定|永久|从现在起|后续|往后).{0,24}(?:改为|改成|改用|换成|调整为|更新为|更正|开门|关门|营业)|(?:改为|改成|改用|换成|更新为).{0,24}(?:其余|其他|其它)(?:不变|照旧|保留)/u;

// A read veto also prevents persistence. A write-only veto ("不要保存") still allows recall.
const denyRecall = /(?:(?:不要|无需|别|禁止|不必|不允许|请勿|不想|不能|不需要|不准|不再|不)(?:再|去|主动|自动|从|再从)?(?:读取|读|使用|用(?!保存|写入|记入|更新|修改|删除|存入|记录)|调用|查阅|查|搜索|检索|访问|参考|依赖|利用|提取|加载|引入|注入|召回|调取|查看|基于|结合|带入|启用)|(?:不要|别|禁止|不)从|忽略|禁用|关闭|跳过|屏蔽|停用)[^，。！？；,:;!?\n]{0,18}记忆/u;
const denyEnglish = /\b(?:(?:do not|don['’]t|never|without)\s+(?:use|using|read|reading|access|accessing|retrieve|retrieving|consult|consulting|rely on|relying on|refer to|search|look up)|ignore|disable|skip|avoid|turn off)\s+(?:(?:or|and|use|access|read|any|all|the|my|your|our|saved|stored|personal|project|long[- ]term|previous|existing|prior)\s+)*memor(?:y|ies)\b/iu;

export function disablesMemoryRecall(prompt) {
  const text = prompt.normalize("NFKC");
  return denyEnglish.test(text) || denyRecall.test(text.replace(/[ \t]/gu, ""));
}

export function memoryIntent(prompt) {
  const text = prompt.normalize("NFKC");
  if (disablesMemoryRecall(text) || optOut.test(text) || /\b(?:do not|don['’]t|never)\s+(?:save|remember|store|memorize|record)\b/iu.test(text)) return "skip";
  if (manual.test(text) || /\b(?:remember|memorize|forget)\b|\b(?:save|update|edit|store|add|delete)\b[^.?!\n]{0,40}\bmemor(?:y|ies)\b/iu.test(text)) return "manual";
  return "automatic";
}

export function hasDurableUpdateIntent(prompt) {
  const text = prompt.normalize("NFKC");
  if (memoryIntent(text) === "skip" || oneTimeHint.test(text)) return false;
  return durableUpdate.test(text);
}
