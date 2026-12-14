// Blind, offline review of a frozen synthetic set. Human decisions
// never edit the original labels or become inputs to the online runner.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cases } from "./memory-cases.mjs";
import { samples as p2 } from "./p2/samples.mjs";

const p35 = process.argv.includes("--p35");
const p3 = p35 || process.argv.includes("--p3");
const { holdout } = p35 ? await import("./p2/p35.mjs")
  : p3 ? await import("./p2/p3.mjs") : await import("./p2/holdout.mjs");

const [mode = "export", file] = process.argv.slice(2).filter((arg) => !["--p2", "--p25", "--p3", "--p35"].includes(arg));
const isP25 = p3 || process.argv.includes("--p25");
const isP2 = isP25 || process.argv.includes("--p2");
const actions = ["ADD", "UPDATE", "REINFORCE", "IGNORE", "CONFLICT", "UNCERTAIN"];
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const samples = (isP25 ? holdout : isP2 ? p2 : cases)
  .map(({ project, prompts, notes, group, target: expected, reason, query, noOverlap }, index) => {
    const data = {
      scope: project ? "project" : "personal",
      prompts,
      notes: notes.map(({ title, content }, i) => ({ id: "M" + (i + 1), title, content })),
    };
    const id = hash(data);
    const action = group === "DISTINCT" ? "ADD" : group;
    const target = ["REINFORCE", "UPDATE"].includes(action)
      ? "M" + ((isP2 ? expected : notes.findIndex((n) => n.id === "expected")) + 1)
      : null;
    return { id, data, action, target, number: index + 1, reason, query, noOverlap };
  })
  .sort((a, b) => a.id.localeCompare(b.id));

if (isP2 && mode === "labels") {
  for (const { id, data, action, target, number, reason, query, noOverlap } of samples)
    console.log(JSON.stringify({ id, ...data, action, target, comment: reason, number, query, noOverlap, source: "AI" }));
} else if (mode === "export") {
  for (const { id, data } of samples)
    console.log(JSON.stringify({ id, ...data, action: null, target: null, comment: "" }));
} else if (mode === "audit" && file) {
  const pending = new Map(samples.map((s) => [s.id, s]));
  const disputed = [],
    uncertain = [];
  const lines = (await readFile(file, "utf8")).trim().split(/\r?\n/);
  for (const line of lines) {
    const { id, scope, prompts, notes, action, target } = JSON.parse(line);
    const sample = pending.get(id);
    if (!sample || id !== hash({ scope, prompts, notes })) throw Error("Unknown, edited or duplicate sample " + id);
    pending.delete(id);
    if (!actions.includes(action)) throw Error("Missing or invalid decision for " + id);
    const targeted = ["REINFORCE", "UPDATE"].includes(action);
    if (targeted ? !notes.some((n) => n.id === target) : target !== null) throw Error("Unexpected target for " + id);
    if (action === "UNCERTAIN") uncertain.push(sample.number);
    else if (action !== sample.action || target !== sample.target) disputed.push(sample.number);
  }
  if (pending.size) throw Error("Incomplete review");
  console.log(JSON.stringify({ reviewed: lines.length, disputed, uncertain }));
} else throw Error("Expected export or audit <review.jsonl>");
