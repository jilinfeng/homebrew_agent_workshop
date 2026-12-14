// The evidence screen separately rejects long digit strings. No floats,
// ranges, calendar months or approximate conversions here.
export function integer(text) {
  if (/^[1-9][0-9]?$/u.test(text)) return Number(text);
  if (text === "两") return 2;
  if (!/^(?:[一二三四五六七八九]?十)?[一二三四五六七八九]?$/u.test(text) || !text) return;
  const digit = (ch) => "零一二三四五六七八九".indexOf(ch);
  if (!text.includes("十")) return digit(text);
  const [tens, units] = text.split("十");
  return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0);
}

const units = new Map([
  ["毫秒", 1],
  ["ms", 1],
  ["秒", 1000],
  ["秒钟", 1000],
  ["s", 1000],
  ["分钟", 60000],
  ["分", 60000],
  ["min", 60000],
  ["刻钟", 900000],
  ["小时", 3600000],
  ["h", 3600000],
  ["天", 86400000],
  ["日", 86400000],
  ["周", 604800000],
  ["星期", 604800000],
]);

export function bound(word) {
  if (/^(?:至多|最多|不超过|上限[是为])$/u.test(word)) return "最多";
  if (/^(?:至少|不少于|不低于|下限[是为])$/u.test(word)) return "至少";
  return "";
}

// Preserve inequality direction. Never treat a strict limit as inclusive,
// or an upper limit as a fixed duration.
export function duration(text) {
  const m = text.match(
    /^(至多|最多|不超过|上限[是为]|至少|不少于|不低于|下限[是为])?([0-9一二两三四五六七八九十]{1,3}|半) *(毫秒|ms|秒钟?|s|分钟?|min|刻钟|小时|h|天|日|周|星期)$/u
  );
  if (!m) return;
  const n = m[2] === "半" && m[3] === "小时" ? 0.5 : integer(m[2]);
  if (n) return bound(m[1]) + n * units.get(m[3]) + "ms";
}

export function compatibleBounds(a, b) {
  const [min, max] = a.startsWith("至少") ? [a, b] : [b, a];
  const low = /^至少(\d+)(ms|天)?$/u.exec(min);
  const high = /^最多(\d+)(ms|天)?$/u.exec(max);
  return !!low && !!high && low[2] === high[2] && Number(low[1]) <= Number(high[1]);
}
