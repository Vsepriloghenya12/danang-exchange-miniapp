import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { Agent } from "undici";
import { getPool, HAS_DATABASE } from "./db.js";
import { appLog, errorDetails, telegramDetails } from "./diagnostics.js";
import {
  BROADCAST_ACTIVITIES, BROADCAST_AUDIENCES, BROADCAST_PERIODS, BROADCAST_STATUSES, usesBroadcastPeriod,
  type BroadcastFilter, type BroadcastSegment,
} from "./domain/broadcastAudience.js";
import { normalizeStatus, readStore, normUsername } from "./store.js";

const production = "1388847b-0687-4408-baee-eb90d31ddfb0";
const mediaTypes = new Map([
  ["image/jpeg", { field: "photo", filename: "news.jpg", limit: 10 }],
  ["image/png", { field: "photo", filename: "news.png", limit: 10 }],
  ["video/mp4", { field: "video", filename: "news.mp4", limit: 50 }],
]);

const parseMultipart = express.raw({ type: "multipart/form-data", limit: "51mb", inflate: false });
const parseLegacyJson = express.json({ limit: "15mb", inflate: false });
// A closed idle connection must not interfere with a new Telegram send.
const broadcastDispatcher = new Agent({ connections: 2, pipelining: 0, allowH2: false });

export function isBroadcastUpload(req: Request) {
  return req.method === "POST" && /^\/api\/admin\/broadcasts(?:\/test)?\/?$/i.test(req.path);
}

export function parseBroadcastUpload(req: Request, res: Response, next: NextFunction) {
  const parser = req.is("multipart/form-data") ? parseMultipart : parseLegacyJson;
  parser(req, res, (error?: { status?: number }) => {
    if (!error) { next(); return; }
    if (error.status === 413) {
      res.status(413).json({ ok: false, error: "Файл превышает лимит Telegram. Фото до 10 МБ, видео до 50 МБ." });
      return;
    }
    res.status(400).json({ ok: false, error: "Не удалось прочитать сообщение или файл." });
  });
}

export const broadcastsAvailable = () => HAS_DATABASE &&
  (!process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_ENVIRONMENT_ID === production);
const botId = (token: string) => token.split(":")[0];

export class BroadcastInputError extends Error {}

export function parseBroadcastFilter(value: unknown, period: unknown, statusesValue?: unknown): BroadcastFilter {
  const segment = value ?? "all";
  if (typeof segment !== "string" || !Object.hasOwn(BROADCAST_AUDIENCES, segment)) {
    throw new BroadcastInputError("Выберите аудиторию рассылки.");
  }
  const selected = segment as BroadcastSegment;
  const filter: BroadcastFilter = { segment: selected };
  if (statusesValue != null) {
    if (typeof statusesValue !== "string" || !BROADCAST_ACTIVITIES.some(activity => activity === selected)) {
      throw new BroadcastInputError("Проверьте выбранные статусы и фильтр активности.");
    }
    const requested = statusesValue === "" ? [] : statusesValue.split(",");
    if (!requested.every(status => BROADCAST_STATUSES.some(value => value === status))) {
      throw new BroadcastInputError("Проверьте выбранные статусы клиентов.");
    }
    filter.statuses = BROADCAST_STATUSES.filter(status => requested.includes(status));
  }
  if (usesBroadcastPeriod(selected)) {
    const days = BROADCAST_PERIODS.find(days => period === days || period === String(days));
    if (!days) throw new BroadcastInputError("Выберите период для этой аудитории.");
    filter.days = days;
  }
  return filter;
}

