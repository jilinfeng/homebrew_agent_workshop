import { createHash } from "node:crypto";
export function dataset(topics, multi, neutral) {
  const notes = topics.map(([title, content], i) => ({ title, content, personal: i < 20 }));
  const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const item = (group, query, ...expected) => ({ id: hash(query).slice(0, 16), group, query, expected });
  const probes = [
    ...topics.flatMap(([title, , explicit, implicit, common, hard]) => [
      item("explicit", explicit, title),
      item("implicit", implicit, title),
      item("common", common),
      item("hard", hard),
    ]),
    ...multi.map(([q, ...names]) => item("multi", q, ...names)),
    ...neutral.map((q) => item("neutral", q)),
  ].sort((a, b) => a.id.localeCompare(b.id));
  return { notes, probes, fingerprint: hash([notes, probes]) };
}
