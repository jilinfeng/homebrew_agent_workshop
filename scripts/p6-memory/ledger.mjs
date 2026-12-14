// Single-process experiment. Credentials stay out of the fixture and traces.
// Persist a slot before dispatch. Unknown outcomes block subsequent calls.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

export function meter(stage, root) {
  const key = readFileSync("keys/deepseek-key.md", "utf8").trim();
  if (!/^sk-[a-zA-Z0-9_-]+$/.test(key)) throw Error("Missing DeepSeek key");
  const separate = ["p65", "p7"].some(name => resolve(root) === resolve(".w7-runs", name));
  const folder = join(root, "requests");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const cap = separate ? 600 : 800 - readdirSync(".w7-runs/v072/requests").filter((n) => /^\d+$/.test(n)).length;
  const receipts = [];
  let used = 0,
    input = 0,
    output = 0;
  for (; existsSync(join(folder, String(used + 1))); used++) {
    const prior = JSON.parse(readFileSync(join(folder, String(used + 1) + ".json"), "utf8"));
    assert.ok(Number.isSafeInteger(prior.input) && prior.input >= 0 &&
      Number.isSafeInteger(prior.output) && prior.output >= 0 && prior.input + prior.output > 0, "Invalid receipt");
    if (prior.stage === stage) receipts.push(prior);
    input += prior.input;
    output += prior.output;
  }
  const send = globalThis.fetch;
  let current, pending, error;
  async function finish() {
    await pending;
    if (error) throw error;
  }
  globalThis.fetch = async (url, opts) => {
    await finish();
    try {
      const request = new Request(url, opts);
      assert.equal(request.url, "https://api.deepseek.com/chat/completions");
      if (!current || request.headers.get("authorization") !== "Bearer p6-synthetic-only")
        throw Error("Unexpected transport");
      const payload = await request.json();
      assert.equal(payload.model, "deepseek-flash");
      assert.ok(
        payload.messages.every(
          (m) =>
            typeof m.content === "string" ||
            m.content == null ||
            (Array.isArray(m.content) &&
              m.content.every((c) => c.type === "text" && typeof c.text === "string"))
        )
      );
      assert.ok(
        (payload.tools ?? []).every((t) => ["memory_search", "memory_read"].includes(t.function.name))
      );
      const stream = !!payload.stream;
      if (stream) payload.stream_options = { include_usage: true };
      payload.max_tokens = Math.min(payload.max_tokens ?? 1600, 1600);
      const body = JSON.stringify(payload);
      if (current.replay) {
        assert.equal(stream, false);
        const prior = current.replay;
        current.result = prior.result;
        current.catalog = JSON.parse(payload.messages[1].content).notes;
        return Response.json({
          choices: [{ finish_reason: prior.finish ?? "stop", message: { content: prior.result } }],
          usage: { total_tokens: prior.input + prior.output },
        });
      }
      if (
        used >= cap ||
        input + Buffer.byteLength(body) + 256 > 2500000 ||
        output + payload.max_tokens > 250000 ||
        existsSync(join(root, "stop"))
      )
        throw Error("P6 limit reached");
      const slot = join(folder, String(++used));
      writeFileSync(slot, JSON.stringify({ stage, ...current.tag }), { flag: "wx", mode: 0o600 });
      const info = current;
      const response = await send(request.url, {
        method: "POST",
        body,
        redirect: "error",
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(60000)]),
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
      });
      if (!response.ok) throw Error("DeepSeek HTTP " + response.status);
      pending = response
        .clone()
        .text()
        .then((text) => {
          const data = stream
            ? text
                .split(/\r?\n/)
                .filter((l) => /^data: *\{/.test(l))
                .map((l) => JSON.parse(l.slice(5)))
                .findLast((d) => d.usage)
            : JSON.parse(text);
          const u = data?.usage;
          if (
            !Number.isSafeInteger(u?.prompt_tokens) ||
            !Number.isSafeInteger(u?.completion_tokens) ||
            u.prompt_tokens < 0 || u.completion_tokens < 0 ||
            u.total_tokens !== u.prompt_tokens + u.completion_tokens ||
            u.total_tokens < 1
          )
            throw Error("Unknown usage");
          const record = {
            stage,
            ...info.tag,
            model: data.model,
            input: u.prompt_tokens,
            output: u.completion_tokens,
            hit: u.prompt_cache_hit_tokens ?? 0,
          };
          if (!stream) {
            record.finish = data.choices[0].finish_reason;
            record.result = data.choices[0].message.content;
            info.result = record.result;
            info.catalog = JSON.parse(payload.messages[1].content).notes;
          }
          input += record.input;
          output += record.output;
          writeFileSync(slot + ".json", JSON.stringify(record), { flag: "wx", mode: 0o600 });
        })
        .catch((e) => {
          error = e;
        });
      return response;
    } catch (e) {
      error = e;
      throw e;
    }
  };
  return {
    begin(tag) {
      const old = receipts.filter((r) => r.arm === tag.arm && r.index === tag.index && r.type === tag.type);
      if (old.length) {
        assert.ok(
          tag.type === "organizer" && old.length === 1 && old[0].result,
          "Cannot resend a chat or uncertain call"
        );
      }
      current = { tag, replay: old[0] };
      return current;
    },
    finish,
    totals: () => ({ used, input, output }),
  };
}