export async function broadcastAudience(ownerIds: number[], filter: BroadcastFilter) {
  const store = await readStore();
  const staff = new Set([...ownerIds, ...(store.config.adminTgIds ?? [])]);
  const blacklist = new Set((store.config.blacklistUsernames ?? []).map(normUsername));
  const eligible = Object.values(store.users)
    .filter(user => Number.isSafeInteger(user.tg_id) && user.tg_id > 0 && !staff.has(user.tg_id) &&
      !(user.username && blacklist.has(normUsername(user.username))));
  const { segment, days, statuses } = filter;
  const now = Date.now();
  const cutoff = now - (days ?? 0) * 86_400_000;
  const lastExchange = new Map<number, number>();
  if (segment === "opened_no_exchange" || segment === "inactive") {
    for (const request of store.requests) {
      if (request.state !== "done") continue;
      const completedAt = [request.funds_received_at, request.state_updated_at, request.created_at]
        .map(date => Date.parse(date ?? "")).find(Number.isFinite);
      if (completedAt !== undefined && completedAt > (lastExchange.get(request.from.id) ?? -Infinity)) {
        lastExchange.set(request.from.id, completedAt);
      }
    }
  }
  let viewers = new Set<number>();
  if (segment === "rates" || segment === "opened_no_exchange") {
    const viewingRates = segment === "rates";
    const { rows } = await getPool().query<{ tg_id: string }>(
      `SELECT DISTINCT tg_id FROM app_events
       WHERE event_name = $1 AND ts >= $2 AND ts <= $3 AND tg_id IS NOT NULL
         AND (NOT $4::boolean OR props->>'surface' = 'all')`,
      [viewingRates ? "rates_view" : "app_open", new Date(cutoff), new Date(now), viewingRates],
    );
    viewers = new Set(rows.map(row => Number(row.tg_id)));
  }
  const matching = eligible.filter(user => {
    if (statuses && !statuses.includes(normalizeStatus(user.status))) return false;
    const last = lastExchange.get(user.tg_id);
    switch (segment) {
      case "all": return true;
      case "standard":
      case "silver":
      case "gold": return normalizeStatus(user.status) === segment;
      case "rates": return viewers.has(user.tg_id);
      case "opened_no_exchange": return viewers.has(user.tg_id) && (last === undefined || last < cutoff);
      case "inactive": return last !== undefined && last < cutoff;
    }
  });
  const recipients = [...new Set(matching.map(user => user.tg_id))].sort((a, b) => a - b);
  const keyParts = statuses ? [segment, days, recipients, statuses] : [segment, days, recipients];
  const audienceKey = createHash("sha256").update(JSON.stringify(keyParts)).digest("hex");
  return { recipients, audienceKey };
}

export async function readBroadcastUpload(req: Request) {
  if (!req.is("multipart/form-data")) return { body: req.body as Record<string, unknown> };
  let form: FormData;
  try {
    form = await new Response(new Uint8Array(req.body), {
      headers: { "content-type": String(req.get("content-type")) },
    }).formData();
  } catch {
    throw new BroadcastInputError("Не удалось прочитать вложение.");
  }
  req.body = undefined;
  const file = form.get("file");
  if (typeof file === "string") throw new BroadcastInputError("Выберите JPG, PNG или видео MP4.");
  const body: Record<string, unknown> = {
    id: form.get("id"), text: form.get("text"), buttonLabel: form.get("buttonLabel"), buttonUrl: form.get("buttonUrl"),
    expectedAudience: Number(form.get("expectedAudience")),
    segment: form.get("segment"), days: form.get("days"), statuses: form.get("statuses"), audienceKey: form.get("audienceKey"),
  };
  return { body, file };
}

function mediaSpec(mime: string, size: number) {
  const spec = mediaTypes.get(mime);
  if (!spec) throw new BroadcastInputError("Выберите JPG, PNG или видео MP4.");
  if (!size) throw new BroadcastInputError("Выбранный файл пуст.");
  if (size > spec.limit * 1024 * 1024) throw new BroadcastInputError(`Telegram принимает этот тип файла до ${spec.limit} МБ.`);
}

async function parseBroadcast(body: Record<string, unknown> | undefined, file?: File | null) {
  if (typeof body?.id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id)) {
    throw new BroadcastInputError("Не удалось определить номер рассылки. Откройте предпросмотр заново.");
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const label = typeof body.buttonLabel === "string" ? body.buttonLabel.trim() : "";
  const link = typeof body.buttonUrl === "string" ? body.buttonUrl.trim() : "";
  if ((label || link) && (!label || label.length > 64 || !link || link.length > 2048)) {
    throw new BroadcastInputError("Укажите название кнопки до 64 символов и ссылку.");
  }
  let buttonUrl: string | undefined;
  if (link) {
    try {
      const url = new URL(link);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error();
      buttonUrl = url.href;
    } catch {
      throw new BroadcastInputError("Ссылка кнопки должна начинаться с https://.");
    }
  }
  let media: Buffer | null = null;
  let mime: string | null = null;
  if (file) {
    mime = file.type;
    mediaSpec(mime, file.size);
    media = Buffer.from(await file.arrayBuffer());
  } else if (body.media) {
    const match = typeof body.media === "string" && /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.media);
    if (!match) throw new BroadcastInputError("Выберите JPG, PNG или видео MP4.");
    media = Buffer.from(match[2], "base64");
    mime = match[1];
    mediaSpec(mime, media.length);
  }
  const max = media ? 1024 : 4096;
  if (!text && !media) throw new BroadcastInputError("Введите текст или добавьте файл.");
  if (text.length > max) throw new BroadcastInputError(`Максимум ${max} символов для этого сообщения.`);
  const payload = { text, ...(buttonUrl ? { button: { text: label, url: buttonUrl } } : {}) };
  return { id: body.id, payload, media, mime };
}

