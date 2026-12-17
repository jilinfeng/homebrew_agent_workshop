// Only loaded by check.sh --telegram. Never forward provider requests.
import assert from "node:assert/strict";
assert.equal(process.env.P5_TEST_URL, "http://127.0.0.1:39541");
assert.equal(new URL(process.env.DATABASE_URL).hostname, "127.0.0.1");
const original = globalThis.fetch;
let limited = true;
globalThis.fetch = async (input, options) => {
  const url = new URL(input.url ?? input);
  if (url.hostname === "open.feishu.cn") return Response.json({ code: 0 });
  if (url.hostname !== "api.telegram.org") return original(input, options);
  const request = new Request(input, options);
  const data = await request.json();
  assert.equal(data.link_preview_options.is_disabled, true);
  assert.equal(data.chat_id, "-100123456");
  if (!data.text.includes("连接测试")) {
    assert.match(
      data.text,
      /^Agent 工作台 · (聊天|定时任务) · (等待人工确认|运行失败|运行完成)\nhttp:\/\/127\.0\.0\.1:39541\/\?notice=[0-9a-f-]{36}$/,
    );
    if (limited) {
      limited = false;
      return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 30 } }, { status: 429 });
    }
  }
  return Response.json({ ok: true, result: { message_id: 1, chat: { id: Number(data.chat_id) } } });
};
