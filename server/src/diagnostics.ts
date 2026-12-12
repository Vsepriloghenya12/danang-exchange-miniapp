import { randomUUID } from "node:crypto";
import type { Request, Response, NextFunction } from "express";

type Fields = Record<string, string | number | boolean | undefined>;

export function appLog(level: "info" | "warn" | "error", event: string, fields: Fields = {}) {
  console[level](JSON.stringify({ event, ...fields }));
}

export function errorDetails(error: unknown): Fields {
  if (!error || typeof error !== "object") return { errorType: "unknown" };
  const { name, code, cause } = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const errorType = typeof name === "string" && /^(?:[A-Za-z]{0,40}Error|DOMException)$/.test(name) ? name : "unknown";
  const rawCode = code ?? cause?.code;
  const errorCode = typeof rawCode === "string" && /^(?:[0-9A-Z]{5}|E[A-Z]{3,24}|UND_ERR_[A-Z_]{1,24})$/.test(rawCode) ? rawCode : undefined;
  return { errorType, errorCode };
}

export function telegramDetails(reply: unknown): Fields {
  if (!reply || typeof reply !== "object") return { reason: "invalid_telegram_response" };
  const { error_code, description, parameters } = reply as {
    error_code?: unknown; description?: unknown; parameters?: { retry_after?: number; migrate_to_chat_id?: number };
  };
  const details = typeof description === "string" ? description : "";
  const reason = parameters?.migrate_to_chat_id ? "group_migrated"
    : error_code === 429 ? "rate_limited"
    : error_code === 401 ? "bot_token_rejected"
    : /chat not found/i.test(details) ? "chat_not_found"
    : /not a member|kicked/i.test(details) ? "bot_not_in_group"
    : /not enough rights|forbidden|restricted/i.test(details) ? "posting_forbidden"
    : /message is too long|caption is too long/i.test(details) ? "message_too_long"
    : "telegram_rejected";
  return {
    reason,
    telegramCode: typeof error_code === "number" ? error_code : undefined,
    retryAfterSeconds: Number.isFinite(parameters?.retry_after) ? parameters?.retry_after : undefined,
  };
}

export function logApiRequest(req: Request, res: Response, next: NextFunction) {
  const traceId = randomUUID();
  const start = Date.now();
  res.locals.traceId = traceId;
  res.setHeader("x-request-id", traceId);
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    const code = (body as { error?: unknown } | null)?.error;
    if (typeof code === "string") {
      res.locals.appError = /^[a-z][a-z0-9_]{1,59}$/.test(code) ? code
        : code === "No initData" ? "missing_telegram_auth" : "unclassified";
    }
    return json(body);
  };
  const log = (aborted: boolean) => {
    const ms = Date.now() - start;
    const status = res.statusCode;
    if (!aborted && status < 400 && ms < 1_000) return;
    const route = typeof req.route?.path === "string" ? req.route.path : "unmatched";
    appLog(status >= 500 ? "error" : "warn", "api_request", {
      traceId, method: req.method, route, status, ms, aborted, code: res.locals.appError,
    });
  };
  res.once("finish", () => log(false));
  res.once("close", () => { if (!res.writableFinished) log(true); });
  next();
}

const clientEvents = new Set(["script_error", "unhandled_rejection", "referrals_load_failed", "exchange_submit_failed"]);
let clientLogWindow = 0;
let clientLogCount = 0;

export function logClientReport(req: Request, res: Response) {
  const { kind, errorType, asset, line } = req.body ?? {};
  if (!clientEvents.has(kind)) return res.sendStatus(400);
  const now = Date.now();
  if (now - clientLogWindow >= 60_000) {
    clientLogWindow = now;
    clientLogCount = 0;
  }
  if (clientLogCount >= 100) return res.sendStatus(204);
  clientLogCount += 1;
  appLog("warn", "client_error", {
    kind, ...errorDetails({ name: errorType }),
    asset: typeof asset === "string" && /^[A-Za-z0-9_-]{1,100}\.js$/.test(asset) ? asset : undefined,
    line: Number.isInteger(line) && line > 0 && line <= 1_000_000 ? line : undefined,
  });
  return res.sendStatus(204);
}