export async function listBroadcasts(token: string) {
  const { rows } = await getPool().query(
    `SELECT id, created_at, left(payload->>'text', 120) AS text, state, sent, failed, unavailable, unknown,
       cardinality(recipients) AS total, reason, payload->'audience' AS audience
     FROM app_broadcasts WHERE bot_id=$1 ORDER BY created_at DESC LIMIT 15`, [botId(token)]
  );
  return rows;
}

export async function queueBroadcast(token: string, ownerIds: number[], body: Record<string, unknown>, file?: File | null) {
  const message = await parseBroadcast(body, file);
  const db = getPool();
  const bot = botId(token);
  const existing = await db.query("SELECT id FROM app_broadcasts WHERE id=$1 AND bot_id=$2", [message.id, bot]);
  if (existing.rows.length) return message.id;
  const filter = parseBroadcastFilter(body.segment, body.days, body.statuses);
  const { recipients, audienceKey } = await broadcastAudience(ownerIds, filter);
  if (!recipients.length) throw new BroadcastInputError("Нет клиентов для рассылки.");
  const hasPreviewKey = body.segment != null || body.days != null || body.statuses != null || body.audienceKey != null;
  if (body.expectedAudience !== recipients.length || (hasPreviewKey && body.audienceKey !== audienceKey)) {
    throw new BroadcastInputError("Список получателей изменился. Вернитесь к форме и откройте предпросмотр заново.");
  }
  try {
    await db.query(
      `INSERT INTO app_broadcasts (id, bot_id, payload, media, mime, recipients)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING`,
      [message.id, bot, { ...message.payload, audience: filter }, message.media, message.mime, recipients],
    );
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new BroadcastInputError("Предыдущая рассылка ещё идёт.");
    throw error;
  }
  appLog("info", "broadcast_queued", {
    broadcastId: message.id, recipients: recipients.length,
    segment: filter.segment, days: filter.days, statuses: filter.statuses?.join(","),
  });
  return message.id;
}

type Job = {
  id: string;
  payload: { text: string; button?: { text: string; url: string } };
  media: Buffer | null;
  mime: string | null;
  file_id: string | null;
  recipients: string[];
  next_index: number;
  consecutive_unknown: number;
};
type Outcome = { state: "sent" | "unavailable" | "failed" | "unknown" | "retry" | "halt"; fileId?: string; reason?: string; retryAfter?: number };
type Delivery = Outcome & {
  method: "sendPhoto" | "sendVideo" | "sendMessage";
  mediaBytes?: number;
  httpStatus?: number;
};

export async function sendBroadcastTest(token: string, recipient: number, body: Record<string, unknown>, file?: File | null) {
  const message = await parseBroadcast(body, file);
  return deliver(token, {
    ...message, file_id: null, recipients: [String(recipient)], next_index: 0, consecutive_unknown: 0,
  });
}

async function deliver(token: string, job: Job): Promise<Delivery> {
  const spec = job.mime ? mediaTypes.get(job.mime) : undefined;
  const field = spec?.field;
  const method = field === "photo" ? "sendPhoto" : field === "video" ? "sendVideo" : "sendMessage";
  const context = { method, mediaBytes: job.media?.length } as const;
  const args: Record<string, unknown> = {
    chat_id: job.recipients[job.next_index],
    ...(field ? { caption: job.payload.text } : { text: job.payload.text, link_preview_options: { is_disabled: true } }),
    ...(job.payload.button ? { reply_markup: { inline_keyboard: [[job.payload.button]] } } : {}),
  };
  let init: RequestInit;
  if (field && spec && !job.file_id && job.media) {
    const form = new FormData();
    for (const [key, value] of Object.entries(args)) form.append(key, typeof value === "string" ? value : JSON.stringify(value));
    form.append(field, new Blob([new Uint8Array(job.media)], { type: job.mime! }), spec.filename);
    init = { body: form };
  } else {
    if (field) {
      if (!job.file_id) return { ...context, state: "halt", reason: "missing_media" };
      args[field] = job.file_id;
    }
    init = { headers: { "content-type": "application/json" }, body: JSON.stringify(args) };
  }
  try {
    const request: RequestInit & { dispatcher: Agent } = {
      ...init, method: "POST", dispatcher: broadcastDispatcher,
      signal: AbortSignal.timeout(field && !job.file_id ? 100_000 : 10_000),
    };
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, request);
    const responseContext = { ...context, httpStatus: response.status };
    const reply = await response.json().catch(() => null);
    if (response.ok && reply?.ok && Number.isInteger(reply.result?.message_id)) {
      const fileId = field === "photo" ? reply.result.photo?.at(-1)?.file_id
        : field === "video" ? reply.result.video?.file_id : undefined;
      return { ...responseContext, state: "sent", fileId: typeof fileId === "string" ? fileId : undefined };
    }
    const info = telegramDetails(reply);
    const reason = String(info.reason);
    const code = Number(info.telegramCode || response.status);
    if (code === 429) return { ...responseContext, state: "retry", retryAfter: Math.max(1, Number(info.retryAfterSeconds) || 30), reason };
    if (code === 403 || reason === "chat_not_found") return { ...responseContext, state: "unavailable", reason };
    if (code === 400 || code === 401) return { ...responseContext, state: "halt", reason };
    if (!reply || code >= 500 || reply.ok) return { ...responseContext, state: "unknown", reason };
    return { ...responseContext, state: "failed", reason };
  } catch (error) {
    const details = errorDetails(error);
    return { ...context, state: "unknown", reason: String(details.errorCode || details.errorType) };
  }
}

