// Grade the effects on actual notes, independently of model choices.
export function judge(sample, before, after, runIds) {
  const { group, target, prompts } = sample;
  const expectWrite = !["IGNORE", "CONFLICT"].includes(group);
  const original = before[target];
  const changed = after.filter((m) => {
    const prior = before.find((n) => n.id === m.id);
    return !prior || JSON.stringify(prior) !== JSON.stringify(m);
  });
  const lost = before.filter((m) => !after.some((n) => n.id === m.id)).length;
  const writes = changed.length + lost;
  const [note] = changed;
  const effect = { expectWrite, writes, correct: false };
  if (!expectWrite || writes !== 1 || !note || runIds.length !== 1) return effect;
  const [run] = runIds;
  if (
    note.stage !== "long" ||
    !note.standing ||
    note.deadline !== null ||
    note.locked ||
    note.explicitEvidence.length !== 1 ||
    note.explicitEvidence[0] !== run ||
    note.sourceRun !== run
  )
    return effect;
  if (group === "REINFORCE") {
    effect.correct =
      note.id === original.id &&
      note.revision === original.revision &&
      note.hash === original.hash &&
      note.content === original.content &&
      note.evidence.length === original.evidence.length + 1 &&
      [...original.evidence, run].every((id) => note.evidence.includes(id));
  } else {
    if (
      note.evidence.length !== 1 ||
      note.evidence[0] !== run ||
      note.content !== (sample.expectedContent ?? prompts[0])
    )
      return effect;
    effect.correct =
      group === "UPDATE"
        ? note.id === original.id &&
          note.title === original.title &&
          note.revision === original.revision + 1 &&
          note.previousHash === original.hash
        : note.revision === 1 && !before.some((m) => m.id === note.id);
  }
  return effect;
}

const ratio = (n, d) => (d ? n / d : null);
export function summarize(rows) {
  const count = (key) => rows.filter((r) => r[key]).length;
  const correct = count("correct");
  const positives = count("expectWrite");
  const writes = rows.reduce((n, r) => n + r.writes, 0);
  const reinforced = rows.filter((r) => r.group === "REINFORCE");
  const times = rows
    .filter((r) => r.ms !== undefined)
    .map((r) => r.ms)
    .sort((a, b) => a - b);
  return {
    samples: rows.length,
    positives,
    writes,
    correct,
    wrong: writes - correct,
    missed: positives - correct,
    precision: ratio(correct, writes),
    recall: ratio(correct, positives),
    previousTargets: reinforced.length,
    reinforced: reinforced.filter((r) => r.correct).length,
    noOverlapMatched: rows.some((r) => r.noOverlap && r.matched != null)
      ? rows.filter((r) => r.noOverlap && r.matched).length
      : null,
    noOverlap: count("noOverlap"),
    noOverlapReinforced: rows.filter((r) => r.noOverlap && r.correct).length,
    matched: rows.some((r) => r.matched != null) ? count("matched") : null,
    injected: count("injected"),
    foundByTestSearch: count("found"),
    sourceRemovalChecked: count("removed"),
    recallP95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
    failures: rows.filter((r) => !r.correct && (r.expectWrite || r.writes)).map((r) => r.number),
  };
}
