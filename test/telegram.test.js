import assert from "node:assert/strict";
import { test } from "node:test";
import { sendTelegram, telegramCredential } from "../src/notifications/telegram.js";

delete process.env.TELEGRAM_HTTPS_PROXY;
const token = "123456:" + "A".repeat(35);
const target = telegramCredential(token, "-123456");

test("Telegram only accepts bot tokens and explicit numeric recipients", () => {
  for (const value of [token + "/redirect", "https://example.test", "bad", null])
    assert.throws(() => telegramCredential(value, "1"), /invalidCredential/);
  for (const id of ["@alias", "123456", "0", "1?x=1", "-01", "9999999999999999", 123])
    assert.throws(() => telegramCredential(token, id), /invalidCredential/);
  assert.equal(telegramCredential(token, "12").chatId, "12");
});

test("Telegram posts plain text to a fixed endpoint and verifies the receipt", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bot" + token + "/sendMessage");
    assert.equal(options.redirect, "error");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), {
      text: "example",
      chat_id: "-123456",
      link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true, result: { message_id: 1, chat: { id: -123456 } } });
  });
  await sendTelegram(target, "example");
});

test("Telegram respects retry hints and never retries ambiguous POSTs or leaks tokens", async (t) => {
  const mock = t.mock.method(globalThis, "fetch");
  for (const [status, result, outcome, seconds] of [
    [429, { ok: false, parameters: { retry_after: 30 } }, "retrying", 30],
    [429, { ok: false, parameters: { retry_after: 2 } }, "retrying", 10],
    [200, { ok: false, error_code: 429, parameters: { retry_after: 24 } }, "retrying", 24],
    [403, { ok: false, description: token }, "failed", 0],
    [401, { ok: false }, "failed", 0],
    [200, { ok: false }, "failed", 0],
    [408, {}, "unknown", 0],
    [502, { ok: false, error_code: 429 }, "unknown", 0],
    [200, { ok: true, result: { message_id: 1, chat: { id: 5 } } }, "unknown", 0],
    [200, null, "unknown", 0],
    [0, null, "unknown", 0],
  ]) {
    mock.mock.mockImplementation(async () => {
      if (!status) throw new Error(token);
      return Response.json(result, { status, headers: { "Retry-After": "10" } });
    });
    await assert.rejects(sendTelegram(target, "example"), (error) => {
      assert.equal(error.outcome, outcome);
      assert.equal(error.retryAfter, seconds);
      assert(!JSON.stringify(error).includes(token) && !error.stack.includes(token));
      return true;
    });
  }
});

test("Telegram proxy is used without direct fallback or token disclosure to CONNECT", async (t) => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const server = createServer();
  const targets = [];
  server.on("connect", (request, socket) => {
    targets.push(request.url);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    delete process.env.TELEGRAM_HTTPS_PROXY;
    server.close();
  });
  process.env.TELEGRAM_HTTPS_PROXY = "http://127.0.0.1:" + server.address().port;
  const direct = t.mock.method(globalThis, "fetch", assert.fail);
  await assert.rejects(sendTelegram(target, "example"), /connectionFailed/);
  assert.equal(direct.mock.callCount(), 0);
  assert.deepEqual(targets, ["api.telegram.org:443"]);
});
