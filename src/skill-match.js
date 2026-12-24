// Shared by the composer and the Worker. Match only names and user-provided triggers.
function normalize(value) {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function contains(text, phrase) {
  if (!phrase) return false;
  if (/\p{Script=Han}/u.test(phrase)) return text.includes(phrase);
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "u").test(text);
}

export function matchesPhrase(topic, phrase) {
  return contains(normalize(topic), normalize(phrase));
}

export function matchSkills(topic, skills) {
  const text = normalize(topic);
  const seen = new Set();
  let best = 0;
  let matches = [];
  for (const skill of skills) {
    // Rows arrive newest first. Do not fall back to a superseded automatic version.
    if (skill.enabled === false || seen.has(skill.name)) continue;
    seen.add(skill.name);
    if (skill.manualOnly) continue;
    let score = contains(text, skill.name) ? 1000 + skill.name.length : 0;
    for (const word of skill.keywords) {
      const key = normalize(word);
      if (contains(text, key)) score = Math.max(score, key.length);
    }
    if (!score || score < best) continue;
    if (score > best) matches = [];
    best = score;
    matches.push(skill);
  }
  return matches;
}
