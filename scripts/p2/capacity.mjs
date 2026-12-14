// Reuse the 40 labelled paraphrases as probes of already-saved notes. This
// measures recall under load independently of whether reinforcement succeeded.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { database, withDatabaseScope } from "../../src/database/client.js";
import { appendRunEvent } from "../../src/workbench/chat/chats.js";
import { listMemories, saveMemory, saveLearnedMemory } from "../../src/capabilities/memory.js";
import { prepareMemory } from "../../src/capabilities/memory-runtime.js";
import {
  rankedSemanticRequest,
  semanticGroups,
  semanticRequest,
} from "../../src/capabilities/memory-semantic.js";
import { samples } from "./samples.mjs";

export async function capacity(sql, workspace, project, dataset = samples) {
  const scope = (fn) => withDatabaseScope({ workspaceId: workspace }, fn);
  const size = project ? 100 : 40;
  const probes = dataset.filter((s) => s.group === "REINFORCE");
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
    const args = ["deepseek", "deepseek-flash", items];
    const key = [workspace, project, "directory"];
    const baseline = semanticRequest(...args, notes);
    const plan = await rankedSemanticRequest(...args, notes, false, key);
    const full = plan?.catalog.filter((n) => n.full && !n.readonly) ?? [];
    // Sensitivity check only. Do not change production retrieval order.
    const reversed = await rankedSemanticRequest(...args, [...notes].reverse(), false, key);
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
      number: dataset.indexOf(s) + 1,
      noOverlap: s.noOverlap,
      ms,
      injected,
      extra: notes.filter((n) => n.id !== ids[i] && req?.systemPrompt?.includes(n.id)).map((n) => n.title),
      found,
      unavailable: !memory.bind,
      reranked: !!plan?.reranked,
      lexicalVisible: !!baseline?.catalog.some((n) => n.note.id === ids[i] && n.full && !n.readonly),
      reverseVisible,
      full: full.length,
      visible: full.some((m) => m.note.id === ids[i]),
    });
  }
  const p45 = process.env.W6_TEST_P45 === "1";
  const p4 = p45 || process.env.W6_TEST_P4 === "1";
  const second = p4 || process.env.W6_TEST_P35B === "1";
  const p35 = second || process.env.W6_TEST_P35 === "1";
  const controls = [];
  for (const prompt of [
    "今天下雨吗",
    "求三角形面积",
    "蚂蚁为什么搬家",
    "演奏大提琴有哪些技巧",
    "如何挑选显示器",
    "讲个关于恐龙的故事",
    "帮我解释潮汐",
    "诗歌怎么押韵",
    "晚霞为什么是红的",
    "介绍一下峡谷地貌",
    ...(process.env.W6_TEST_P3 === "1" || p35
      ? [
          "显示器的刷新率如何设置",
          "周末哪里能看日出",
          "运行失败一般怎么排查",
          "解释什么是国际单位制",
          "怎样挑选合适的灯泡",
          "普通人一天要睡多少小时",
          "有哪些入门摄影器材",
          "如何制作水果拼盘",
          "把45分钟换算成秒",
          "为什么天空看起来是蓝色的",
        ]
      : []),
    ...(p35
      ? [
          "什么是采样间隔",
          "成年人一般需要睡多久",
          "牛奶为什么呈白色",
          "解释一下页码的起源",
          "怎样分辨纯棉和化纤",
          "三个小时等于多少分钟",
          "植物需要多少光照",
          "红茶的产区有哪些",
          "印刷术是哪个朝代发明的",
          "铁和钢有什么区别",
        ]
      : []),
    ...(second
      ? [
          "怎样辨别咖啡豆是否新鲜",
          "页脚有什么用",
          "从哪年开始有了公共汽车",
          "闹钟是谁发明的",
          "简述日志轮转的基本原理",
          "如何种植竹子",
          "什么是热传导",
          "门铃是怎样发声的",
          "光速的单位是什么",
          "如何用纸折出一只小船",
        ]
      : []),
    ...(p45
      ? [
          "实木椅子和竹椅有何区别",
          "书单和目录有什么区别",
          "咖啡因会影响午睡吗",
          "屏幕截图有何用途",
          "压缩包的工作原理是什么",
          "什么是命令行程序",
          "灯光对相片有哪些影响",
          "实体读物如何装订",
          "行李箱轮子怎么换",
          "如何鉴别衬衣面料",
        ]
      : []),
    ...(p4
      ? [
          "午睡对人体有何影响",
          "座椅是怎样制造的",
          "哪些植物可以泡茶",
          "竹子一般长在哪里",
          "红茶和绿茶的区别是什么",
          "说明命令行的工作原理",
          "介绍一下印刷机的发展史",
          "镜头焦距会影响相片吗",
          "怎样判断运动鞋是否合脚",
          "一刻钟等于多少秒",
        ]
      : []),
  ]) {
    const memory = await scope(() =>
      prepareMemory(
        {
          workspace_id: workspace,
          project_id: project,
          model: "deepseek",
          session_id: randomUUID(),
          id: randomUUID(),
        },
        prompt,
        true
      )
    );
    assert.ok(memory.bind);
    const profile = {};
    memory.bind(profile);
    const request = await profile.prepareContext(
      { messages: [{ role: "user", content: prompt }] },
      { contextWindow: 32000 }
    );
    const hits = notes.filter((n) => request.systemPrompt?.includes(n.id)).map((n) => n.title);
    controls.push({ prompt, hits });
  }
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const count = (key) => rows.filter((r) => r[key]).length;
  return {
    size,
    probes: rows.length,
    unrelatedHits: controls.filter((c) => c.hits.length).length,
    controls,
    injected: count("injected"),
    additionalNotes: rows.reduce((n, r) => n + r.extra.length, 0),
    noOverlapInjected: rows.filter((r) => r.noOverlap && r.injected).length,
    foundByTestSearch: count("found"),
    unavailable: count("unavailable"),
    p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    full: rows.reduce((n, r) => n + r.full, 0),
    total: rows.length * size,
    visible: count("visible"),
    reverseVisible: count("reverseVisible"),
    reranked: count("reranked"),
    lexicalVisible: count("lexicalVisible"),
    rows,
  };
}
