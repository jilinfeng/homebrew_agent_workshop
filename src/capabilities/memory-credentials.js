// High-confidence credential & sensitive data screening for v0.14.0.
// Drops the legacy bare 3-digit heuristic that rejected years, ports, amounts,
// versions and ordinary quantities, while keeping strict checks for real secrets,
// private keys, tokens, recovery phrases, labeled values and personal identifiers.

const privateKeyBlock = /-----BEGIN [A-Z0-9 ]*(?:PRIVATE KEY|PGP PRIVATE)-----/iu;

const highEntropyToken = new RegExp(
  [
    "(?<![A-Za-z0-9_-])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,})",
    "\\bBearer\\s+[A-Za-z0-9._-]{20,}\\b",
    "\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b",
  ].join("|"),
  "iu",
);

const recoveryPhrase =
  /助记词|助記詞|恢复短语|恢复词|mnemonic|(?:seed|recovery|backup)[\s_-]*(?:phrase|words?)|wallet[\s_-]*seed/iu;

const zhLabel =
  "口令|密码|密钥|令牌|凭证|私钥|暗号|验证码|校验码|安全码|动态码|支付码|取款码|解锁码|通行码|门禁码|开门码|取件码|提取码|取货码|访问码|接入码|密令";
const enLabel =
  "password|passcode|passphrase|secret|credential|api[\\s_-]*key|private[\\s_-]*key|access[\\s_-]*key|auth[\\s_-]*code|verification[\\s_-]*code|pin(?:[\\s_-]*code)?|otp|totp|cvv2?|cvc2?|pwd";

// A sensitive label paired with an explicit separator or adjacent secret value.
const labeledValue = new RegExp(
  `(?:${zhLabel}|(?<![A-Za-z])(?:${enLabel})(?![A-Za-z]))\\s*(?:[:：=]|是|为|is)?\\s*([A-Za-z0-9_!@#$%^&*./-]{3,})`,
  "giu",
);

const labeledUnitOnly = /^(?:分钟|小时|秒|毫秒|天|周|月|年|次|位|个|ms|s|m|h|d|days?|hours?|minutes?|seconds?|chars?|characters?|digits?|bits?)$/iu;
const labeledValueWithUnit = new RegExp(
  `(?:${zhLabel}|(?<![A-Za-z])(?:${enLabel})(?![A-Za-z]))\\s*(?:[:：=]|是|为|is)?\\s*\\d+\\s*(?:分钟|小时|秒|毫秒|天|周|月|年|次|位|个|ms|s|min|hr|h|days?|hours?|minutes?|seconds?|chars?|characters?|digits?|bits?)(?![A-Za-z0-9])`,
  "iu",
);

// Non-sensitive prose words that happen to follow labels like "secret" or "password" without a secret value.
const ordinaryEnglishAfterLabel = /^(?:the|and|for|with|that|this|from|have|your|our|reset|policy|change|changed|update|updated|issue|issues|error|failed|forgot|forgotten|lost|manager|rotation|rotate|expired|expiry|length|rules?|strength|format|hint|help|link|page|form|field|required|check|verify|verification|setup|config|setting|management|storage|handling|protect|protection|encrypt|encrypted|encryption|hash|hashed|store|stored|send|sent|share|shared|never|must|should|cannot|don|not|into|when|after|before|only|also|will|can|may|was|were|are|has|had|been|being|does|did|about|above|below|like|such|more|less|than|most|some|any|all|each|both|same|different|other|new|old|use|used|using|via|per|out|off|too|very|just|now|here|there|where|which|what|how|why|who)$/iu;

const phoneNumber = /(?<![A-Za-z0-9])1[3-9]\d{9}(?![A-Za-z0-9])/u;
const idCardNumber =
  /(?<![A-Za-z0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![A-Za-z0-9])/u;
const bankCardCandidate = /(?<![0-9])(?:[0-9][ -]?){15,18}[0-9](?![0-9])/gu;

function passesLuhn(digits) {
  if (digits.length < 16 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function hasBankCard(text) {
  bankCardCandidate.lastIndex = 0;
  let match;
  while ((match = bankCardCandidate.exec(text)) !== null) {
    const digits = match[0].replace(/[ -]/g, "");
    if (passesLuhn(digits)) return true;
  }
  return false;
}

function hasLabeledSecret(text) {
  labeledValue.lastIndex = 0;
  let match;
  while ((match = labeledValue.exec(text)) !== null) {
    const raw = match[0];
    const value = match[1];
    if (!value) continue;
    // Skip ordinary time/quantity descriptions like "密码有效期 30 天" or "token TTL 200ms"
    if (labeledUnitOnly.test(value)) continue;
    if (labeledValueWithUnit.test(raw)) continue;
    const afterStart = match.index + raw.length;
    const trailing = text.slice(afterStart, afterStart + 8);
    if (/^\d+$/.test(value) && /^\s*(?:分钟|小时|秒|毫秒|天|周|月|年|次|位|个|ms|s|min|hr|h|days?|hours?|minutes?|seconds?|chars?|characters?|digits?|bits?)(?![A-Za-z0-9])/iu.test(trailing)) {
      continue;
    }
    // An explicit separator (:/：/=/是/为/is) or numeric/mixed value counts as a secret.
    const hasSep = /[:：=]|是|为|\bis\b/iu.test(raw.slice(0, raw.length - value.length));
    if (!hasSep && ordinaryEnglishAfterLabel.test(value)) continue;
    if (!hasSep && /^[a-z]+$/i.test(value) && value.length < 6) continue;
    // If separator is absent and it's a pure lowercase English word, require digits/symbols or uppercase mix
    if (!hasSep && /^[a-z]+$/.test(value)) continue;
    // Require explicit assignment or digits/symbols/length>=6 for mixed values
    if (hasSep && ordinaryEnglishAfterLabel.test(value) && !/[:：=]/.test(raw)) continue;
    return true;
  }
  return false;
}

export function hasCredential(text) {
  if (typeof text !== "string" || !text) return false;
  const normalized = text.normalize("NFKC");
  const compact = normalized.replace(/[\s,、-]/gu, "");
  return (
    privateKeyBlock.test(normalized) ||
    highEntropyToken.test(normalized) ||
    recoveryPhrase.test(compact) ||
    hasLabeledSecret(normalized) ||
    phoneNumber.test(normalized) ||
    idCardNumber.test(normalized) ||
    hasBankCard(normalized)
  );
}
