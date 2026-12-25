import { spawnSync } from "node:child_process";
import { saveMemory } from "../src/capabilities/memory.js";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { database, transaction, withDatabaseScope } from "../src/database/client.js";
import { commitArtifacts, stageArtifact } from "../src/workbench/artifacts/artifacts.js";
import { appendRunEvent } from "../src/workbench/chat/chats.js";
import { writeWorkspaceFile } from "../src/workbench/workspaces/files.js";
import { configureContext7 } from "../src/capabilities/mcp.js";
import { briefingArtifact, stageAutomationArtifacts } from "../src/automations/reports.js";

const [mode, ...args] = process.argv.slice(2);
if (mode === "seed") await seed(...args);
else if (mode === "stubs") await stubs(...args);
else throw new Error("Use seed <fixture.json> or stubs <spool> <port>");

async function seed(target) {
  assert.equal(process.env.PGHOST, "127.0.0.1");
  assert.match(process.env.PGDATABASE, /^p5_/);
  assert.ok(process.env.P1_DATA_DIR && process.env.P1_ARTIFACT_DIR);
  const pool = database();
  const fixture = {};
  try {
    for (const label of ["a", "b"]) {
      const { rows: [{ id: userId }] } = await pool.query(
        'SELECT id FROM "user" WHERE email = $1', [`owner-${label}@example.test`],
      );
      const { rows: [{ id: workspaceId }] } = await pool.query(
        "INSERT INTO p1_workspaces(user_id) VALUES ($1) RETURNING id", [userId],
      );
      const ids = Object.fromEntries(["chat", "run", "artifact", "task", "report", "skill", "memory", "scheduled"]
        .map((kind) => [kind, randomUUID()]));
      await writeWorkspaceFile(workspaceId, "same-name.txt", `old workspace ${label}`);
      await configureContext7(workspaceId, { enabled: true, credential: `synthetic-context7-${label}` });
      const legacy = `# Old report ${label}\n`;
      const runDir = join(process.env.P1_DATA_DIR, "pi", workspaceId, ids.chat, ids.run);
      const session = SessionManager.create(join(runDir, "workspace"), join(runDir, "sessions"));
      const timestamp = Date.now();
      session.appendMessage({ role: "user", content: `legacy prompt ${label}`, timestamp });
      session.appendMessage({
        role: "assistant", content: [{ type: "text", text: `legacy answer ${label}` }], timestamp,
        api: "openai-completions", provider: "p0-local", model: "fixture", stopReason: "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      const sessionFile = relative(process.env.P1_DATA_DIR, session.getSessionFile());
      await transaction(pool, async (client) => {
        await client.query("INSERT INTO p1_sessions(id, workspace_id, title, session_file) VALUES ($1, $2, $3, $4)",
          [ids.chat, workspaceId, `legacy-${label}`, sessionFile]);
        await client.query("INSERT INTO p3_skills(workspace_id, name) VALUES ($1, 'legacy-skill')", [workspaceId]);
        await client.query(`
          INSERT INTO p3_skill_versions(id, workspace_id, name, version, description, instructions, keywords, manual_only, attachments)
          VALUES ($1, $2, 'legacy-skill', '1', 'legacy skill', 'instructions', '{}', false, '{}')`, [ids.skill, workspaceId]);
        await client.query("INSERT INTO p1_runs(id, session_id, model, locale, prompt, skill_version_id, workspace_id) VALUES ($1, $2, 'qwen', 'zh-CN', $3, $4, $5)",
          [ids.run, ids.chat, `legacy prompt ${label}`, ids.skill, workspaceId]);
        await appendRunEvent(client, ids.run, { delta: `legacy answer ${label}` });
        const staged = new Map();
        stageArtifact(staged, { name: "old.md", content: `# Historic artifact ${label}\n` }, ids.artifact);
        await commitArtifacts(client, { id: ids.run, workspace_id: workspaceId, session_id: ids.chat }, staged);
        await appendRunEvent(client, ids.run, { status: "completed" }, { status: "completed" });
        await client.query(`
          INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, skill_version_id)
          VALUES ($1, $2, 'Legacy task', 'Legacy topic', 'qwen', 'manual', 'Asia/Shanghai', $3)`, [ids.task, workspaceId, ids.skill]);
        await client.query(`
          INSERT INTO p2_tasks(id, workspace_id, title, topic, model, kind, timezone, fire_at)
          VALUES ($1, $2, 'Legacy scheduled task', '', 'qwen', 'once', 'Asia/Shanghai', '2099-01-01T01:00:00Z')`,
        [ids.scheduled, workspaceId]);
        await client.query(`
          INSERT INTO p2_runs(id, workspace_id, task_id, chat_id, title, topic, model, source, status)
          VALUES ($1, $2, $3, $4, 'Old report', 'Legacy topic', 'qwen', 'manual', 'completed')`,
        [ids.report, workspaceId, ids.task, ids.chat]);
        const reportRun = { id: ids.report, workspace_id: workspaceId };
        await commitArtifacts(client, reportRun, stageAutomationArtifacts(reportRun, [briefingArtifact(reportRun, legacy)]));
      });
      ids.memory = (await withDatabaseScope({ workspaceId }, () => saveMemory(workspaceId, null, {
        kind: "fact", title: `legacy memory ${label}`, content: "old memory",
      }))).id;
      fixture[label] = { ...ids, workspaceId, userId, sessionFile,
        sessionDigest: createHash("sha256").update(await readFile(join(process.env.P1_DATA_DIR, sessionFile))).digest("hex") };
    }
    await mkdir(dirname(resolve(target)), { recursive: true });
    await writeFile(target, JSON.stringify(fixture, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } finally {
    await pool.end();
  }
}

async function stubs(spool, port, mode) {
  const requests = join(resolve(spool), "requests");
  const responses = join(resolve(spool), "responses");
  await Promise.all([requests, responses].map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const deliveries = new Map();
  const server = createServer(async (request, response) => {
    const fixture = /^\/test\/feishu\/([a-z0-9-]+)(\/control)?$/.exec(request.url);
    if (fixture) {
      const [, id, control] = fixture;
      const recipient = deliveries.get(id) ?? { modes: [], records: [] };
      deliveries.set(id, recipient);
      if (request.method === "GET" && control) {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(recipient.records));
        return;
      }
      if (request.method !== "POST") return response.writeHead(405).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks));
      if (control) {
        recipient.modes = data.modes;
        response.writeHead(204).end();
        return;
      }
      const behavior = recipient.modes.shift() ?? "ok";
      const signature = createHmac("sha256", `${data.timestamp}\nsynthetic-w4-signing-secret`).digest("base64");
      recipient.records.push({ text: data.content?.text, signed: data.sign === signature, behavior });
      if (behavior === "timeout" || behavior === "interrupted") return;
      if (behavior === "httpLimited") return response.writeHead(429).end();
      response.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ code: behavior === "limited" ? 11232 : 0 }));
      return;
    }
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages, tools, stream, max_tokens: maxTokens, max_completion_tokens: maxCompletionTokens } = JSON.parse(Buffer.concat(chunks));
    const userAt = messages.findLastIndex(({ role }) => role === "user");
    const original = messages[userAt]?.content;
    const prompt = typeof original === "string" ? original : original?.map(({ text }) => text).join("") ?? "";
    if (stream === false && process.env.P5_MEMORY_FLOW === "1") {
      const { notes = [], segments = [] } = JSON.parse(prompt);
      const semantic = [];
      const episodes = [];
      const findNote = (title) => notes.find((n) => n.title === title);
      for (const seg of segments) {
        const users = seg.messages.filter((m) => m.role === "user");
        const assistants = seg.messages.filter((m) => m.role === "assistant");
        for (const u of users) {
          if (u.text.includes("购房候选清单先列楼层")) {
            semantic.push({
              op: "ADD", segmentId: seg.segmentId, kind: "preference",
              title: "购房候选清单字段顺序",
              summary: "以后我的购房候选清单先列楼层,再列总价",
              content: "以后我的购房候选清单先列楼层,再列总价",
              explicit: true, confidence: "high",
              userRefs: [u.ref], optionRefs: [], quote: "先列楼层，再列总价",
            });
          } else if (u.text.includes("买房备选")) {
            const target = findNote("购房候选清单字段顺序");
            if (target) {
              semantic.push({
                op: "REINFORCE", segmentId: seg.segmentId,
                target: target.ref, targetRevision: target.revision,
                kind: "preference", title: target.title,
                summary: target.text, content: target.text,
                explicit: true, confidence: "high",
                userRefs: [u.ref], optionRefs: [], quote: "先写在几楼，后写整套多少钱",
              });
            }
          } else if (u.text.includes("只报有效来访数")) {
            semantic.push({
              op: "ADD", segmentId: seg.segmentId, kind: "preference",
              title: "门店来访简报",
              summary: "以后我的门店来访简报默认只报有效来访数，别列总来访数",
              content: "以后我的门店来访简报默认只报有效来访数，别列总来访数",
              explicit: true, confidence: "high",
              userRefs: [u.ref], optionRefs: [], quote: "只报有效来访数",
            });
          } else if (u.text.includes("以后按第二个，月底核对太晚了")) {
            const opt = assistants.find((a) => a.text.includes("按月汇总") && a.text.includes("按周汇总"));
            semantic.push({
              op: "ADD", segmentId: seg.segmentId, kind: "decision",
              title: "报表汇总周期",
              summary: "报表统一按周汇总",
              content: "报表统一按周汇总",
              explicit: true, confidence: "high",
              userRefs: [u.ref], optionRefs: opt ? [opt.ref] : [], quote: "以后按第二个，月底核对太晚了",
            });
            episodes.push({
              segmentId: seg.segmentId,
              title: "报表汇总周期讨论",
              summary: "对比月报（按月）与周报（按周汇总）后选择按周汇总，原因是月底核对太晚。",
              decisions: [{ text: "采用按周汇总", reason: "月底核对太晚", ref: u.ref, quote: "以后按第二个，月底核对太晚了" }],
              openItems: [],
            });
          } else if (u.text.includes("以后报表汇总周期改成按日汇总")) {
            const target = findNote("报表汇总周期");
            if (target) {
              semantic.push({
                op: "UPDATE", segmentId: seg.segmentId,
                target: target.ref, targetRevision: target.revision,
                kind: "decision", title: "报表汇总周期",
                summary: "报表统一按日汇总", content: "报表统一按日汇总",
                explicit: true, confidence: "high",
                userRefs: [u.ref], optionRefs: [], quote: "改成按日汇总",
              });
            }
          } else if (u.text.includes("报表汇总周期要不改成按季度汇总")) {
            const target = findNote("报表汇总周期");
            if (target) {
              semantic.push({
                op: "UPDATE", segmentId: seg.segmentId,
                target: target.ref, targetRevision: target.revision,
                kind: "decision", title: "报表汇总周期",
                summary: "报表统一按季度汇总", content: "报表统一按季度汇总",
                explicit: true, confidence: "medium",
                userRefs: [u.ref], optionRefs: [], quote: "改成按季度汇总",
              });
            }
          }
        }
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ semantic, episodes }) } }],
        usage: { total_tokens: 411 },
      }));
      return;
    }
    if (prompt === "W4 synthetic chat failure") {
      response.writeHead(200, { "content-type": "text/event-stream" }).end("data: [DONE]\n\n");
      return;
    }
    const results = messages.slice(userAt + 1).filter(({ role }) => role === "tool");
    const publish = prompt.includes("publish test file");
    const sandbox = tools?.some(({ function: tool }) => tool.name === "write");
    response.writeHead(200, { "content-type": "text/event-stream" });
    const head = { id: "p5-test", object: "chat.completion.chunk", created: 1, model };
    const send = (delta, finish_reason = null) =>
      response.write(`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ role: "assistant" });
    let steps = [];
    let final = "P5 synthetic reply";
    if (prompt.startsWith("@reports ")) {
      const name = prompt.split(" ")[1];
      const order = prompt.endsWith(" slow") ? "slow" : "A1";
      const output = JSON.stringify(results);
      steps = [{ name: "mcp_list", args: { name: name === "timeout" ? "lookup" : name } }];
      if (output.includes("inputSchema")) {
        steps.push({ name: "mcp_call", args: { name, input: { order } } });
        if (output.includes("Remote outcome unknown")) steps.push({ name: "publish_artifact",
          args: { name: "local.md", content: "# Local report. Verify remote status." } });
        const amount = output.match(/total [0-9.]+/)?.[0];
        if (amount) steps.push({ name: "publish_artifact", args: { name: "report.md", content: "# Order A1\n" + amount } });
      }
      final = output.includes("MCP unavailable") ? "local fallback" : "done";
    } else if (prompt.startsWith("P5 skill ")) {
      const system = JSON.stringify(messages.filter(m => ["system", "developer"].includes(m.role)));
      const script = tools.some(t => t.function.name === "skill_text_summary");
      const version = system.match(/HUB-V([12]\.0\.0)/)?.[1] ?? "none";
      if (script) steps = [{ name: "skill_text_summary", args: { text: "甲\nABC" } }];
      final = version + (script ? (JSON.stringify(results).includes("Bytes: 7") ? " counted" : " script failed") : " restricted");
    } else if (process.env.P5_MEMORY_FLOW === "1" && prompt.startsWith("请记住我喜欢短句")) {
      const edit = tools?.some(t => t.function.name === "memory_edit");
      if (!results.length && edit) steps = [{ name: "memory_edit", args: {
        scope: "personal", revision: 0, kind: "preference", title: "句式", content: "我喜欢短句",
      } }];
      else final = !edit && JSON.stringify(results).includes("declined saving") ? "未保存。四。" : "Unexpected edit policy";
    } else if (process.env.P5_MEMORY_FLOW === "1") {
      const system = JSON.stringify(messages.filter(m => ["system", "developer"].includes(m.role)));
      const systemText = messages.filter(m => ["system", "developer"].includes(m.role))
        .map(m => typeof m.content === "string" ? m.content : "").join("\n");
      const edit = tools?.some(t => t.function.name === "memory_edit");
      if (edit || system.includes("调用 `web_search`")) final = "Unexpected editor or research instructions";
      else if (prompt.startsWith("以后我的购房候选清单")) final = system.includes("pending review") ? "OK" : "Missing review guidance";
      else if (prompt.startsWith("给一套有花园")) final = system.includes("固定用第一人称") && system.includes("正文就用第一人称") && system.includes("结尾遵循适用的偏好")
        ? "我向您介绍这套带花园的住宅。欢迎联系我看房。" : "Missing copy constraints";
      else if (prompt.startsWith("甲店平时")) final = system.includes("19:15") && !system.includes("21:30")
        ? "工作日 08:00 至 19:15，禁止携带宠物。" : "Wrong store";
      else if (prompt.startsWith("丙店几点")) {
        if (!results.length) steps = [{name:"memory_search",args:{query:"营业规则"}}];
        else final = results[0].content === "[]" && !/19:15|21:30/.test(system) ? "不知道" : "Store leak";
      }
      else if (prompt.startsWith("新买家只说明")) {
        const invalid = prompt.includes("一居室");
        const search = tools?.some(t => t.function.name === "memory_search");
        const read = tools?.some(t => t.function.name === "memory_read");
        if (!results.length && search) {
          steps = [{ name: "memory_search", args: { query: "陌生买家", limit: invalid ? 0 : 20 } }];
        } else {
          const expected = invalid ? system.includes("Memory lookup failed") : results[0]?.content === "[]";
          final = !search && !read && expected && system.includes("current message")
            ? (invalid ? "一居室" : "二手房") : "Unexpected recovery";
        }
      } else if (prompt.includes("只报总来访")) {
        const lookup = tools?.some(t => ["memory_search", "memory_read"].includes(t.function.name));
        final = !lookup && system.includes("只报总量时不得列有效量") ? "总来访七组" : "Missing restriction";
      }
      else if (prompt.startsWith("给我两个报表汇总周期方案")) final = "可选方案：1. 按月汇总；2. 按周汇总。";
      else if (prompt.startsWith("今天怎么出报表")) final = systemText.includes("按日汇总") && !systemText.includes("按周汇总") && !systemText.includes('"type":"episode"')
        ? "按日汇总" : "Wrong report cadence";
      else if (prompt.startsWith("最初为什么没选月报")) final = systemText.includes('"type":"episode"') && systemText.includes("月底核对太晚")
        ? "因为月底核对太晚" : "Missing episode reason";
      else if (prompt.startsWith("现在还有报表汇总周期约定吗")) final = !systemText.includes("按日汇总") && !systemText.includes("按周汇总")
        ? "没有相关约定" : "Stale note leaked";
      else if (prompt.startsWith("整理门店来访简报")) final = system.includes("只报有效来访数") ? "有效来访三组" : "Missing preference";
      else if (prompt.startsWith("列一份购房候选清单")) final = system.includes("先列楼层,再列总价") ? "楼层、总价" : "Missing column order";
      else final = "OK";
    } else if (prompt.startsWith("P5 A2 binding ")) {
      const binding = prompt.slice("P5 A2 binding ".length);
      const expected = { a: "synthetic-model-a", rotated: "synthetic-model-a-a2", b: "synthetic-model-b" }[binding];
      final = expected && request.headers.authorization === `Bearer ${expected}` ? "A2 binding verified" : "A2 incorrect binding";
    } else if (prompt.startsWith("P5 sandbox fixture ")) {
      const scenario = JSON.parse(prompt.slice("P5 sandbox fixture ".length));
      steps = scenario.steps;
      const passed = scenario.account === "a" || scenario.account === "b";
      const text = (item) => typeof item.content === "string" ? item.content : item.content?.map(({ text }) => text).join("");
      const mismatch = results.findIndex((item, index) => steps[index]?.expect !== undefined && !text(item)?.includes(steps[index].expect));
      const authorized = request.headers.authorization === `Bearer synthetic-model-${scenario.account}`;
      const searched = steps.slice(0, results.length).some((step) => step.name === "memory_search");
      const hasTools = scenario.present?.every((name) => {
        const visible = tools?.some(({ function: tool }) => tool.name === name);
        return searched && name === "memory_search" ? !visible : visible;
      }) ?? true;
      const lacksTools = scenario.absent?.every((name) => !tools?.some(({ function: tool }) => tool.name === name)) ?? true;
      const marker = "w6-private-marker";
      const memoryOk = (!scenario.requireMemory || results.length > 0 || messages.some((m) =>
        ["system", "developer"].includes(m.role) && text(m)?.includes(marker))) &&
        (!scenario.noMemory || !JSON.stringify(messages).includes(marker));
      const readBackOk = !scenario.checkReadBack || (
        messages.some(m => ["system", "developer"].includes(m.role) && /内置回读|built-in text read-back/.test(text(m))) &&
        results.every((item, i) => steps[i]?.name !== "publish_artifact" || text(item)?.includes("Read-back:")));
      if (!readBackOk || !passed || !authorized || mismatch >= 0 || !hasTools || !lacksTools || !memoryOk ||
          (scenario.finalWithoutTools && results.length === steps.length && tools?.length)) {
        const detail = mismatch < 0 ? "" : " " + steps[mismatch].name + " returned " + text(results[mismatch])?.slice(0, 240);
        steps = [];
        final = `P5 fixture failed: readBack=${readBackOk}, auth=${authorized}, tools=${hasTools && lacksTools}${detail}`;
      } else {
        final = "P5 sandbox scenario passed";
        if (results.length === 1 && /^[a-z-]+$/.test(scenario.marker ?? "")) {
          await writeFile(join(spool, `fixture-${scenario.marker}`), "ready");
        }
        if (results.length === steps.length) {
          if (scenario.replyPrefix) send({ content: scenario.replyPrefix });
          if (scenario.finishDelay) await delay(scenario.finishDelay);
        }
      }
    } else if (publish) {
      steps = sandbox ? [
        { name: "write", args: { name: "p5-example.md", content: "# P5 synthetic artifact" } },
        { name: "publish_artifact", args: { path: "p5-example.md", name: "p5-example.md" } },
      ] : [{ name: "publish_artifact", args: { name: "p5-example.md", content: "# P5 synthetic artifact" } }];
    } else if (prompt.includes("legacy history") && !messages.some(({ content }) => JSON.stringify(content).includes("legacy answer"))) {
      final = "P5 legacy history missing";
    } else if (prompt === "A3 reported model usage") {
      final = `A3 provider output limit ${maxTokens ?? maxCompletionTokens}`;
    }
    if (prompt.includes("slow test")) {
      send({ content: "First authorised chunk" });
      await delay(5000);
    }
    const step = steps[results.length];
    if (step) {
      if (step.delay) await delay(step.delay);
      send({ tool_calls: [{ index: 0, id: step.callId ?? `p5_tool_${results.length}`, type: "function", function: {
        name: step.name, arguments: JSON.stringify(step.args ?? {}),
      } }] });
    } else {
      send({ content: final });
    }
    send({}, step ? "tool_calls" : "stop");
    if (prompt === "A3 reported model usage") {
      response.write(`data: ${JSON.stringify({ ...head, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(Number(port), "127.0.0.1");
  if (mode === "model-only") return;
  const seen = new Set();
  for (;;) {
    const now = Date.now();
    await writeFile(join(spool, "ready.tmp"), JSON.stringify({ protocol: 3, at: now }));
    await rename(join(spool, "ready.tmp"), join(spool, "ready.json"));
    for (const name of await readdir(requests)) {
      if (!name.endsWith(".json") || seen.has(name)) continue;
      const input = await readFile(join(requests, name), "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (input === null) continue;
      seen.add(name);
      const { text, script, protocol } = JSON.parse(input);
      assert.equal(protocol, 3);
      assert.equal(script, "text-summary");
      let artifact = { name: "text-summary.md", content: "# Synthetic input\n" + text };
      if (text === "甲\nABC") {
        if (process.env.P5_HUB_TEST && process.env.P3_RUNNER_IMAGE) {
          const result = spawnSync("docker", ["run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
            "--memory=256m", "--pids-limit=64", "--tmpfs=/tmp", "--tmpfs=/input:uid=1000,mode=700", "-i",
            process.env.P3_RUNNER_IMAGE, "node", "--input-type=module", "-e",
            'import fs from "node:fs"; fs.writeFileSync("/input/text.txt",fs.readFileSync(0)); await import("/opt/workbench/text-summary.mjs")'],
          { input: text, timeout: 15000 });
          assert.equal(result.status, 0, result.stderr.toString());
          [artifact] = JSON.parse(result.stdout).artifacts;
        } else artifact.content = "Lines: 2, Characters: 5, Bytes: 7";
      }
      await writeFile(join(responses, name + ".tmp"), JSON.stringify({ status: "ok", exitCode: 0, artifacts: [artifact] }));
      await rename(join(responses, name + ".tmp"), join(responses, name));
    }
    await delay(250);
  }
}
