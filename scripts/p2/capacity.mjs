// Reuse the 40 labelled paraphrases as probes of already-saved notes. This
// measures recall under load independently of whether reinforcement succeeded.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { database, withDatabaseScope } from "../../src/database/client.js";
import { appendRunEvent } from "../../src/workbench/chat/chats.js";
import { listMemories, saveMemory, saveLearnedMemory } from "../../src/capabilities/memory.js";
import { prepareMemory } from "../../src/capabilities/memory-runtime.js";
import { semanticGroups, semanticRequest } from "../../src/capabilities/memory-semantic.js";
import { samples } from "./samples.mjs";

export async function capacity(sql, workspace, project) {
  const scope = (fn) => withDatabaseScope({ workspaceId: workspace }, fn);
  const size = project ? 100 : 40;
  const probes = samples.filter((s) => s.group === "REINFORCE");
  const kind = project ? "decision" : "preference";
  const session = async () => {
    const id = randomUUID();
    await sql(
      "INSERT INTO p1_sessions(id,workspace_id,title,project_id) VALUES($1,$2,'capacity',$3)",
      id,
      workspace,
      project
    );
    return id;
  };
  const ids = [];
  for (let i = 0; i < size; i++) {
    const s = probes[i];
    const { title, content } = s
      ? s.notes[s.target]
      : { title: "周转箱" + i, content: "仓库周转箱" + i + "统一设置防潮隔板" };
    const run = randomUUID();
    await sql(
      "INSERT INTO p1_runs(id,workspace_id,session_id,model,locale,prompt) VALUES($1,$2,$3,'deepseek','zh-CN',$4)",
      run,
      workspace,
      await session(),
      content
    );
    await scope(() => appendRunEvent(database(), run, { status: "completed" }, { status: "completed" }));
    const note = await scope(() =>
      saveLearnedMemory(workspace, {
        projectId: project,
        kind,
        title,
        content,
        runs: [run],
        explicitRuns: [run],
      })
    );
    ids.push(note.id);
  }
  await scope(() =>
    saveMemory(workspace, null, {
      projectId: project,
      kind,
      title: "设备保养",
      content: "每月清洁散热器，保持通风。".repeat(180),
    })
  );
  const notes = await scope(() => listMemories(workspace, project));
  assert.equal(notes.length, size + 1);
  const rows = [];
  for (const [i, s] of probes.entries()) {
    const prompt = s.prompts[0];
    const items = semanticGroups([{ prompt, created_at: new Date() }], project);
    const plan = semanticRequest("deepseek", "deepseek-flash", items, notes);
    const full = plan?.catalog.filter((n) => n.full && !n.readonly) ?? [];
    // Sensitivity check only. Do not change production retrieval order.
    const reversed = semanticRequest("deepseek", "deepseek-flash", items, [...notes].reverse());
    const reverseVisible = !!reversed?.catalog.some((n) => n.note.id === ids[i] && n.full && !n.readonly);
    const run = {
      workspace_id: workspace,
      project_id: project,
      model: "deepseek",
      session_id: await session(),
      id: randomUUID(),
    };
    const start = performance.now();
    const memory = await scope(() => prepareMemory(run, prompt, true));
    const profile = {};
    memory.bind?.(profile);
    const req = await profile.prepareContext?.(
      { messages: [{ role: "user", content: prompt }] },
      { contextWindow: 32000 }
    );
    const ms = +(performance.now() - start).toFixed(2);
    const injected = !!req?.systemPrompt?.includes(ids[i]);
    let found = false;
    if (!injected && memory.bind) {
      const tool = memory.tools.find((t) => t.name === "memory_search");
      const response = await scope(() =>
        tool.execute("p2", { query: s.query, scope: project ? "project" : "personal" })
      );
      found = JSON.parse(response.content[0].text).some((m) => m.id === ids[i]);
    }
    rows.push({
      id: s.id,
      number: samples.indexOf(s) + 1,
      noOverlap: s.noOverlap,
      ms,
      injected,
      found,
      unavailable: !memory.bind,
      reverseVisible,
      full: full.length,
      visible: full.some((m) => m.note.id === ids[i]),
    });
  }
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const count = (key) => rows.filter((r) => r[key]).length;
  return {
    size,
    probes: rows.length,
    injected: count("injected"),
    noOverlapInjected: rows.filter((r) => r.noOverlap && r.injected).length,
    foundByTestSearch: count("found"),
    unavailable: count("unavailable"),
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    full: rows.reduce((n, r) => n + r.full, 0),
    total: rows.length * size,
    visible: count("visible"),
    reverseVisible: count("reverseVisible"),
    rows,
  };
}
