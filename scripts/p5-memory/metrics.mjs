import assert from "node:assert/strict";
import { probes } from "./cases.mjs";

export function evaluate(rows) {
  assert.deepEqual(
    rows.map((r) => r.id),
    probes.map((p) => p.id)
  );
  const scored = rows.map((r, i) => {
    const { group, expected } = probes[i];
    const extra = r.hits.filter((t) => !expected.includes(t));
    const missed = expected.filter((t) => !r.hits.includes(t));
    return { ...r, group, missed, extra, expected, exact: r.available && !extra.length && !missed.length };
  });
  const positive = scored.filter((r) => r.expected.length);
  const negative = scored.filter((r) => !r.expected.length);
  const times = scored.map((r) => r.ms).sort((a, b) => a - b);
  const count = (items, fn) => items.filter(fn).length;
  const summary = {
    exact: count(scored, (r) => r.exact),
    first: count(positive, (r) => r.expected.length === 1 && r.hits[0] === r.expected[0]),
    allTargets: count(positive, (r) => !r.missed.length),
    extra: count(positive, (r) => r.extra.length),
    unrelated: count(negative, (r) => r.hits.length),
    style: count(scored, (r) => r.style),
    unavailable: count(scored, (r) => !r.available),
    p95: times[Math.ceil(times.length * 0.95) - 1],
  };
  return { scored, summary };
}
