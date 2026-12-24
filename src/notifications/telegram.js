import { decryptCredential } from "../capabilities/credentials.js";
import { database } from "../database/client.js";
import { RequestError } from "../workbench/request.js";
import { DeliveryError, rateLimited } from "./delivery.js";

export const telegramBinding = (workspace) => `telegram:${workspace}`;

export function telegramCredential(token, chatId) {
  if (
    typeof token !== "string" ||
    !/^[1-9]\d{0,19}:[a-zA-Z0-9_-]{30,128}$/.test(token) ||
    typeof chatId !== "string" ||
    chatId === token.split(":")[0] ||
    !/^-?[1-9]\d{0,15}$/.test(chatId) ||
    !Number.isSafeInteger(Number(chatId))
  ) {
    throw new RequestError("invalidCredential", 400);
  }
  return { token, chatId };
}

// Next and the Worker may install different global dispatchers. Route only
// Telegram through the operator-configured proxy and never fall back to direct.
let proxy;
async function postTelegram(url, options) {
  const address = process.env.TELEGRAM_HTTPS_PROXY;
  if (!address) return fetch(url, options);
  const { ProxyAgent, fetch: send } = await import("undici");
  proxy ??= new ProxyAgent(address);
  return send(url, { ...options, dispatcher: proxy });
}

export async function sendTelegram(credential, text) {
  const { token, chatId } = telegramCredential(credential.token, credential.chatId);
  // The URL contains the token. Never propagate fetch errors or provider messages.
  let response;
  try {
    response = await postTelegram(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
    });
  } catch (error) {
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(error.cause?.code))
      throw new DeliveryError("retrying", "connectFailed");
    throw new DeliveryError("unknown", error.name === "TimeoutError" ? "providerTimeout" : "responseLost");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 429 || (response.ok && data?.ok === false && data.error_code === 429))
    throw rateLimited(response, data?.parameters?.retry_after);
  if (response.status >= 500 || response.status === 408) throw new DeliveryError("unknown", "unconfirmedResponse");
  if (!response.ok || data?.ok === false)
    throw new DeliveryError("failed", response.status === 401 ? "invalidCredential" : "providerRejected");
  if (data?.ok !== true || String(data.result?.chat?.id) !== chatId || !Number.isInteger(data.result?.message_id))
    throw new DeliveryError("unknown", "invalidResponse");
}

export async function notifyWorkspaceByTelegram(workspace, text, revision) {
  const {
    rows: [row],
  } = await database().query(
    `SELECT ciphertext FROM p5_telegram_credentials
    WHERE workspace_id=$1 AND enabled AND verified AND revision=$2
      AND (workbench_scope.runtime_config()->'capabilities'->>'telegram')::boolean`,
    [workspace, revision],
  );
  if (!row) throw new RequestError("connectionDisabled", 409);
  let credential;
  try {
    credential = JSON.parse(decryptCredential(telegramBinding(workspace), row.ciphertext));
  } catch {
    throw new DeliveryError("failed", "invalidCredential");
  }
  await sendTelegram(credential, text);
}
