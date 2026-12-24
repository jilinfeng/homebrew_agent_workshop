import { RequestError } from "../workbench/request.js";

export class DeliveryError extends RequestError {
  constructor(outcome, code, retryAfter = 0) {
    super("connectionFailed", 502);
    this.outcome = outcome;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function rateLimited(response, seconds) {
  const header = response.headers.get("retry-after");
  const wait =
    header && !/^\d+$/.test(header) ? Math.ceil((Date.parse(header) - Date.now()) / 1000) : Number(header);
  const delay = Math.max(0, Number.isInteger(seconds) ? seconds : 0, Number.isFinite(wait) ? wait : 0);
  return new DeliveryError("retrying", "rateLimited", Math.min(delay, 2147483647));
}
