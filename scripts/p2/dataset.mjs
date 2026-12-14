// Keep CLI exports, review templates and the isolated runner on the same key.
const sets = [
  ["p25", "P2.5", () => import("./holdout.mjs")],
  ["p3", "P3", () => import("./p3.mjs")],
  ["p35", "P3.5", () => import("./p35.mjs")],
  ["p35b", "P3.5-B", () => import("./p35b.mjs")],
  ["p45", "P4.5", () => import("./p45.mjs")],
  ["p4", "P4", () => import("./p4.mjs")],
];
export const flags = sets.map(([id]) => "--" + id);
export async function dataset(args) {
  const selected = sets.filter(([id]) =>
    args ? args.includes("--" + id) : process.env["W6_TEST_" + id.toUpperCase()] === "1"
  );
  if (selected.length > 1) throw new Error("Select a single holdout");
  if (!selected.length) return {};
  const [id, name, load] = selected[0];
  return { name, retrieved: id !== "p25", ...(await load()) };
}