export function startBroadcastWorker(token: string) {
  if (!broadcastsAvailable()) return;
  const bot = botId(token);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const db = getPool();
    let client;
    let locked = false;
    let broken = false;
    const onConnectionError = () => { broken = true; };
    try {
      const exists = await db.query("SELECT 1 FROM app_broadcasts WHERE bot_id=$1 AND state='running' AND retry_at<=now() LIMIT 1", [bot]);
      if (!exists.rows.length) return;
      client = await db.connect();
      client.once("error", onConnectionError);
      locked = (await client.query("SELECT pg_try_advisory_lock(193561402, hashtext($1)) AS locked", [bot])).rows[0].locked;
      if (!locked) return;
      // The previous worker may have died after Telegram accepted the message.
      // Keep that delivery as unknown rather than sending the same message twice.
      await client.query(
        `UPDATE app_broadcasts SET next_index=next_index+1, in_flight=false, unknown=unknown+1
         WHERE bot_id=$1 AND state='running' AND in_flight`, [bot]
      );
      const selected = await client.query(
        `SELECT id, payload, media, mime, file_id, recipients, next_index, consecutive_unknown
         FROM app_broadcasts WHERE bot_id=$1 AND state='running' AND retry_at<=now()`, [bot]
      );
      const job = selected.rows[0] as Job | undefined;
      if (!job) return;
      while (job.next_index < job.recipients.length) {
        await client.query("UPDATE app_broadcasts SET in_flight=true WHERE id=$1", [job.id]);
        const result = await deliver(token, job);
        if (result.state === "retry") {
          await client.query(
            "UPDATE app_broadcasts SET in_flight=false, retry_at=now()+$2::int*interval '1 second', reason=$3 WHERE id=$1",
            [job.id, Math.min(86_400, Math.ceil(result.retryAfter!)), result.reason],
          );
          return;
        }
        if (result.state === "halt") {
          await client.query("UPDATE app_broadcasts SET in_flight=false, state='stopped', reason=$2, media=NULL WHERE id=$1", [job.id, result.reason]);
          appLog("warn", "broadcast_stopped", { broadcastId: job.id, reason: result.reason });
          return;
        }
        job.consecutive_unknown = result.state === "unknown" ? job.consecutive_unknown + 1 : 0;
        const stopped = job.consecutive_unknown >= 5;
        await client.query(
          `UPDATE app_broadcasts SET in_flight=false, next_index=next_index+1, consecutive_unknown=$6,
             sent=sent+($2='sent')::int, unavailable=unavailable+($2='unavailable')::int,
             failed=failed+($2='failed')::int, unknown=unknown+($2='unknown')::int,
             file_id=coalesce($3,file_id), media=CASE WHEN $3 IS NOT NULL OR $5 THEN NULL ELSE media END,
             state=CASE WHEN $5 THEN 'stopped' ELSE state END, reason=$4 WHERE id=$1`,
          [job.id, result.state, result.fileId ?? null, stopped ? "telegram_unavailable" : result.reason ?? null, stopped, job.consecutive_unknown],
        );
        if (stopped) {
          appLog("warn", "broadcast_stopped", { broadcastId: job.id, reason: "telegram_unavailable" });
          return;
        }
        if (result.fileId) { job.file_id = result.fileId; job.media = null; }
        job.next_index++;
        if (job.next_index < job.recipients.length) await delay(125);
      }
      await client.query("UPDATE app_broadcasts SET state='done', media=NULL, reason=NULL WHERE id=$1", [job.id]);
      appLog("info", "broadcast_finished", { broadcastId: job.id });
    } catch (error) {
      broken = true;
      appLog("error", "broadcast_worker_error", errorDetails(error));
    } finally {
      if (client) {
        if (locked && !broken) {
          try { await client.query("SELECT pg_advisory_unlock(193561402, hashtext($1))", [bot]); }
          catch { broken = true; }
        }
        client.removeListener("error", onConnectionError);
        client.release(broken);
      }
      running = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, 2_500);
  timer.unref();
}
