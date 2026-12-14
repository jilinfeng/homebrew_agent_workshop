// Durable statements are evidence for the organizer. Manual edits and
// opt-outs must never fall back to it, even if no approval is requested.
const optOut = /(?:不要|不用|无需|别|禁止|不必|不允许|请勿|不想|不能|不需要|不准|不再|不).{0,10}(?:记住|记下|记入|记到|记忆|保存|写入|记录|存入|存储|学习)|仅限本轮/u;
const manual = /记住|记下来|记一下|帮我记下|(?:存入|记入|记到|加入|添加|新增|修改|更新|编辑|写入|保存|写进|删除|清空).{0,14}记忆|(?:记忆|偏好).{0,8}(?:改成|改为|更新为|删除)/u;
export function memoryIntent(prompt) {
  const text = prompt.normalize("NFKC");
  if (optOut.test(text) || /\b(?:do not|don['’]t|never)\s+(?:save|remember|store|memorize|record)\b/iu.test(text)) return "skip";
  if (manual.test(text) || /\b(?:remember|memorize|forget)\b|\b(?:save|update|edit|store|add|delete)\b[^.?!\n]{0,40}\bmemor(?:y|ies)\b/iu.test(text)) return "manual";
  return "automatic";
}
