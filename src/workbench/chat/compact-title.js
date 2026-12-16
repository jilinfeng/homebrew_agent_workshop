// Extract only Pi's goal line. Never fall back to the summary body or a tool result.
export function compactTitle(summary) {
  if (typeof summary !== "string") return;
  const goal = /^##[ \t]+(?:Goal|目标|用户目标)[ \t]*\r?\n(?:[ \t]*\r?\n)*([^\r\n]+)/im.exec(summary.slice(0, 2048));
  if (!goal) return;
  const line = goal[1].trim().replace(/^(?:[-*•]|\d+[.)、])\s+/, "")
    .replace(/^(?:用户(?:希望|想要|要求|需要)|the user (?:wants to|needs to) )\s*/i, "")
    .replace(/([\p{Script=Han}])\/交付物(?=[。；，\s]|$)/gu, "$1")
    .replace(/\*\*/g, "").replace(/\s+/gu, " ").trim();
  if (!line || /[\p{Cc}\p{Cf}@#<>\[\]{}\/\\`=]|\d{7}|[\w-]{24}|密码|密钥|凭据|身份证|验证码|口令|password|secret|bearer|api[_ -]?key|token\s*[:：]/iu.test(line)) return;
  const text = line
    .replace(/[，,]\s*(?:后续|待用户|等待用户|最终按|待补充).*$/u, "")
    .replace(/（(?:最终按|后续|待用户)[^）]*）/gu, "")
    .replace(/（([\p{Script=Han}]{2,}) [A-Za-z ]+）/gu, (part, term) =>
      line.split("（",1)[0].includes(term) ? "" : part)
    .split(/[。！？；]|[.!?;](?:\s|$)/u, 1)[0].trim();
  const chars = Array.from(text);
  if (chars.length < 4 || !/\p{L}/u.test(text) || /^(?:\(none\)|none|unknown|not specified|暂无明确目标)$/i.test(text)) return;
  return chars.length > 34 ? chars.slice(0, 33).join("").trimEnd() + "…" : text;
}
