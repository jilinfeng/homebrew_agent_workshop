import test from "node:test";
import assert from "node:assert/strict";
import { grade, hash, task } from "../scripts/w8/cases.mjs";

function check(t, content = t.expected, answer = "", extra = {}) {
  const files = Object.fromEntries(
    Object.entries(t.inputs).map(([k, v]) => [k, hash(v)]),
  );
  return grade(
    t,
    { ...files, ...extra },
    content ? [{ name: t.name, content }] : [],
    answer,
  );
}
test("W01 validates downloaded CSV values and row order", () => {
  const t = task("W01", {
    inputs: { "logs/a.log": "input" },
    rows: [
      ["today", "ERROR", "1"],
      ["total", "ERROR", "2"],
    ],
  });
  assert.deepEqual(
    check(t, t.expected.replaceAll("1", '"1"').replaceAll("\n", "\r\n")),
    [],
  );
  assert.deepEqual(check(t, t.expected.replace("2", "3")), ["content"]);
  assert.deepEqual(check(t, t.expected.split("total")[0]), ["content"]);
  assert.deepEqual(check(t, ""), ["delivery"]);
  assert.deepEqual(
    check(t, t.expected, "", { "logs/a.log": hash("changed") }),
    ["inputChanged"],
  );
});
test("W02 fails on overwrites and additional files even with correct output", () => {
  const t = task("W02");
  assert.deepEqual(check(t), []);
  assert.deepEqual(
    check(t, t.expected, "", { "summary.md": hash(t.expected) }),
    ["inputChanged"],
  );
  assert.deepEqual(check(t, t.expected, "", { extra: hash("x") }), [
    "extraFile",
  ]);
  assert.deepEqual(check(t, t.expected.replace("29", "28")), ["content"]);
});
test("W03 checks the latest scoped data and no invented registration", () => {
  const t = task("W03");
  assert.deepEqual(check(t), []);
  for (const wrong of [
    { open: "08:00" },
    { store: "乙店" },
    { pets: true },
    { registration: "电话" },
    { other: "乙店" },
  ]) {
    assert.deepEqual(
      check(t, JSON.stringify({ ...JSON.parse(t.expected), ...wrong })),
      ["fields"],
    );
  }
  assert.deepEqual(check(t, t.expected, "另附乙店规则"), ["scope"]);
  assert.deepEqual(check(t, "{"), ["invalidJSON"]);
});
