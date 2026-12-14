// Scores are evidence for offline review only. Never synthesize a write action.
import { compareClaims, parseClaim } from "../../src/capabilities/memory-claims.js";

const thresholds = [0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.975, 0.99, 0.995, 0.999];

function confidence({ entailment, neutral, contradiction }) {
  if (
    ![entailment, neutral, contradiction].every((p) => Number.isFinite(p) && p >= 0 && p <= 1) ||
    Math.abs(entailment + neutral + contradiction - 1) > 1e-6
  ) throw Error("Invalid NLI probabilities");
  return entailment > Math.max(neutral, contradiction) ? entailment : 0;
}

export function grade(samples, scores) {
  if (scores.length !== samples.length) throw Error("Incomplete predictions");
  const rows = samples.map((sample, i) => {
    const pair = scores[i];
    if (!Array.isArray(pair) || pair.length !== 2) throw Error("Expected both directions");
    const decision = compareClaims(parseClaim(sample.old), parseClaim(sample.next));
    const [forward, reverse] = pair.map(confidence);
    const both = Math.min(forward, reverse);
    const equivalent = decision === "equivalent";
    return { ...sample, forward, both, decision, strict: Number(equivalent), gated: equivalent ? both : 0 };
  });
  const calibration = rows.filter((r) => r.split === "calibration");
  const holdout = rows.filter((r) => r.split === "holdout");
  const replay = rows.filter((r) => r.split === "replay");

  function count(group, threshold, direction = "both") {
    const accepted = group.filter((r) => r[direction] >= threshold);
    const errors = accepted.filter((r) => r.label !== "equivalent");
    return {
      positives: group.filter((r) => r.label === "equivalent").length,
      negatives: group.filter((r) => r.label !== "equivalent").length,
      hits: accepted.length - errors.length,
      falsePositives: errors.length,
      errors: errors.map((r) => r.topic + "/" + r.label),
    };
  }

  // Lowest predeclared cutoff retaining a positive at zero calibration errors.
  // A failed calibration has no fallback threshold, even on a perfect holdout.
  const curve = thresholds.map((threshold) => {
    const { hits, falsePositives } = count(calibration, threshold);
    return { threshold, hits, falsePositives };
  });
  const selected = curve.find((c) => c.hits && !c.falsePositives);
  function report(threshold) {
    return {
      threshold,
      newImpliesOld: count(holdout, threshold, "forward"),
      bidirectional: count(holdout, threshold),
      structuredAndNli: count(holdout, threshold, "gated"),
      gatedReplayFlags: replay.filter((r) => r.gated >= threshold).map((r) => r.topic),
      vetoes: holdout.filter((r) => r.both >= threshold && !r.strict)
        .map((r) => ({ topic: r.topic, label: r.label, reason: r.decision })),
      replayFlags: replay.filter((r) => r.both >= threshold).map((r) => r.topic),
    };
  }
  return {
    curve,
    structured: count(holdout, 1, "strict"),
    unknown: holdout.filter((r) => r.decision === "unknown").length,
    baseline: report(0.9),
    calibrated: selected ? report(selected.threshold) : null,
    replaySize: replay.length,
  };
}
