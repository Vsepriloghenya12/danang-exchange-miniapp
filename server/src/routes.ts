import express from "express";
import { randomUUID } from "node:crypto";
import { broadcastAudience, BroadcastInputError, broadcastsAvailable, listBroadcasts, parseBroadcastFilter, parseBroadcastUpload, queueBroadcast, readBroadcastUpload, sendBroadcastTest } from "./broadcast.js";
import { appLog, errorDetails, logApiRequest, logClientReport, telegramDetails } from "./diagnostics.js";
import { minimumVndSellAmount } from "./domain/exchangeMinimum.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { listCanonicalBankIcons, normalizeBankIcons, normalizeContactBanks } from "./bankIcons.js";
import { USER_STATUS_LABELS_RU, type UserStatus } from "./domain/status.js";
import { BONUS_CURRENCIES, MARKUP_DIRECTION_KEYS, directionKey, type CrossRates, type PairMarkup } from "./domain/exchange.js";
import { formatAmount } from "./format.js";
import { activitySession, clientActivity, loadActivityReport, recordActivity } from "./activity.js";
import { captureCoinQuote, changeRequestState, migrateLegacyBonuses, ownerReferralReport, prepareReferralRequest, previewCashCoin, recordBonusCredit, recordBonusPayout, recordTestBonusCredit, referralSummary, repriceCashCoinRequest, requestBonusAmounts, welcomeAvailable, REFERRAL_TERMS } from "./referrals.js";
import {
  readStore,
  mutateStore,
  upsertUserFromTelegram,
  upsertContactRecord,
  defaultBonuses,
  defaultGFormulas,
  normUsername,
  findContact,
  type RequestState,
  type StoredRequest,
  type StoredReview,
  type ReviewState,
  type BonusesConfig,
  type BonusesTier,
  normalizeStatus,
  parseStatusInput
} from "./store.js";
import { validateTelegramInitData } from "./telegramValidate.js";
import { getMarketSnapshot } from "./marketRates.js";
import { HAS_DATABASE, ensureSchema, getPool } from "./db.js";
import { setUserStatus, notifyStatusChange, type StatusChange } from "./userStatus.js";
import { loyaltyVolume, promoteLoyaltyStatus } from './loyalty.js';
import { parsePublishChatId, publishChatId, publishTextHtml, publishErrorMessage } from "./publish.js";



type ReceiveMethod = "cash" | "transfer" | "atm";
type Currency = "RUB" | "USD" | "USDT" | "VND" | "EUR" | "THB" | "KZT";

type PublicReview = {
  id: string;
  created_at: string;
  text: string;
  displayName: string;
  anonymous: boolean;
  company_reply?: { text: string; created_at: string };
};

function fmtReqAmount(cur: Currency, n: number): string {
  if (!Number.isFinite(n)) return String(n);
  return formatAmount(cur, n);
}


function appendSupportDialogMessage(dialog: any, msg: { from: "manager" | "client"; text: string; created_at?: string; manager_tg_id?: number; manager_name?: string }) {
  const created_at = String(msg.created_at || new Date().toISOString());
  const next = Array.isArray(dialog?.messages) ? [...dialog.messages] : [];
  next.push({
    id: randomUUID(),
    from: msg.from,
    text: String(msg.text || "").trim(),
    created_at,
    manager_tg_id: Number.isFinite(Number(msg.manager_tg_id)) ? Number(msg.manager_tg_id) : undefined,
    manager_name: typeof msg.manager_name === "string" ? msg.manager_name : undefined
  });
  return next.filter((m: any) => m && m.text).slice(-100);
}

function computeSupportDialogStats(dialog: any) {
  const messages = Array.isArray(dialog?.messages) ? dialog.messages : [];
  const clientMessages = messages.filter((m: any) => m?.from === "client");
  const clientMessageCount = clientMessages.length;
  const readAt = Date.parse(String(dialog?.manager_read_at || ""));
  const unreadCount = Number.isFinite(readAt)
    ? clientMessages.filter((m: any) => Date.parse(String(m?.created_at || "")) > readAt).length
    : clientMessageCount;
  return {
    clientMessageCount,
    unreadCount,
    hasClientMessages: clientMessageCount > 0,
    lastClientText: typeof dialog?.last_client_text === "string" ? dialog.last_client_text : ""
  };
}

function enrichRequestsWithSupport(requests: any[], supportDialogs: Record<string, any> | undefined) {
  const dialogs = supportDialogs || {};
  return (requests || []).map((r: any) => {
    const tgId = Number(r?.from?.id || 0);
    const dialog = Number.isFinite(tgId) && tgId > 0 ? dialogs[String(tgId)] : undefined;
    const stats = computeSupportDialogStats(dialog);
    return {
      ...r,
      supportClientMessageCount: stats.clientMessageCount,
      supportUnreadCount: stats.unreadCount,
      supportHasClientMessages: stats.hasClientMessages,
      supportLastClientText: stats.lastClientText || undefined
    };
  });
}

const requestStateLabel: Record<RequestState, string> = {
  in_progress: "в работе",
  done: "готова",
  canceled: "отклонена",
  new: "в работе" // legacy
};

function parseRequestState(s: any): RequestState | null {
  const v = String(s ?? "").toLowerCase().trim();
  if (!v) return null;
  // legacy alias: treat "new" as "in_progress" (в работе)
  if (["new", "принята", "новая", "создана"].includes(v)) return "in_progress";
  if (["in_progress", "inprogress", "process", "в работе", "вработе"].includes(v)) return "in_progress";
  if (["done", "готово", "готова", "выполнена"].includes(v)) return "done";
  if (["canceled", "cancelled", "отменена", "отмена"].includes(v)) return "canceled";
  return null;
}

function requestErrorStatus(message: string) {
  return message.startsWith("referral_") || message === "funds_received_required" ? 400 : message === "not_admin" ? 403 : 401;
}

function testBonusCreditsEnabled() {
  // Test balances must never be available in the production service.
  return process.env.RAILWAY_ENVIRONMENT_ID === "0f1345a1-eaec-4a5b-ac62-1b256c0de3b1" &&
    process.env.RAILWAY_SERVICE_ID === "1c1b2d05-972a-458a-b30c-606e2264e467";
}

async function readCashCoinStore(snapshot?: Awaited<ReturnType<typeof readStore>>) {
  const store = snapshot ?? await readStore();
  if (!store.bonusLedger.some(entry => entry.currency !== "CashCoin")) return store;
  return (await mutateStore(s => migrateLegacyBonuses(s))).store;
}

function isSameCurrencyVndPair(sellCurrency: Currency, buyCurrency: Currency) {
  return sellCurrency === "VND" && buyCurrency === "VND";
}

function isAllowedRequestPair(sellCurrency: Currency, buyCurrency: Currency) {
  if (sellCurrency !== buyCurrency) return true;
  return isSameCurrencyVndPair(sellCurrency, buyCurrency);
}

function allowedRequestPayMethods(sellCurrency: Currency, buyCurrency: Currency) {
  if (sellCurrency === "KZT") return new Set(["transfer"]);
  if (isSameCurrencyVndPair(sellCurrency, buyCurrency)) return new Set(["cash", "transfer"]);
  if (sellCurrency === "USDT") return new Set(["transfer"]);
  if (sellCurrency === "RUB") return new Set(["transfer"]);
  if (sellCurrency === "USD" || sellCurrency === "EUR" || sellCurrency === "THB") return new Set(["cash"]);
  return new Set(["cash", "transfer"]);
}

// Доставка (наличные) доступна на любую сумму — порог 20 000 ₽ влияет только
// на платность доставки, о чём мини-приложение предупреждает отдельно.
function allowedRequestReceiveMethods(buyCurrency: Currency) {
  if (buyCurrency === "KZT") return new Set(["transfer"]);
  if (buyCurrency === "VND") return new Set(["cash", "transfer", "atm"]);
  if (buyCurrency === "USDT") return new Set(["transfer"]);
  if (buyCurrency === "RUB") return new Set(["cash", "transfer"]);
  return new Set(["cash"]);
}

export function createApiRouter(opts: {
  botToken: string;
  ownerTgId?: number;
  ownerTgIds?: number[];
}) {
  const router = express.Router();
  router.use(logApiRequest);
  router.post("/client-diagnostics", logClientReport);

  function isOwnerId(userId: number) {
    const list = Array.isArray(opts.ownerTgIds) ? opts.ownerTgIds : [];
    if (list.length > 0) return list.includes(userId);
    if (opts.ownerTgId) return userId === opts.ownerTgId;
    return false;
  }

  let cachedBotUsername: string | null = null;
  let botUsernamePromise: Promise<string | null> | null = null;

  async function getBotUsername(): Promise<string | null> {
    if (cachedBotUsername) return cachedBotUsername;
    if (botUsernamePromise) return botUsernamePromise;
    botUsernamePromise = (async () => {
      try {
        const tgRes = await fetch(`https://api.telegram.org/bot${opts.botToken}/getMe`, { signal: AbortSignal.timeout(5_000) });
        const tgJson: any = await tgRes.json();
        const uname = tgJson?.ok ? String(tgJson?.result?.username || "") : "";
        if (uname) cachedBotUsername = uname;
        return cachedBotUsername;
      } catch {
        return null;
      } finally {
        if (!cachedBotUsername) botUsernamePromise = null;
      }
    })();
    return botUsernamePromise;
  }

  async function buildMiniAppLink(startParam: string, fallbackParams?: Record<string, string>): Promise<string> {
    const overrideTmaLink = String(process.env.TMA_LINK || "").trim();
    const explicitBotUsername = String(process.env.BOT_USERNAME || "").trim().replace(/^@+/, "");
    const webappUrl = String(process.env.WEBAPP_URL || "").trim();

    const applyStartParamToTgLink = (raw: string): string => {
      try {
        const u = new URL(raw);
        const host = String(u.hostname || "").replace(/^www\./i, "").toLowerCase();
        if (host !== "t.me" && host !== "telegram.me") return "";
        u.searchParams.set("startapp", startParam);
        return u.toString();
      } catch {
        return "";
      }
    };

    const overrideLink = overrideTmaLink ? applyStartParamToTgLink(overrideTmaLink) : "";
    if (overrideLink) return overrideLink;

    if (explicitBotUsername) {
      return `https://t.me/${explicitBotUsername}?startapp=${encodeURIComponent(startParam)}`;
    }

    const uname = await getBotUsername();
    if (uname) return `https://t.me/${uname}?startapp=${encodeURIComponent(startParam)}`;

    if (webappUrl) {
      try {
        const u = new URL(webappUrl);
        u.hash = "";
        for (const [k, v] of Object.entries(fallbackParams || {})) {
          if (v) u.searchParams.set(k, v);
        }
        return u.toString();
      } catch {
        return webappUrl;
      }
    }

    return "https://t.me";
  }

  async function requireAuth(req: express.Request, readProfile = false) {
    const auth = (req.headers.authorization as string | undefined) || "";
    const initFromAuth = auth.startsWith("tma ") ? auth.slice(4) : undefined;
    const initFromHeader = req.headers["x-telegram-init-data"] as string | undefined;
    const initFromBody =
      (req.body?.initData as string | undefined) || (req.body?.init_data as string | undefined);

    const initData = initFromAuth || initFromHeader || initFromBody;
    if (!initData) throw new Error("No initData");

    const v = validateTelegramInitData(initData, opts.botToken);

    const snapshot = readProfile ? await readStore() : undefined;
    const profile = snapshot?.users[String(v.user.id)];
    const needsAttribution = /^ref_\d+$/.test(v.raw.start_param || "") && !profile?.referred_by;
    const canReuse = !!profile?.referral_code && !needsAttribution;
    const up = canReuse ? profile : await upsertUserFromTelegram(v.user, v.raw.start_param);
    const status = (up?.status ?? "standard") as UserStatus;
    const isOwner = isOwnerId(v.user.id);

    const store = (canReuse ? snapshot : undefined) ?? await readStore();
    const adminIds = Array.isArray((store.config as any)?.adminTgIds) ? (store.config as any).adminTgIds : [];
    const isAdmin = adminIds.includes(v.user.id);

    const bl = Array.isArray((store.config as any)?.blacklistUsernames)
      ? ((store.config as any).blacklistUsernames as any[])
      : [];
    const uname = normUsername(v.user.username);
    const blockedRaw = !!uname && bl.map((x) => normUsername(String(x)) || "").includes(uname);
    // Blacklist should not lock out staff/owner.
    const blocked = !isOwner && !isAdmin && blockedRaw;

    return { user: v.user, status, isOwner, isAdmin, blocked, store };
  }

  // Admin access for a standalone PC dashboard.
  // If ADMIN_WEB_KEY is set, requests with header `x-admin-key: <key>` are treated as owner.
  async function requireAdmin(req: express.Request) {
    const envKey = String(process.env.ADMIN_WEB_KEY || "").trim();
    const key = String(req.headers["x-admin-key"] || "").trim();

    // If caller provided x-admin-key, never fall back to Telegram auth.
    // This avoids confusing "No initData" errors on /admin when the key is missing/wrong.
    if (key) {
      if (!envKey) throw new Error("admin_key_not_configured");
      if (key !== envKey) throw new Error("bad_admin_key");
      return {
        user: { id: 0, username: "admin", first_name: "Admin" },
        status: "standard" as UserStatus,
        isOwner: true,
        isAdmin: true
      };
    }

    // Otherwise allow Telegram owner access (if someone calls /admin API from inside the miniapp).
    return await requireAuth(req);
  }

  async function requireStaff(req: express.Request) {
    const a = await requireAuth(req);
    if (!a.isAdmin) throw new Error("not_admin");
    return a;
  }

  const broadcastOwners = [...new Set([...(opts.ownerTgIds ?? []), opts.ownerTgId]
    .filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0))];
  let broadcastUploadBusy = false;
  const acceptBroadcastUpload: express.RequestHandler = async (req, res, next) => {
    try {
      const owner = await requireAdmin(req);
      if (!owner.isOwner) return res.status(403).json({ ok: false, error: "Рассылка доступна владельцу." });
      res.locals.broadcastOwnerId = owner.user.id;
    } catch { return res.status(401).json({ ok: false, error: "Снова войдите в админку." }); }
    if (res.destroyed) return;
    if (!broadcastsAvailable()) return res.status(503).json({ ok: false, error: "Рассылка в этом окружении недоступна." });
    if (broadcastUploadBusy) return res.status(429).json({ ok: false, error: "Дождитесь окончания предыдущей загрузки." });
    broadcastUploadBusy = true;
    res.once("close", () => { broadcastUploadBusy = false; });
    next();
  };

  router.get("/admin/broadcasts", async (req, res) => {
    try {
      if (!(await requireAdmin(req)).isOwner) return res.sendStatus(403);
    } catch { return res.sendStatus(401); }
    res.setHeader("Cache-Control", "no-store");
    if (!broadcastsAvailable()) return res.json({ ok: true, available: false, audience: 0, jobs: [] });
    try {
      const filter = parseBroadcastFilter(req.query.segment, req.query.days, req.query.statuses);
      const [{ recipients, audienceKey }, jobs] = await Promise.all([
        broadcastAudience(broadcastOwners, filter), listBroadcasts(opts.botToken),
      ]);
      return res.json({ ok: true, available: true, audience: recipients.length, audienceKey, filter, jobs });
    } catch (error) {
      if (error instanceof BroadcastInputError) return res.status(400).json({ ok: false, error: error.message });
      appLog("error", "broadcast_read_error", errorDetails(error));
      return res.status(500).json({ ok: false, error: "Не удалось загрузить рассылки." });
    }
  });

  router.post("/admin/broadcasts", acceptBroadcastUpload, parseBroadcastUpload, async (req, res) => {
    try {
      const { body, file } = await readBroadcastUpload(req);
      const id = await queueBroadcast(opts.botToken, broadcastOwners, body, file);
      return res.status(202).json({ ok: true, id });
    } catch (error) {
      if (error instanceof BroadcastInputError) return res.status(400).json({ ok: false, error: error.message });
      appLog("error", "broadcast_queue_error", errorDetails(error));
      return res.status(500).json({ ok: false, error: "Не удалось подтвердить запуск. Проверьте историю рассылок." });
    }
  });

  router.post("/admin/broadcasts/test", acceptBroadcastUpload, parseBroadcastUpload, async (req, res) => {
    const ownerId = Number(res.locals.broadcastOwnerId);
    // The shared web key can only route to the sole configured owner.
    // A Telegram sign-in identifies the actual owner when there are several.
    const recipient = ownerId > 0 ? ownerId : broadcastOwners.length === 1 ? broadcastOwners[0] : undefined;
    if (!recipient) {
      return res.status(409).json({ ok: false, error: "Войдите как владелец через Telegram, чтобы отправить тест в свой чат." });
    }
    try {
      const { body, file } = await readBroadcastUpload(req);
      const result = await sendBroadcastTest(opts.botToken, recipient, body, file);
      if (result.state === "sent") return res.json({ ok: true });
      appLog("warn", "broadcast_test_failed", {
        outcome: result.state, reason: result.reason, method: result.method,
        mediaBytes: result.mediaBytes, telegramStatus: result.httpStatus,
      });
      if (result.state === "unavailable") {
        return res.status(409).json({ ok: false, error: "Откройте личный чат с ботом и нажмите «Запустить». Если бот заблокирован, разблокируйте его." });
      }
      if (result.state === "retry") {
        const seconds = Math.ceil(result.retryAfter || 30);
        return res.status(429).json({ ok: false, error: `Telegram просит подождать ${seconds} сек. и повторить.` });
      }
      if (result.state === "unknown") {
        if (result.reason === "ECONNRESET" || result.reason === "UND_ERR_SOCKET") {
          return res.status(502).json({ ok: false, error: "Соединение с Telegram оборвалось. Если теста нет в личном чате с ботом, отправьте его ещё раз." });
        }
        return res.status(502).json({ ok: false, error: "Telegram не подтвердил отправку. Проверьте личный чат с ботом перед повтором." });
      }
      return res.status(502).json({ ok: false, error: "Telegram отклонил сообщение. Проверьте файл, текст и ссылку кнопки." });
    } catch (error) {
      if (error instanceof BroadcastInputError) return res.status(400).json({ ok: false, error: error.message });
      appLog("error", "broadcast_test_error", errorDetails(error));
      return res.status(500).json({ ok: false, error: "Не удалось отправить тест. Проверьте личный чат с ботом." });
    }
  });

  router.get("/health", async (_req, res) => res.json({ ok: true }));

  router.get("/admin/activity", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const data = await loadActivityReport(req.query.from, req.query.to, [...(opts.ownerTgIds || []), ...(opts.ownerTgId ? [opts.ownerTgId] : [])]);
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, ...data });
    } catch (e: any) {
      return res.status(e?.message === "bad_activity_range" ? 400 : 401).json({ ok: false, error: e?.message || "activity_failed" });
    }
  });

  router.get("/referrals", async (req, res) => {
    try {
      const { user, blocked, store: accountSnapshot } = await requireAuth(req, true);
      if (blocked) return res.status(403).json({ ok: false, error: "blocked" });
      const store = await readCashCoinStore(accountSnapshot);
      const username = String(process.env.BOT_USERNAME || await getBotUsername() || "").replace(/^@/, "");
      const account = store.users[String(user.id)];
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, ...referralSummary(store, user.id),
        link: username ? `https://t.me/${username}?start=ref_${account.referral_code}` : null,
        terms: REFERRAL_TERMS, referred: !!account.referred_by, rewarded: !!account.referral_reward_request_id,
        referralRejected: account.referral_rejected,
        welcomeAvailable: welcomeAvailable(store, user.id), walletQuote: captureCoinQuote(store, new Date().toISOString()),
        history: store.bonusLedger.filter(e => e.tg_id === user.id).reverse().map(({ id, cents, currency, kind, created_at, request_id }) => ({ id, cents, currency: currency || "USD", kind, created_at, request_id })),
      });
    } catch (e: any) { return res.status(401).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  router.get("/admin/referrals", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      res.setHeader("Cache-Control", "no-store");
      const store = await readCashCoinStore();
      return res.json({ ok: true, testCreditsEnabled: testBonusCreditsEnabled(), ...ownerReferralReport(store) });
    } catch (e: any) { return res.status(401).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  router.post("/admin/referrals/test-credit", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner || !testBonusCreditsEnabled()) return res.status(403).json({ ok: false, error: "referral_test_only" });
      const { result } = await mutateStore(store => recordTestBonusCredit(store, {
        id: String(req.body?.id || ""), tgId: Number(req.body?.tgId), cents: Number(req.body?.cents),
        note: String(req.body?.note || "").trim().slice(0, 300),
      }, user.id));
      return res.json({ ok: true, entry: result });
    } catch (e: any) { return res.status(String(e?.message).startsWith("referral_") ? 400 : 401).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  router.post("/admin/referrals/credit", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      if (req.body?.currency !== "CashCoin") return res.status(400).json({ ok: false, error: "referral_currency_changed" });
      const { result } = await mutateStore(store => recordBonusCredit(store, {
        id: String(req.body?.id || ""), tgId: Number(req.body?.tgId), cents: Number(req.body?.cents),
        note: String(req.body?.note || "").trim(),
      }, user.id));
      return res.json({ ok: true, entry: result });
    } catch (e: any) { return res.status(String(e?.message).startsWith("referral_") ? 400 : 401).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  router.post("/admin/referrals/payout", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      if (req.body?.currency !== "CashCoin") return res.status(400).json({ ok: false, error: "referral_currency_changed" });
      const { result } = await mutateStore(store => recordBonusPayout(store, {
        id: String(req.body?.id || ""), tgId: Number(req.body?.tgId), cents: Number(req.body?.cents),
        note: String(req.body?.note || "").trim().slice(0, 300),
      }, user.id));
      return res.json({ ok: true, entry: result });
    } catch (e: any) { return res.status(String(e?.message).startsWith("referral_") ? 400 : 401).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  // --------------------
  // Analytics events (tab opens, clicks, sessions)
  // Client sends: { name, sessionId, props, path, platform, appVersion }
  // --------------------
  router.post("/events", async (req, res) => {
    try {
      const { user, blocked } = await requireAuth(req);
      if (blocked) return res.status(403).json({ ok: false, error: "blocked" });

      await recordActivity(clientActivity(user.id, req.body));

      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(String(e?.message).startsWith("bad_event") ? 400 : 401).json({ ok: false, error: e?.message || "unauthorized" });
    }
  });

  // Basic metrics for owner/admin (requires DB)
  router.get("/metrics", async (req, res) => {
    try {
      const { isOwner, isAdmin } = await requireAuth(req);
      if (!isOwner && !isAdmin) return res.status(403).json({ ok: false, error: "forbidden" });
      if (!HAS_DATABASE) return res.json({ ok: true, db: false, note: "DATABASE_URL not set" });

      await ensureSchema();
      const pool = getPool();

      const last24 = await pool.query(
        "SELECT count(*)::int AS events, count(distinct tg_id)::int AS users FROM app_events WHERE ts > now() - interval '24 hours'"
      );
      const byEvent = await pool.query(
        "SELECT event_name, count(*)::int AS cnt FROM app_events WHERE ts > now() - interval '24 hours' GROUP BY event_name ORDER BY cnt DESC LIMIT 50"
      );

      return res.json({
        ok: true,
        db: true,
        last24: last24.rows[0],
        byEvent: byEvent.rows
      });

    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "unauthorized" });
    }
  });

  // Detailed analytics summary for owner/admin (requires DB)
  // GET /api/admin/events/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
  router.get("/admin/events/summary", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      // Disable caching to avoid 304 responses breaking JSON fetch in browsers
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      // Force a changing ETag so intermediaries/browsers never respond with 304
      res.setHeader("ETag", `"${Date.now().toString(36)}"`);

      if (!HAS_DATABASE) {
        return res.json({ ok: true, db: false, note: "DATABASE_URL not set" });
      }

      await ensureSchema();
      const pool = getPool();

      // Total users in the app (from the shared store).
      // This is different from "unique users in period".
      const store = await readStore();
      const usersObj = (store as any)?.users;
      const allUsers = usersObj && typeof usersObj === 'object' ? Object.keys(usersObj).length : 0;

      const qFrom = String((req.query as any)?.from || "").slice(0, 10);
      const qTo = String((req.query as any)?.to || "").slice(0, 10);

      // default range: last 7 days
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
      const defFromDate = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
      const defFrom = defFromDate.toISOString().slice(0, 10);

      const from = /^\d{4}-\d{2}-\d{2}$/.test(qFrom) ? qFrom : defFrom;
      const to = /^\d{4}-\d{2}-\d{2}$/.test(qTo) ? qTo : today;

      const totals = await pool.query(
        "SELECT count(*)::int AS events, count(distinct tg_id)::int AS users, count(distinct session_id)::int AS sessions FROM app_events WHERE ts >= $1::date AND ts < ($2::date + interval '1 day')",
        [from, to]
      );

      const byEvent = await pool.query(
        "SELECT event_name, count(*)::int AS cnt FROM app_events WHERE ts >= $1::date AND ts < ($2::date + interval '1 day') GROUP BY event_name ORDER BY cnt DESC LIMIT 100",
        [from, to]
      );

      const byScreen = await pool.query(
        "SELECT COALESCE(props->>'screen','') AS screen, count(*)::int AS cnt FROM app_events WHERE event_name='screen_open' AND ts >= $1::date AND ts < ($2::date + interval '1 day') GROUP BY screen ORDER BY cnt DESC",
        [from, to]
      );

      const byClick = await pool.query(
        "SELECT COALESCE(props->>'target','') AS target, count(*)::int AS cnt FROM app_events WHERE event_name='click' AND ts >= $1::date AND ts < ($2::date + interval '1 day') GROUP BY target ORDER BY cnt DESC LIMIT 200",
        [from, to]
      );

      return res.json({
        ok: true,
        db: true,
        from,
        to,
        totals: { ...(totals.rows[0] || {}), all_users: allUsers },
        byEvent: byEvent.rows,
        byScreen: byScreen.rows,
        byClick: byClick.rows
      });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Public: list bank icon filenames from webapp/public/banks (or dist/banks)
  // --------------------
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const banksCandidates = [
    path.resolve(__dirname, "../../webapp/dist/banks"),
    path.resolve(__dirname, "../../webapp/public/banks")
  ];

  router.get("/banks/icons", async (_req, res) => {
    try {
      const dir = banksCandidates.find((d) => fs.existsSync(d));
      if (!dir) return res.json({ ok: true, icons: [] });
      const icons = listCanonicalBankIcons(banksCandidates);
      return res.json({ ok: true, icons });
    } catch (e: any) {
      return res.status(500).json({ ok: false, error: e?.message || "icons_failed", icons: [] });
    }
  });

  router.post("/auth", async (req, res) => {
    try {
      const { user, status, isOwner, isAdmin, blocked } = await requireAuth(req);
      const store = await readStore();
      const adminIds = Array.isArray((store.config as any)?.adminTgIds) ? ((store.config as any).adminTgIds as number[]) : [];
      const adminTgId = adminIds[0] ?? opts.ownerTgId ?? null;
      const adminUsername = String((store.config as any)?.adminUsername || "").trim();
      const adminDeepLink = String((store.config as any)?.adminDeepLink || "").trim();
      const hasSavedContact = !!findContact(store, { tg_id: user.id, username: user.username });
      res.json({
        ok: true,
        user,
        status,
        statusLabel: USER_STATUS_LABELS_RU[status],
        isOwner,
        isAdmin,
        blocked,
        hasSavedContact,
        adminChat: {
          tgId: adminTgId,
          username: adminUsername || undefined,
          deepLink: adminDeepLink || undefined
        }
      });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.get("/me", async (req, res) => {
    try {
      const { user, status, isOwner, isAdmin, blocked } = await requireAuth(req);
      const store = await readStore();
      const adminIds = Array.isArray((store.config as any)?.adminTgIds) ? ((store.config as any).adminTgIds as number[]) : [];
      const adminTgId = adminIds[0] ?? opts.ownerTgId ?? null;
      const adminUsername = String((store.config as any)?.adminUsername || "").trim();
      const adminDeepLink = String((store.config as any)?.adminDeepLink || "").trim();
      const hasSavedContact = !!findContact(store, { tg_id: user.id, username: user.username });
      res.json({
        ok: true,
        data: {
          user,
          status,
          statusLabel: USER_STATUS_LABELS_RU[normalizeStatus(status)],
          isOwner,
          isAdmin,
          blocked,
          hasSavedContact,
          adminChat: {
            tgId: adminTgId,
            username: adminUsername || undefined,
            deepLink: adminDeepLink || undefined
          }
        }
      });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner config: blacklist (usernames)
  // --------------------
  router.get("/admin/blacklist", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const store = await readStore();
      const usernames = Array.isArray((store.config as any).blacklistUsernames)
        ? ((store.config as any).blacklistUsernames as any[])
            .map((x) => normUsername(String(x)))
            .filter((x): x is string => Boolean(x))
        : [];
      return res.json({ ok: true, usernames });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/blacklist", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const raw =
        (req.body as any)?.usernames ??
        (req.body as any)?.blacklist ??
        (req.body as any)?.list ??
        (req.body as any)?.text;

      const parts: string[] = Array.isArray(raw)
        ? raw.map((x: any) => String(x))
        : String(raw || "")
            .split(/[\n,;\s]+/)
            .map((x) => x.trim())
            .filter(Boolean);

      const normalized = Array.from(
        new Set(
          parts
            .map((x) => normUsername(x))
            .filter((x): x is string => Boolean(x))
        )
      );

      await mutateStore((store) => {
        store.config = { ...(store.config || {}), blacklistUsernames: normalized };
      });
      return res.json({ ok: true, usernames: normalized });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });



  function getRequestAttachmentStorageDir(): string {
    const explicit = String(process.env.REQUEST_ATTACHMENT_STORAGE_DIR || '').trim();
    if (explicit) return path.resolve(explicit);

    const volumeRoot = String(process.env.RAILWAY_VOLUME_MOUNT_PATH || '').trim();
    if (volumeRoot) return path.resolve(volumeRoot, 'request-attachments');

    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const runtimePublic = path.resolve(__dirname, '../public');
    return path.join(runtimePublic, 'request-attachments');
  }

  function saveRequestAttachmentImage(id: string, dataUrl: string, suffix = '-attachment'): string {
    const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/i);
    if (!m) throw new Error('bad_image');
    const mime = String(m[1] || '').toLowerCase();
    const b64 = String(m[2] || '');
    const isOk = /image\/(jpeg|jpg|png|webp)/i.test(mime);
    if (!isOk) throw new Error('bad_image');

    const ext = mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.jpg';
    const buf = Buffer.from(b64, 'base64');
    if (!buf || buf.length < 10) throw new Error('bad_image');
    if (buf.length > 5 * 1024 * 1024) throw new Error('bad_image');

    const dir = getRequestAttachmentStorageDir();
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${id}${suffix}${ext}`;
    fs.writeFileSync(path.join(dir, filename), buf);
    return `/request-attachments/${filename}`;
  }

  function resolveRequestAttachmentFile(attachmentImageUrl: string): { filePath: string; filename: string; mime: string } | null {
    const raw = String(attachmentImageUrl || '').trim();
    if (!raw) return null;

    let pathname = raw;
    if (/^https?:\/\//i.test(raw)) {
      try {
        pathname = new URL(raw).pathname || raw;
      } catch {
        pathname = raw;
      }
    }

    const match = pathname.match(/\/request-attachments\/([^/?#]+)/i);
    const safeName = match?.[1] ? path.basename(match[1]) : '';
    if (!safeName) return null;

    const filePath = path.join(getRequestAttachmentStorageDir(), safeName);
    if (!fs.existsSync(filePath)) return null;

    const ext = path.extname(safeName).toLowerCase();
    const mime = ext === '.png'
      ? 'image/png'
      : ext === '.webp'
      ? 'image/webp'
      : 'image/jpeg';

    return { filePath, filename: safeName, mime };
  }

  function trimTelegramCaption(text: string, maxLen = 1024): string {
    const raw = String(text || '');
    if (raw.length <= maxLen) return raw;
    return `${raw.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
  }

  async function sendTelegramRequestNotification(
    chatId: number, text: string, attachmentImageUrl: string | undefined,
    context: { orderId: string; traceId: string; destination: "group" | "owner" },
  ) {
    const send = async (method: string, init: RequestInit) => {
      try {
        const response = await fetch(`https://api.telegram.org/bot${opts.botToken}/${method}`, {
          ...init, method: "POST", signal: AbortSignal.timeout(5_000),
        });
        const reply = await response.json();
        if (response.ok && reply?.ok) {
          appLog("info", "request_telegram_sent", { ...context, method, messageId: reply.result?.message_id });
          return true;
        }
        appLog("warn", "request_telegram_failed", {
          ...context, method, httpStatus: response.status, ...telegramDetails(reply),
        });
      } catch (error) {
        appLog("error", "request_telegram_failed", { ...context, method, ...errorDetails(error) });
      }
      return false;
    };
    const sendText = async () => {
      return send("sendMessage", {
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      });
    };

    if (!attachmentImageUrl) {
      return await sendText();
    }

    const file = resolveRequestAttachmentFile(attachmentImageUrl);
    if (!file) {
      return await sendText();
    }

    try {
      const buf = fs.readFileSync(file.filePath);
      const isPhoto = /image\/(jpeg|jpg|png)/i.test(file.mime);
      const method = isPhoto ? 'sendPhoto' : 'sendDocument';
      const field = isPhoto ? 'photo' : 'document';
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', trimTelegramCaption(text));
      form.append(field, new Blob([buf], { type: file.mime }), file.filename);

      if (await send(method, { body: form })) return true;
    } catch (error) {
      appLog("warn", "request_attachment_failed", { ...context, ...errorDetails(error) });
    }

    return await sendText();
  }

  // --------------------
  // Rates
  // --------------------
  router.get("/rates/today", async (_req, res) => {
    const store = await readStore();
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
    const data = store.ratesByDate?.[today] || null;
    res.json({ ok: true, date: today, data });
  });

  // Рыночные курсы "G" для кросс-пар (обновление ~каждые 15 минут)
  router.get("/market", async (_req, res) => {
    const snap = await getMarketSnapshot();
    if (snap.ok) return res.json(snap);
    return res.status(503).json(snap);
  });

  // --------------------
  // G-formulas (multipliers for cross-pairs)
  // BUY = G * buyMul, SELL = G * sellMul
  // --------------------
  function cleanGFormulas(input: any) {
    const def = defaultGFormulas();
    const src = input && typeof input === "object" ? input : {};
    const out: any = {};
    for (const k of Object.keys(def)) {
      const v = (src as any)[k];
      const buy = Number(String(v?.buyMul ?? def[k].buyMul).replace(",", "."));
      const sell = Number(String(v?.sellMul ?? def[k].sellMul).replace(",", "."));
      out[k] = {
        buyMul: Number.isFinite(buy) && buy > 0 ? buy : def[k].buyMul,
        sellMul: Number.isFinite(sell) && sell > 0 ? sell : def[k].sellMul
      };
    }
    return out as Record<string, { buyMul: number; sellMul: number }>;
  }

  // Manual cross-pair rates for a day: only G-formula pairs with both numbers > 0 are kept.
  function cleanCrossRates(input: any): CrossRates | undefined {
    const src = input && typeof input === "object" ? input : {};
    const out: CrossRates = {};
    for (const k of Object.keys(defaultGFormulas())) {
      const v = (src as any)[k];
      const buy = Number(String(v?.buy ?? "").replace(",", "."));
      const sell = Number(String(v?.sell ?? "").replace(",", "."));
      if (Number.isFinite(buy) && Number.isFinite(sell) && buy > 0 && sell > 0) out[k] = { buy, sell };
    }
    return Object.keys(out).length ? out : undefined;
  }

  // Public: client uses it for Rates/Calculator
  router.get("/g-formulas", async (_req, res) => {
    const store = await readStore();
    const current = (store.config as any)?.gFormulas;
    const formulas = cleanGFormulas(current);
    res.json({ ok: true, formulas });
  });

  router.get("/admin/g-formulas", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const store = await readStore();
      const current = (store.config as any)?.gFormulas;
      const formulas = cleanGFormulas(current);
      res.json({ ok: true, formulas });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/g-formulas", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const body: any = req.body || {};
      const next = cleanGFormulas(body.formulas);
      await mutateStore((store) => {
        store.config = { ...(store.config || {}), gFormulas: next };
      });
      res.json({ ok: true, formulas: next });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  
// --------------------
// FAQ (public + owner editor)
// --------------------
function cleanFaqItems(input: any) {
  const src = Array.isArray(input) ? input : [];
  const out: any[] = [];
  for (const x of src) {
    if (!x || typeof x !== "object") continue;
    const q_ru = String((x as any).q_ru ?? (x as any).q ?? (x as any).question ?? "").trim();
    const a_ru = String((x as any).a_ru ?? (x as any).a ?? (x as any).answer ?? "").trim();
    const q_en = String((x as any).q_en ?? "").trim();
    const a_en = String((x as any).a_en ?? "").trim();
    if (!q_ru || !a_ru) continue;
    const id = String((x as any).id || "").trim() || `faq_${Date.now()}_${Math.random().toString(16).slice(2)}`;
    const created_at = String((x as any).created_at || new Date().toISOString());
    const updated_at = String((x as any).updated_at || created_at);
    out.push({ id, q_ru, a_ru, q_en, a_en, created_at, updated_at });
    if (out.length >= 200) break;
  }
  return out;
}

// Public: client reads FAQ
router.get("/faq", async (req, res) => {
  const store = await readStore();
  const lang = String((req.query as any)?.lang || "ru").toLowerCase() === "en" ? "en" : "ru";
  const items = cleanFaqItems((store as any).faq)
    .map((it) => {
      const q = lang === "en" ? String((it as any).q_en || "").trim() : String((it as any).q_ru || "").trim();
      const a = lang === "en" ? String((it as any).a_en || "").trim() : String((it as any).a_ru || "").trim();
      return { ...it, q, a };
    })
    .filter((it) => String((it as any).q || "").trim() && String((it as any).a || "").trim());
  res.json({ ok: true, items });
});

// Owner: edit FAQ
router.get("/admin/faq", async (req, res) => {
  try {
    const { isOwner } = await requireAdmin(req);
    if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
    const store = await readStore();
    const items = cleanFaqItems((store as any).faq);
    res.json({ ok: true, items });
  } catch (e: any) {
    res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
  }
});

router.post("/admin/faq", async (req, res) => {
  try {
    const { isOwner } = await requireAdmin(req);
    if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
    const body: any = req.body || {};
    const next = cleanFaqItems(body.items);
    await mutateStore((store) => {
      (store as any).faq = next;
    });
    res.json({ ok: true, items: next });
  } catch (e: any) {
    res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
  }
});

// --------------------
  // Bonuses (надбавки)
  // --------------------
  router.get("/bonuses", async (_req, res) => {
    const store = await readStore();
    // Нормализуем/мигрируем, чтобы старые store.json (где bonuses мог быть пустым объектом)
    // не ломали фронт (например, bonuses.enabled может отсутствовать).
    const current = (store.config as any)?.bonuses;
    const bonuses = cleanBonuses(current);

    res.json({ ok: true, bonuses });
  });

  router.get("/admin/bonuses", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();
      const current = (store.config as any)?.bonuses;
      const bonuses = cleanBonuses(current);

      res.json({ ok: true, bonuses });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  function cleanBonuses(input: any): BonusesConfig {
    const src = input && typeof input === "object" ? input : {};
    const base = defaultBonuses();

    const bool = (v: any, d: boolean) => (typeof v === "boolean" ? v : d);
    const num = (v: any, d: number) => {
      const n = Number(String(v ?? "").replace(",", ".").trim());
      return Number.isFinite(n) ? n : d;
    };

    const cleanTier = (t: any): BonusesTier | null => {
      const min = num(t?.min, NaN);
      const maxRaw = t?.max;
      const max = maxRaw === "" || maxRaw == null ? undefined : num(maxRaw, NaN);
      if (!Number.isFinite(min) || min < 0) return null;
      if (max !== undefined && (!Number.isFinite(max) || max <= min)) return null;

      return {
        min,
        ...(max !== undefined ? { max } : {}),
        standard: num(t?.standard, 0),
        silver: num(t?.silver, 0),
        gold: num(t?.gold, 0)
      };
    };

    const cleanTierList = (arr: any, fallback: BonusesTier[], allowEmpty = false) => {
      if (!Array.isArray(arr)) return fallback;
      const list = arr.map(cleanTier).filter(Boolean) as BonusesTier[];
      if (list.length === 0) return allowEmpty ? [] : fallback;
      // сортируем по min
      list.sort((a, b) => a.min - b.min);
      return list;
    };

    const pairs: Record<string, PairMarkup> = {};

    if (src.pairs && typeof src.pairs === "object" && !Array.isArray(src.pairs)) {
      // Per-direction markups: an empty tier list simply means "no markup".
      for (const key of MARKUP_DIRECTION_KEYS) {
        const p = src.pairs[key];
        if (!p || typeof p !== "object") continue;
        pairs[key] = {
          tiers: cleanTierList(p.tiers, [], true),
          methods: {
            cash: num(p.methods?.cash, 0),
            transfer: num(p.methods?.transfer, 0),
            atm: num(p.methods?.atm, 0)
          }
        };
      }
    } else {
      // Legacy store: markups existed only for "currency → VND".
      for (const cur of BONUS_CURRENCIES) {
        // EUR/THB may legitimately have no tiers at all (no markup)
        const allowEmpty = cur === "EUR" || cur === "THB" || cur === "KZT";
        pairs[directionKey(cur, "VND")] = {
          tiers: cleanTierList(src?.tiers?.[cur], base.tiers[cur], allowEmpty),
          methods: {
            cash: 0,
            transfer: num(src?.methods?.transfer?.[cur], base.methods.transfer[cur]),
            atm: num(src?.methods?.atm?.[cur], base.methods.atm[cur])
          }
        };
      }
    }

    // Legacy fields mirror "currency → VND" for clients that predate per-direction markups.
    const legacyTiers = {} as BonusesConfig["tiers"];
    const legacyTransfer = {} as BonusesConfig["methods"]["transfer"];
    const legacyAtm = {} as BonusesConfig["methods"]["atm"];
    for (const cur of BONUS_CURRENCIES) {
      const p = pairs[directionKey(cur, "VND")];
      legacyTiers[cur] = p ? p.tiers : [];
      legacyTransfer[cur] = p ? p.methods.transfer : 0;
      legacyAtm[cur] = p ? p.methods.atm : 0;
    }

    return {
      enabled: {
        tiers: bool(src?.enabled?.tiers, base.enabled.tiers),
        methods: bool(src?.enabled?.methods, base.enabled.methods)
      },
      pairs,
      tiers: legacyTiers,
      methods: { transfer: legacyTransfer, atm: legacyAtm }
    };
  }

  router.post("/admin/bonuses", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const body = req.body || {};
      const bonuses = cleanBonuses(body.bonuses ?? body);

      await mutateStore((store) => {
        store.config = { ...(store.config || {}), bonuses };
      });
      res.json({ ok: true, bonuses });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // ATMs
  // --------------------
  // публичный список банкоматов
  router.get("/atms", async (_req, res) => {
    const store = await readStore();
    res.json({ ok: true, atms: Array.isArray((store as any).atms) ? (store as any).atms : [] });
  });

  // список для владельца (через Telegram initData или x-admin-key)
  router.get("/admin/atms", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();
      res.json({ ok: true, atms: Array.isArray((store as any).atms) ? (store as any).atms : [] });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // сохранить список (полностью перезаписываем)
  router.post("/admin/atms", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const body = req.body || {};
      const list = body.atms ?? body.items ?? body.list;
      if (!Array.isArray(list)) {
        return res.status(400).json({ ok: false, error: "bad_atms_list" });
      }

      const cleaned = list.map((x: any) => {
        const title = String(x?.title ?? "").trim();
        const mapUrl = String(x?.mapUrl ?? x?.map_url ?? "").trim();
        const address = String(x?.address ?? "").trim();
        const note = String(x?.note ?? "").trim();

        return {
          id: String(x?.id ?? "").trim() || randomUUID(),
          title,
          mapUrl,
          ...(address ? { address } : {}),
          ...(note ? { note } : {})
        };
      });

      for (const a of cleaned) {
        if (!a.title || !a.mapUrl) {
          return res.status(400).json({ ok: false, error: "atm_title_or_map_missing" });
        }
      }

      await mutateStore((store: any) => {
        store.atms = cleaned;
      });
      res.json({ ok: true, atms: cleaned });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });


  // предложить новый банкомат (клиент -> менеджеру)
  router.post("/atms/suggest", async (req, res) => {
    try {
      const { user, blocked } = await requireAuth(req);
      if (blocked) return res.status(403).json({ ok: false, error: "blocked" });

      const textIn = String(req.body?.text || req.body?.location || req.body?.url || "").trim();
      if (!textIn) return res.status(400).json({ ok: false, error: "missing_text" });

      const store = await readStore();

      const dtDaNang = new Intl.DateTimeFormat("ru-RU", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).format(new Date()).replace(",", "");

      const who =
        (user.username
          ? `@${user.username}`
          : `${user.first_name || ""} ${user.last_name || ""}`.trim() || `id ${user.id}`);

      const msg =
        `🏧 Новый банкомат\n` +
        `👤 ${who}\n` +
        `📍 Новый банкомат тут: ${textIn}\n` +
        `🕒 ${dtDaNang}`;

      const envReqGroup = process.env.REQUESTS_GROUP_CHAT_ID ? Number(process.env.REQUESTS_GROUP_CHAT_ID) : undefined;
      const envGroup = process.env.GROUP_CHAT_ID ? Number(process.env.GROUP_CHAT_ID) : undefined;
      const reqGroupChatId =
        Number((store.config as any)?.requestsGroupChatId) || envReqGroup || Number((store.config as any)?.groupChatId) || envGroup;

      if (reqGroupChatId && Number.isFinite(reqGroupChatId)) {
        await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: reqGroupChatId, text: msg, disable_web_page_preview: true })
        });
      } else {
        const recipients = (Array.isArray(opts.ownerTgIds) && opts.ownerTgIds.length)
          ? opts.ownerTgIds
          : opts.ownerTgId
          ? [opts.ownerTgId]
          : Array.isArray((store.config as any)?.adminTgIds)
          ? ((store.config as any).adminTgIds as number[])
          : [];

        for (const rid of recipients) {
          await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: rid, text: msg, disable_web_page_preview: true })
          });
        }
      }

      return res.json({ ok: true });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });
  router.get("/admin/rates/today", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
      const data = store.ratesByDate?.[today] || null;
      res.json({ ok: true, date: today, data });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/rates/today", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const body = req.body || {};
      const rates = body.rates || body;

      const USD = rates?.USD;
      const RUB = rates?.RUB;
      const USDT = rates?.USDT;

      if (!USD || !RUB || !USDT) {
        return res.status(400).json({ ok: false, error: "rates_missing" });
      }

      const num = (x: any) => Number(x);

      const data: any = {
        USD: { buy_vnd: num(USD.buy_vnd), sell_vnd: num(USD.sell_vnd) },
        RUB: { buy_vnd: num(RUB.buy_vnd), sell_vnd: num(RUB.sell_vnd) },
        USDT: { buy_vnd: num(USDT.buy_vnd), sell_vnd: num(USDT.sell_vnd) }
      };

      // EUR/THB — опционально: сохраняем только если обе цифры > 0
      const EUR = rates?.EUR;
      const THB = rates?.THB;
      const KZT = rates?.KZT;

      const eurBuy = num(EUR?.buy_vnd);
      const eurSell = num(EUR?.sell_vnd);
      if (Number.isFinite(eurBuy) && Number.isFinite(eurSell) && eurBuy > 0 && eurSell > 0) {
        data.EUR = { buy_vnd: eurBuy, sell_vnd: eurSell };
      }

      const thbBuy = num(THB?.buy_vnd);
      const thbSell = num(THB?.sell_vnd);
      if (Number.isFinite(thbBuy) && Number.isFinite(thbSell) && thbBuy > 0 && thbSell > 0) {
        data.THB = { buy_vnd: thbBuy, sell_vnd: thbSell };
      }
      const kztBuy = num(KZT?.buy_vnd);
      const kztSell = num(KZT?.sell_vnd);
      if (Number.isFinite(kztBuy) && Number.isFinite(kztSell) && kztBuy > 0 && kztSell > 0) {
        data.KZT = { buy_vnd: kztBuy, sell_vnd: kztSell };
      }

      const required = [
        data.USD.buy_vnd, data.USD.sell_vnd,
        data.RUB.buy_vnd, data.RUB.sell_vnd,
        data.USDT.buy_vnd, data.USDT.sell_vnd
      ];
      if (!required.every((n) => Number.isFinite(n) && n > 0)) {
        return res.status(400).json({ ok: false, error: "bad_numbers" });
      }

      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
      const cross = cleanCrossRates(body.cross);
      const saved = {
        updated_at: new Date().toISOString(),
        updated_by: user.id,
        rates: data,
        ...(cross ? { cross } : {})
      };

      await mutateStore((store) => {
        store.ratesByDate[today] = saved;
      });
      res.json({ ok: true, date: today, data: saved });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: set rates for any date (manual backfill for cashbox)
  // --------------------
  router.post("/admin/rates/date", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const body = req.body || {};
      const date = String(body.date || body.day || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ ok: false, error: "bad_date" });
      }

      const rates = body.rates || body;

      const USD = rates?.USD;
      const RUB = rates?.RUB;
      const USDT = rates?.USDT;

      if (!USD || !RUB || !USDT) {
        return res.status(400).json({ ok: false, error: "rates_missing" });
      }

      const num = (x: any) => Number(x);

      const data: any = {
        USD: { buy_vnd: num(USD.buy_vnd), sell_vnd: num(USD.sell_vnd) },
        RUB: { buy_vnd: num(RUB.buy_vnd), sell_vnd: num(RUB.sell_vnd) },
        USDT: { buy_vnd: num(USDT.buy_vnd), sell_vnd: num(USDT.sell_vnd) }
      };

      // EUR/THB — optional
      const EUR = rates?.EUR;
      const THB = rates?.THB;
      const KZT = rates?.KZT;
      const eurBuy = num(EUR?.buy_vnd);
      const eurSell = num(EUR?.sell_vnd);
      if (Number.isFinite(eurBuy) && Number.isFinite(eurSell) && eurBuy > 0 && eurSell > 0) {
        data.EUR = { buy_vnd: eurBuy, sell_vnd: eurSell };
      }
      const thbBuy = num(THB?.buy_vnd);
      const thbSell = num(THB?.sell_vnd);
      if (Number.isFinite(thbBuy) && Number.isFinite(thbSell) && thbBuy > 0 && thbSell > 0) {
        data.THB = { buy_vnd: thbBuy, sell_vnd: thbSell };
      }
      const kztBuy = num(KZT?.buy_vnd);
      const kztSell = num(KZT?.sell_vnd);
      if (Number.isFinite(kztBuy) && Number.isFinite(kztSell) && kztBuy > 0 && kztSell > 0) {
        data.KZT = { buy_vnd: kztBuy, sell_vnd: kztSell };
      }

      const required = [
        data.USD.buy_vnd, data.USD.sell_vnd,
        data.RUB.buy_vnd, data.RUB.sell_vnd,
        data.USDT.buy_vnd, data.USDT.sell_vnd
      ];
      if (!required.every((n) => Number.isFinite(n) && n > 0)) {
        return res.status(400).json({ ok: false, error: "bad_numbers" });
      }

      const saved = {
        updated_at: new Date().toISOString(),
        updated_by: user.id,
        rates: data
      };

      const { result: stored } = await mutateStore((store: any) => {
        if (!store.ratesByDate || typeof store.ratesByDate !== "object") store.ratesByDate = {};
        // The cashbox backfill edits only VND rates: keep manual cross rates of that day.
        const cross = body.cross !== undefined ? cleanCrossRates(body.cross) : store.ratesByDate[date]?.cross;
        const next = { ...saved, ...(cross ? { cross } : {}) };
        store.ratesByDate[date] = next;
        return next;
      });

      return res.json({ ok: true, date, data: stored });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: rates by date range (for profit/cashbox calculator)
  // --------------------
  router.get("/admin/rates/range", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return res.status(400).json({ ok: false, error: "bad_date" });
      }

      const store = await readStore();
      const src = (store as any).ratesByDate || {};
      const items = Object.keys(src)
        .filter((d) => typeof d === "string" && d >= from && d <= to)
        .sort((a, b) => a.localeCompare(b))
        .map((date) => ({ date, ...(src[date] || {}) }));

      return res.json({ ok: true, from, to, items });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner config: admins list
  // --------------------
  router.get("/admin/admins", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const store = await readStore();
      const adminTgIds = Array.isArray((store.config as any).adminTgIds) ? (store.config as any).adminTgIds : [];
      return res.json({ ok: true, adminTgIds });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/admins", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const raw = (req.body as any)?.adminTgIds ?? (req.body as any)?.admins;
      const list: number[] = Array.isArray(raw)
        ? raw
        : String(raw || "")
            .split(/[,\s]+/)
            .map((x) => x.trim())
            .filter(Boolean);

      const adminTgIds = (list as any[])
        .map((x) => Number(x))
        .filter((n) => Number.isFinite(n) && n > 0);

      await mutateStore((store) => {
        store.config = { ...(store.config || {}), adminTgIds };
      });
      return res.json({ ok: true, adminTgIds });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: publish template
  // --------------------
  router.get("/admin/publish-template", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const store = await readStore();
      const template = String((store.config as any)?.publishTemplate || "");
      return res.json({ ok: true, template, chatId: publishChatId(store.config) });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/publish-template", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const template = String((req.body as any)?.template || "");
      await mutateStore((store) => {
        store.config = { ...(store.config || {}), publishTemplate: template };
      });
      return res.json({ ok: true, template });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/publish-target", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const chatId = parsePublishChatId(req.body?.chatId);
      if (chatId === null) return res.status(400).json({ ok: false, error: "bad_chat_id", message: "Укажи @username, ссылку t.me на публичный канал или числовой ID канала." });
      await mutateStore((store) => { store.config.publishChatId = chatId; });
      return res.json({ ok: true, chatId });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: contacts
  // --------------------
  router.get("/admin/contacts", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const store = await readStore();
      return res.json({ ok: true, contacts: (Array.isArray(store.contacts) ? store.contacts : []).map((c) => normalizeContactBanks(c)) });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/contacts/upsert", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const tg_id = req.body?.tg_id ? Number(req.body.tg_id) : undefined;
      const username = normUsername(req.body?.username);
      const fullName = String(req.body?.fullName || req.body?.full_name || "").trim();
      const banksInput = (req.body as any)?.banks;
      const banks = banksInput !== undefined ? normalizeBankIcons(banksInput) : undefined;
      const status = parseStatusInput(req.body?.status);

      if (tg_id !== undefined && (!Number.isSafeInteger(tg_id) || tg_id <= 0)) {
        return res.status(400).json({ ok: false, error: "bad_tg_id" });
      }
      if (!tg_id && !username) return res.status(400).json({ ok: false, error: "tg_id_or_username_required" });

      const now = new Date().toISOString();
      const { result } = await mutateStore((store) => {
        const knownContact = findContact(store, { tg_id, username });
        const knownUser = !tg_id && username
          ? Object.values(store.users).find(u => normUsername(u.username) === username)
          : undefined;
        const resolvedId = tg_id || knownUser?.tg_id || knownContact?.tg_id;
        const previous = normalizeStatus(knownContact?.status);
        // Link the contact to its Telegram ID without overwriting the old status.
        const contact = upsertContactRecord(store, {
          tg_id: resolvedId,
          username,
          fullName,
          banks: banks !== undefined ? normalizeBankIcons(banks) : undefined,
          now
        });
        const change: StatusChange | null = !status ? null : resolvedId
          ? setUserStatus(store, resolvedId, status, now)
          : previous === status ? null : { previous, next: status };
        if (status) contact.status = status;
        return { contact, change };
      });
      const notification = await notifyStatusChange(opts.botToken, result.change);
      return res.json({ ok: true, contact: result.contact, notification });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: reports
  // --------------------
  router.get("/admin/reports", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const from = String(req.query.from || "").trim();
      const to = String(req.query.to || "").trim();
      const onlyDone = String(req.query.onlyDone || "1") !== "0";
      const tgId = req.query.tgId ? Number(req.query.tgId) : undefined;

      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
        return res.status(400).json({ ok: false, error: "bad_date" });
      }

      const store = await readStore();
      const fromTs = new Date(from + "T00:00:00.000Z").getTime();
      const toTs = new Date(to + "T23:59:59.999Z").getTime();

      const list = (store.requests || [])
        .filter((r) => {
          const ts = new Date(String(r.created_at)).getTime();
          if (!Number.isFinite(ts)) return false;
          if (ts < fromTs || ts > toTs) return false;
          if (onlyDone && r.state !== "done") return false;
          if (tgId && r.from?.id !== tgId) return false;
          return true;
        })
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

      const metrics: any = {
        total: list.length,
        states: { new: 0, in_progress: 0, done: 0, canceled: 0 },
        pay: { cash: 0, transfer: 0, other: 0 },
        receive: { cash: 0, transfer: 0, atm: 0, other: 0 },
        sellCurrency: {},
        buyCurrency: {},
      };
      for (const r of list) {
        (metrics.states as any)[r.state] = ((metrics.states as any)[r.state] || 0) + 1;
        const pm = String((r as any).payMethod || "");
        if (pm === "cash" || pm === "transfer") metrics.pay[pm]++;
        else metrics.pay.other++;
        const rm = String((r as any).receiveMethod || "");
        if (rm === "cash" || rm === "transfer" || rm === "atm") metrics.receive[rm]++;
        else metrics.receive.other++;
        metrics.sellCurrency[r.sellCurrency] = (metrics.sellCurrency[r.sellCurrency] || 0) + 1;
        metrics.buyCurrency[r.buyCurrency] = (metrics.buyCurrency[r.buyCurrency] || 0) + 1;
      }

      return res.json({ ok: true, from, to, onlyDone, ...(tgId ? { tgId } : {}), metrics, requests: list });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Owner: publish rates to group (text + optional image + webapp button)
  // --------------------
  router.post("/admin/publish", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();

      const groupChatId = publishChatId(store.config);
      if (groupChatId === null) {
        return res.status(400).json({ ok: false, error: "group_not_set", message: publishErrorMessage("group_not_set") });
      }

      const todayKey = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
      const todayRates = store.ratesByDate?.[todayKey]?.rates;
      if ((["RUB", "USDT", "USD", "EUR", "KZT", "THB"] as const).some(currency => {
        const rate = Number(todayRates?.[currency]?.buy_vnd);
        return !Number.isFinite(rate) || rate <= 0;
      })) {
        return res.status(400).json({ ok: false, error: "rates_missing", message: publishErrorMessage("rates_missing") });
      }

      const fmtSpaces = (n: number) => String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
      const rubLine = `10 000 ₽ — ${fmtSpaces(10_000 * Number(todayRates.RUB.buy_vnd))} vnd`;
      const usdtLine = `100 USDT — ${fmtSpaces(100 * Number(todayRates.USDT.buy_vnd))} vnd`;
      const usdLine = `100 USD — ${fmtSpaces(100 * Number(todayRates.USD.buy_vnd))} vnd`;
      const eurLine = `100 EUR — ${fmtSpaces(100 * Number(todayRates!.EUR!.buy_vnd))} vnd`;
      const kztLine = `50 000 KZT — ${fmtSpaces(50_000 * Number(todayRates!.KZT!.buy_vnd))} vnd`;
      const thbLine = `5 000 THB — ${fmtSpaces(5_000 * Number(todayRates!.THB!.buy_vnd))} vnd`;
      const ratesBlock = `${rubLine}\n\n${usdtLine}\n\n${usdLine}\n\n${eurLine}\n\n${kztLine}\n\n${thbLine}`;

      // "16 февраля 2026" (без "г.")
      const dateHuman = (() => {
        const s = new Date().toLocaleDateString("ru-RU", {
          timeZone: "Asia/Ho_Chi_Minh",
          day: "numeric",
          month: "long",
          year: "numeric"
        });
        return s.replace(/\s*г\.?$/i, "").trim();
      })();

      const templateFromBody = typeof req.body?.template === "string" ? String(req.body.template) : undefined;
      const templateStored = String((store.config as any)?.publishTemplate || "");
      const tpl =
        (templateFromBody ?? templateStored).trim() ||
        "Доброе утро!\n\nКурс на {{date}}:\n\n{{rates}}";

      const text = tpl
        .replace(/\{\{\s*date\s*\}\}/gi, dateHuman)
        .replace(/\{\{\s*rates\s*\}\}/gi, ratesBlock);

      // IMPORTANT:
      // InlineKeyboardButton.web_app is **available only in private chats**.
      // For group posts we must use a URL button.
      // To open the Mini App **inside Telegram** (so initData is present), use the t.me deep link.
      // Docs: https://core.telegram.org/bots/webapps

      const openLink = await buildMiniAppLink("rates");
      const markupUrl = {
        inline_keyboard: [[{ text: "Открыть приложение", url: openLink }]]
      };
      const textHtml = publishTextHtml(text);
      const publishFailure = (error: string) => res.status(502).json({ ok: false, error, message: publishErrorMessage(error) });

      const imageDataUrl = typeof req.body?.imageDataUrl === "string" ? String(req.body.imageDataUrl) : "";

      async function tgSendMessage() {
        const tgRes = await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
          method: "POST",
          signal: AbortSignal.timeout(20_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: groupChatId,
            text: textHtml,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            reply_markup: markupUrl
          })
        });
        const tgJson: any = await tgRes.json();
        return tgJson;
      }

      async function tgSendPhotoOrDoc() {
        const m = imageDataUrl.match(/^data:([^;]+);base64,(.+)$/);
        if (!m) return { ok: false, description: "bad_image" };
        const mime = m[1];
        const b64 = m[2];
        const buf = Buffer.from(b64, "base64");

        // Telegram sendPhoto is safest with jpeg/png. For other types use sendDocument.
        const isPhoto = /image\/(jpeg|jpg|png)/i.test(mime);
        const method = isPhoto ? "sendPhoto" : "sendDocument";

        const form = new FormData();
        form.append("chat_id", String(groupChatId));
        // Caption limits are smaller (1024). If too long, we'll fall back to a text message.
        form.append("caption", textHtml);
        form.append("parse_mode", "HTML");
        form.append("reply_markup", JSON.stringify(markupUrl));

        const ext = mime.includes("png") ? ".png" : mime.includes("jpeg") || mime.includes("jpg") ? ".jpg" : ".bin";
        const field = isPhoto ? "photo" : "document";
        form.append(field, new Blob([buf], { type: mime }), "image" + ext);

        const tgRes = await fetch(`https://api.telegram.org/bot${opts.botToken}/${method}`, {
          method: "POST",
          signal: AbortSignal.timeout(20_000),
          body: form as any
        });
        const tgJson: any = await tgRes.json();
        return tgJson;
      }

      // Group posts are published with a hyperlink inside the text/caption.
      async function sendMessageWithFallbacks() {
        return await tgSendMessage();
      }

      async function sendPhotoWithFallbacks() {
        return await tgSendPhotoOrDoc();
      }

      // --- Send with image if provided
      if (imageDataUrl && imageDataUrl.startsWith("data:")) {
        let tgJson = await sendPhotoWithFallbacks();

        // If caption too long (common), retry without image (sendMessage)
        if (!tgJson?.ok && /caption/i.test(String(tgJson?.description || ""))) {
          const tgMsg = await sendMessageWithFallbacks();
          if (!tgMsg?.ok) {
            return publishFailure(tgMsg?.description || "tg_send_failed");
          }
          return res.json({
            ok: true,
            message_id: tgMsg?.result?.message_id,
            mode: "message_fallback",
            warn: String(tgJson?.description || "")
          });
        }

        if (!tgJson?.ok) {
          // Final fallback: send without image so at least the post is published
          const tgMsg = await sendMessageWithFallbacks();
          if (!tgMsg?.ok) {
            return publishFailure(tgMsg?.description || tgJson?.description || "tg_send_failed");
          }
          return res.json({
            ok: true,
            message_id: tgMsg?.result?.message_id,
            mode: "message_fallback",
            warn: String(tgJson?.description || "")
          });
        }

        return res.json({ ok: true, message_id: tgJson?.result?.message_id, mode: "image" });
      }

      // --- Send as a normal message
      const tgJson = await sendMessageWithFallbacks();
      if (!tgJson?.ok) {
        return publishFailure(tgJson?.description || "tg_send_failed");
      }
      return res.json({ ok: true, message_id: tgJson?.result?.message_id, mode: "message" });
    } catch (e: any) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError" || e?.message === "fetch failed") {
        return res.status(504).json({ ok: false, error: "telegram_unavailable", message: "Telegram не ответил вовремя. Проверь канал перед повторной публикацией: запрос мог дойти до Telegram." });
      }
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });


  // --------------------
  // Admin users
  // --------------------
  router.get("/admin/users", async (req, res) => {
    try {
      const { isOwner, isAdmin } = await requireAdmin(req);
      if (!isOwner && !isAdmin) return res.status(403).json({ ok: false, error: "forbidden" });

      const store = await readStore();
      res.json({ ok: true, users: Object.values(store.users || {}).map(u => ({ ...u, referral: referralSummary(store, u.tg_id) })) });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/users/:tgId/status", async (req, res) => {
    try {
      const { isOwner, isAdmin } = await requireAdmin(req);
      if (!isOwner && !isAdmin) return res.status(403).json({ ok: false, error: "forbidden" });

      const tgId = Number(req.params.tgId);
      if (!Number.isFinite(tgId) || tgId <= 0) {
        return res.status(400).json({ ok: false, error: "bad_tg_id" });
      }

      const next = parseStatusInput(req.body?.status);
      if (!next) {
        return res.status(400).json({
          ok: false,
          error: "bad_status",
          hint: "status: standard|silver|gold (можно: стандарт/серебро/золото)"
        });
      }

      const now = new Date().toISOString();
      const { result: change } = await mutateStore(store => setUserStatus(store, tgId, next, now));
      const notification = await notifyStatusChange(opts.botToken, change);
      res.json({ ok: true, status: next, statusLabel: USER_STATUS_LABELS_RU[next], notification });
    } catch (e: any) {
      res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/message-user", async (_req, res) => {
    return res.status(410).json({ ok: false, error: "disabled" });
  });

  router.get("/admin/support-dialog/:tgId", async (_req, res) => {
    return res.status(410).json({ ok: false, error: "disabled" });
  });

  // --------------------
  // Requests
  // --------------------
  // список заявок (для админов внутри miniapp)
  router.get("/staff/requests", async (req, res) => {
    try {
      await requireStaff(req);
      const store = await readStore();
      // legacy: migrate any "new" to "in_progress"
      const requests = enrichRequestsWithSupport(
        [...(store.requests || [])]
          .map((r) => ({ ...r, state: (r as any).state === "new" ? "in_progress" : (r as any).state }))
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))),
        (store.config as any)?.supportDialogs
      );
      const contacts: Record<string, any> = {};
      for (const c of store.contacts || []) {
        if (c?.tg_id) contacts[String(c.tg_id)] = normalizeContactBanks(c);
      }
      const users: Record<string, any> = {};
      for (const u of Object.values(store.users || {})) {
        const tgId = Number((u as any)?.tg_id);
        if (Number.isFinite(tgId) && tgId > 0) users[String(tgId)] = u;
      }
      return res.json({ ok: true, requests, contacts, users });
    } catch (e: any) {
      return res.status(e?.message === "not_admin" ? 403 : 401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // изменить статус заявки (админ внутри miniapp)
  router.post("/staff/requests/:id/state", async (req, res) => {
    try {
      const { user } = await requireStaff(req);
      const id = String(req.params.id || "");
      const next = parseRequestState(req.body?.state);
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });
      if (!next) return res.status(400).json({ ok: false, error: "bad_state" });

      const { result } = await mutateStore((store) => {
        const r = (store.requests || []).find((x) => String((x as any).id) === id) as StoredRequest | undefined;
        if (!r) return { notFound: true as const };

        const changed = changeRequestState(store, r, next, user.id, req.body?.fundsReceived === true);
        const statusChange = next === 'done' ? promoteLoyaltyStatus(store, r.from.id, new Date().toISOString()) : null;
        return { notFound: false as const, request: { ...r }, changed, statusChange };
      });
      if (result.notFound) return res.status(404).json({ ok: false, error: "not_found" });
      const r = result.request as StoredRequest;

      await notifyStatusChange(opts.botToken, result.statusChange);
      // notify user
      if (!result.changed) return res.json({ ok: true, request: r });
      try {
        const shortId = id.slice(-6);
        const text =
          `📣 Статус заявки обновлён\n` +
          `🆔 #${shortId}\n` +
          `🔁 ${r.sellCurrency} → ${r.buyCurrency}\n` +
          `💸 Отдаёте: ${requestBonusAmounts(r, formatAmount).sell}\n` +
          `🎯 Получаете: ${requestBonusAmounts(r, formatAmount).buy}\n` +
          `📌 Сейчас: ${requestStateLabel[next]}`;

        await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: r.from.id, text, disable_web_page_preview: true }),
          signal: AbortSignal.timeout(5_000)
        });
      } catch {}

      return res.json({ ok: true, request: r });
    } catch (e: any) {
      return res.status(requestErrorStatus(String(e?.message))).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/staff/requests/:id", async (req, res) => {
    try {
      await requireStaff(req);
      const id = String(req.params.id || "");
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });

      const allowedCurrencies = new Set(["RUB", "USDT", "USD", "EUR", "THB", "KZT", "VND"]);

      const { result } = await mutateStore((store) => {
        const r = (store.requests || []).find((x) => String((x as any).id) === id) as StoredRequest | undefined;
        if (!r) return { error: "not_found" as const };

        const curState = String(r.state || "");
        if (curState !== "in_progress" && curState !== "new") {
          return { error: "request_not_editable" as const };
        }
        if ((r.cashcoin?.welcomeSell || r.cashcoin?.redeemMinor) && req.body?.amountsExcludeBonus !== true) {
          throw new Error("referral_base_amount_required");
        }

        const sellCurrency = String(req.body?.sellCurrency || r.sellCurrency || "").toUpperCase().trim();
        const buyCurrency = String(req.body?.buyCurrency || r.buyCurrency || "").toUpperCase().trim();
        const sellAmount = Number(req.body?.sellAmount);
        const buyAmount = Number(req.body?.buyAmount);
        const payMethod = String(req.body?.payMethod || r.payMethod || "").toLowerCase().trim();
        const receiveMethod = String(req.body?.receiveMethod || r.receiveMethod || "").toLowerCase().trim();
        const comment = String(req.body?.comment ?? r.comment ?? "").trim().slice(0, 300);
        const allowedPayMethods = allowedRequestPayMethods(sellCurrency as Currency, buyCurrency as Currency);
        const allowedReceiveMethods = allowedRequestReceiveMethods(buyCurrency as Currency);

        if (!allowedCurrencies.has(sellCurrency) || !allowedCurrencies.has(buyCurrency) || !isAllowedRequestPair(sellCurrency as Currency, buyCurrency as Currency)) {
          return { error: "bad_currency_pair" as const };
        }
        if (!Number.isFinite(sellAmount) || sellAmount <= 0 || !Number.isFinite(buyAmount) || buyAmount <= 0) {
          return { error: "bad_amount" as const };
        }
        if (!allowedPayMethods.has(payMethod) || !allowedReceiveMethods.has(receiveMethod)) {
          return { error: "bad_method" as const };
        }

        r.sellCurrency = sellCurrency;
        r.buyCurrency = buyCurrency;
        r.sellAmount = sellAmount;
        r.buyAmount = buyAmount;
        r.payMethod = payMethod;
        r.receiveMethod = receiveMethod;
        r.comment = comment || undefined;
        repriceCashCoinRequest(store, r, buyAmount);
        r.state_updated_at = new Date().toISOString();
        return { request: { ...r } };
      });
      if (result.error === "not_found") return res.status(404).json({ ok: false, error: "not_found" });
      if (result.error === "request_not_editable") return res.status(400).json({ ok: false, error: "request_not_editable" });
      if (result.error) return res.status(400).json({ ok: false, error: result.error });
      return res.json({ ok: true, request: result.request });
    } catch (e: any) {
      return res.status(e?.message === "not_admin" ? 403 : 401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // контакты (админ внутри miniapp)
  router.post("/staff/contacts/upsert", async (req, res) => {
    try {
      const { user } = await requireStaff(req);

      const tg_id = req.body?.tg_id ? Number(req.body.tg_id) : undefined;
      const username = normUsername(req.body?.username);
      const fullName = String(req.body?.fullName || req.body?.full_name || "").trim();
      const banksInput = (req.body as any)?.banks;
      const banks = banksInput !== undefined ? normalizeBankIcons(banksInput) : undefined;

      if (!tg_id && !username) return res.status(400).json({ ok: false, error: "tg_id_or_username_required" });

      const now = new Date().toISOString();
      const { result } = await mutateStore((store) => {
        return upsertContactRecord(store, {
          tg_id,
          username,
          fullName,
          banks: banks !== undefined ? normalizeBankIcons(banks) : undefined,
          now
        });
      });

      return res.json({ ok: true, contact: result, by: user.id });
    } catch (e: any) {
      return res.status(e?.message === "not_admin" ? 403 : 401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // список заявок (для владельца)
  router.get("/admin/requests", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();
      const requests = enrichRequestsWithSupport(
        [...(store.requests || [])].sort((a, b) =>
          String(b.created_at).localeCompare(String(a.created_at))
        ),
        (store.config as any)?.supportDialogs
      );

      return res.json({ ok: true, requests });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // изменить статус заявки (и отправить пуш пользователю через Telegram)
  router.post("/admin/requests/:id/state", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const id = String(req.params.id || "");
      const next = parseRequestState(req.body?.state);
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });
      if (!next) {
        return res.status(400).json({
          ok: false,
          error: "bad_state",
          hint: "state: new | in_progress | done | canceled"
        });
      }

      const { result } = await mutateStore((store) => {
        const r = (store.requests || []).find((x) => String((x as any).id) === id) as StoredRequest | undefined;
        if (!r) return { notFound: true as const };

        const changed = changeRequestState(store, r, next, user.id, req.body?.fundsReceived === true);
        const statusChange = next === 'done' ? promoteLoyaltyStatus(store, r.from.id, new Date().toISOString()) : null;
        return { notFound: false as const, request: { ...r }, changed, statusChange };
      });
      if (result.notFound) return res.status(404).json({ ok: false, error: "not_found" });
      const r = result.request as StoredRequest;

      await notifyStatusChange(opts.botToken, result.statusChange);
      // Уведомление пользователю (это и будет "push" на телефоне через Telegram)
      if (!result.changed) return res.json({ ok: true, request: r });
      const shortId = id.slice(-6);
      const text =
        `📣 Статус заявки обновлён\n` +
        `🆔 #${shortId}\n` +
        `🔁 ${r.sellCurrency} → ${r.buyCurrency}\n` +
        `💸 Отдаёте: ${requestBonusAmounts(r, formatAmount).sell}\n` +
        `🎯 Получаете: ${requestBonusAmounts(r, formatAmount).buy}\n` +
        `📌 Сейчас: ${requestStateLabel[next]}`;

      // бот может писать пользователю только если он уже нажал /start (в нашем случае это так)
      const tgRes = await fetch(`https://api.telegram.org/bot${opts.botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: r.from.id,
          text,
          disable_web_page_preview: true
        }),
        signal: AbortSignal.timeout(5_000)
      }).catch(() => null);
      const tgJson: any = await tgRes?.json().catch(() => null);
      if (!tgJson?.ok) {
        // не фейлим весь запрос, но возвращаем предупреждение
        return res.json({ ok: true, request: r, warn: tgJson?.description || "tg_send_failed" });
      }

      return res.json({ ok: true, request: r });
    } catch (e: any) {
      return res.status(requestErrorStatus(String(e?.message))).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/referrals/quote", async (req, res) => {
    try {
      const { user, blocked, status } = await requireAuth(req);
      if (blocked) return res.status(403).json({ ok: false, error: "blocked" });
      const p = req.body || {};
      const minimum = minimumVndSellAmount(String(p.sellCurrency), String(p.buyCurrency));
      if (minimum > 0 && Number(p.sellAmount) < minimum) {
        return res.status(400).json({ ok: false, error: "minimum_amount", minimum });
      }
      const store = await readCashCoinStore();
      let bonus;
      try {
        bonus = previewCashCoin(store, {
          tgId: user.id, sellCurrency: String(p.sellCurrency), buyCurrency: String(p.buyCurrency),
          sellAmount: Number(p.sellAmount), buyAmount: Number(p.buyAmount), redeemMinor: Number(p.redeemMinor ?? 0),
          payMethod: String(p.payMethod || '').toLowerCase().trim(), receiveMethod: String(p.receiveMethod || '').toLowerCase().trim(), status: normalizeStatus(status),
        });
      } catch (e: any) {
        if (e?.message === "referral_first_pending") {
          const pending = store.requests.find(r => r.from.id === user.id && (r.state === "new" || r.state === "in_progress") && !!r.cashcoin?.welcomeSell);
          return res.status(400).json({ ok: false, error: "referral_first_pending", requestId: pending?.id });
        }
        throw e;
      }
      res.setHeader("Cache-Control", "no-store");
      return res.json({ ok: true, bonus });
    } catch (e: any) { return res.status(requestErrorStatus(String(e?.message))).json({ ok: false, error: e?.message || "auth_failed" }); }
  });

  router.post("/requests", async (req, res) => {
    try {
      const { user, status } = await requireAuth(req);

      const p = req.body || {};
      const sellCurrency = String(p.sellCurrency || "") as Currency;
      const buyCurrency = String(p.buyCurrency || "") as Currency;
      const sellAmount = Number(p.sellAmount);
      const buyAmount = Number(p.buyAmount);
      const receiveMethod = String(p.receiveMethod || "").toLowerCase() as ReceiveMethod;
      const payMethod = String(p.payMethod || "").toLowerCase().trim();
      const comment = String(p.comment || "").trim().slice(0, 300);
      const attachmentImageDataUrl = typeof p.attachmentImageDataUrl === "string" ? String(p.attachmentImageDataUrl).trim() : "";
      const clientContact = String(p.clientContact || "").trim().replace(/\s+/g, " ").slice(0, 250);
      const language = String(p.language || "ru").toLowerCase() === "en" ? "en" : "ru";

      const allowedCur = new Set<Currency>(["RUB", "USD", "USDT", "VND", "EUR", "THB", "KZT"]);
      const allowedPay = allowedRequestPayMethods(sellCurrency, buyCurrency);
      const allowedReceive = allowedRequestReceiveMethods(buyCurrency);

      if (!allowedCur.has(sellCurrency) || !allowedCur.has(buyCurrency) || !isAllowedRequestPair(sellCurrency, buyCurrency)) {
        return res.status(400).json({ ok: false, error: "bad_currency" });
      }
      if (!Number.isFinite(sellAmount) || !Number.isFinite(buyAmount) || !(sellAmount > 0) || !(buyAmount > 0)) {
        return res.status(400).json({ ok: false, error: "bad_amount" });
      }
      const minimum = minimumVndSellAmount(sellCurrency, buyCurrency);
      if (minimum > 0 && sellAmount < minimum) {
        return res.status(400).json({ ok: false, error: "minimum_amount", minimum });
      }
      if (!allowedPay.has(payMethod) || !allowedReceive.has(receiveMethod)) {
        return res.status(400).json({ ok: false, error: "bad_method" });
      }

      const storeSnapshot = await readStore();
      const savedContact = findContact(storeSnapshot, { tg_id: user.id, username: user.username });
      const hasSavedContact = !!savedContact;
      const needsManualManagerContact = !String(user.username || "").trim();
      const effectiveClientContact = clientContact || String((savedContact as any)?.clientContact || "").trim().replace(/\s+/g, " ").slice(0, 250);

      const effStatus: UserStatus = normalizeStatus(status);

      // Requests are posted into a dedicated managers group (preferred).
      // The bot may also publish rates into another group, so we support 2 separate chat IDs.

      const dtDaNang = new Intl.DateTimeFormat("ru-RU", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      }).format(new Date()).replace(",", "");

      const requestId = randomUUID();
      const attachmentImageUrl = attachmentImageDataUrl
        ? saveRequestAttachmentImage(requestId, attachmentImageDataUrl)
        : undefined;

      const methodMap: Record<ReceiveMethod, string> = {
        cash: "наличные",
        transfer: "перевод",
        atm: "банкомат"
      };

      const request: StoredRequest = {
        id: requestId,
        activity_session_id: activitySession(p.sessionId),
        // By default заявки сразу "в работе"
        state: "in_progress",
        sellCurrency,
        buyCurrency,
        sellAmount,
        buyAmount,
        payMethod,
        receiveMethod,
        ...(comment ? { comment } : {}),
        ...(attachmentImageUrl ? { attachmentImageUrl } : {}),
        ...(effectiveClientContact ? { clientContact: effectiveClientContact } : {}),
        language,
        from: user,
	        status: effStatus,
        created_at: new Date().toISOString()
      };
      const { result } = await mutateStore((store) => {
        store.requests = store.requests || [];
        prepareReferralRequest(store, request, { redeemMinor: Number(p.redeemMinor ?? 0), quoteKey: String(p.bonusQuoteKey || "") });
        store.requests.push(request);
        if (effectiveClientContact) {
          upsertContactRecord(store, {
            tg_id: user.id,
            username: user.username,
            fullName: [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || undefined,
            clientContact: effectiveClientContact,
            now: new Date().toISOString()
          });
        }
        return {
          request,
          config: {
            requestsGroupChatId: Number((store.config as any)?.requestsGroupChatId) || undefined,
            groupChatId: Number((store.config as any)?.groupChatId) || undefined,
            adminTgIds: Array.isArray((store.config as any)?.adminTgIds) ? ([...(store.config as any).adminTgIds] as number[]) : []
          }
        };
      });
      const configSnapshot = result.config;
      const logContext = { orderId: request.id.slice(-6), traceId: res.locals.traceId };
      appLog("info", "request_saved", logContext);

      // Notify: post into requests group (preferred), fallback to private admins if not configured
      try {
        const shortId = request.id.slice(-6);
	        const who =
          (user.username
            ? `@${user.username}`
            : `${user.first_name || ""} ${user.last_name || ""}`.trim() || `id ${user.id}`) +
	          ` • статус: ${USER_STATUS_LABELS_RU[effStatus]}`;

        const payMap: Record<string, string> = { cash: "наличные", transfer: "перевод", atm: "банкомат", other: "другое" };

        const amounts = requestBonusAmounts(request, formatAmount);
        const text =
          `💱 Новая заявка (в работе)
` +
          `🆔 #${shortId}
` +
          `👤 ${who}
` +
          `🔁 ${sellCurrency} → ${buyCurrency}
` +
          `💸 Отдаёт: ${amounts.sell}
` +
          `🎯 Получит: ${amounts.buy}
` +
          `💳 Оплата: ${payMap[payMethod] || payMethod || "—"}
` +
          `📦 Получение: ${methodMap[receiveMethod]}
` +
          `${comment ? `📝 Комментарий: ${comment}
` : ""}` +
          `${attachmentImageUrl ? `📎 Фото приложено
` : ""}` +
          `${effectiveClientContact ? `☎️ Контакт клиента: ${effectiveClientContact}
` : ""}` +
          `🌐 Язык: ${language === "en" ? "English" : "Русский"}
` +
          `🕒 ${dtDaNang}`;

        const envReqGroup = process.env.REQUESTS_GROUP_CHAT_ID ? Number(process.env.REQUESTS_GROUP_CHAT_ID) : undefined;
        const envGroup = process.env.GROUP_CHAT_ID ? Number(process.env.GROUP_CHAT_ID) : undefined;
        const reqGroupChatId =
	          Number(configSnapshot?.requestsGroupChatId) || envReqGroup || Number(configSnapshot?.groupChatId) || envGroup;

        if (reqGroupChatId && Number.isFinite(reqGroupChatId)) {
          await sendTelegramRequestNotification(reqGroupChatId, text, attachmentImageUrl, { ...logContext, destination: "group" });
        } else {
          const recipients = (Array.isArray(opts.ownerTgIds) && opts.ownerTgIds.length)
            ? opts.ownerTgIds
            : opts.ownerTgId
	            ? [opts.ownerTgId]
	            : Array.isArray(configSnapshot?.adminTgIds)
	            ? (configSnapshot.adminTgIds as number[])
            : [];
          if (!recipients.length) appLog("warn", "request_telegram_skipped", { ...logContext, reason: "no_destination" });
          for (const rid of recipients) {
            await sendTelegramRequestNotification(rid, text, attachmentImageUrl, { ...logContext, destination: "owner" });
          }
        }
      } catch (error) {
        appLog("error", "request_telegram_failed", { ...logContext, ...errorDetails(error) });
      }

      res.json({ ok: true, id: request.id, state: request.state, hasSavedContact, needsManualManagerContact, cashcoin: request.cashcoin });
    } catch (e: any) {
      const message = String(e?.message || "auth_failed");
      appLog("warn", "request_create_rejected", { traceId: res.locals.traceId, ...errorDetails(e) });
      if (message === "bad_image") {
        return res.status(400).json({ ok: false, error: "bad_image" });
      }
      res.status(requestErrorStatus(message)).json({ ok: false, error: message });
    }
  });

  // --------------------
  // Client: my requests history
  // --------------------
  router.get("/requests/mine", async (req, res) => {
    try {
      const { user } = await requireAuth(req);
      const store = await readStore();
      const list = (store.requests || [])
        .filter((r) => Number((r as any)?.from?.id) === Number(user.id))
        .slice()
        .sort((a, b) => String((b as any)?.created_at || "").localeCompare(String((a as any)?.created_at || "")));
      return res.json({ ok: true, requests: list, loyalty: loyaltyVolume(store, user.id) });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // --------------------
  // Reviews (без звёзд):
  // - оставить отзыв можно только по выполненной заявке (state=done)
  // - отзыв сначала попадает на модерацию (pending)
  // - виден пользователям только после approve
  // - владелец может отвечать от имени компании
  // --------------------

  function reviewDisplayName(r: StoredReview): string {
    if (r.anonymous) return "Анонимно";
    if (r.username) return `@${r.username}`;
    const fn = String(r.first_name || "").trim();
    const ln = String(r.last_name || "").trim();
    const full = [fn, ln].filter(Boolean).join(" ").trim();
    if (full) return full;
    return `ID ${r.tg_id}`;
  }

  function toPublicReview(r: StoredReview): PublicReview {
    return {
      id: r.id,
      created_at: r.created_at,
      text: r.text,
      displayName: reviewDisplayName(r),
      anonymous: Boolean(r.anonymous),
      ...(r.company_reply?.text
        ? { company_reply: { text: r.company_reply.text, created_at: r.company_reply.created_at } }
        : {})
    };
  }

  // Публичный список: только одобренные
  router.get("/reviews", async (_req, res) => {
    const store = await readStore();
    const list = (store.reviews || [])
      .filter((r) => r && r.state === "approved")
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map(toPublicReview);
    res.json({ ok: true, reviews: list });
  });

  // Список сделок, по которым пользователь МОЖЕТ оставить отзыв
  router.get("/reviews/eligible", async (req, res) => {
    try {
      const { user } = await requireAuth(req);
      const store = await readStore();

      const mineDone = (store.requests || [])
        .filter((x) => x?.from?.id === user.id && x.state === "done")
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

      const reviewed = new Set(
        (store.reviews || [])
          .filter((r) => r && (r.state === "pending" || r.state === "approved"))
          .map((r) => String(r.requestId))
      );

      const eligible = mineDone
        .filter((r) => !reviewed.has(String(r.id)))
        .map((r) => ({
          id: r.id,
          created_at: r.created_at,
          sellCurrency: r.sellCurrency,
          buyCurrency: r.buyCurrency,
          sellAmount: r.sellAmount,
          buyAmount: r.buyAmount
        }));

      return res.json({ ok: true, eligible });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // Создать отзыв (pending)
  router.post("/reviews", async (req, res) => {
    try {
      const { user } = await requireAuth(req);
      const text = String(req.body?.text || "").trim();
      const anonymous = Boolean(req.body?.anonymous);
      const requestId = String(req.body?.requestId || req.body?.request_id || "").trim();

      if (!requestId) return res.status(400).json({ ok: false, error: "request_id_missing" });
      if (text.length < 3) return res.status(400).json({ ok: false, error: "text_too_short" });

      const review: StoredReview = {
        id: randomUUID(),
        requestId,
        tg_id: user.id,
        username: user.username,
        first_name: user.first_name,
        last_name: user.last_name,
        text,
        anonymous,
        state: "pending" as ReviewState,
        created_at: new Date().toISOString()
      };

      const { result } = await mutateStore((store) => {
        const reqObj = (store.requests || []).find((x) => String(x.id) === requestId);
        if (!reqObj) return { error: "request_not_found" as const };
        if (reqObj.from?.id !== user.id) return { error: "not_your_request" as const };
        if (reqObj.state !== "done") return { error: "request_not_done" as const };

        const exists = (store.reviews || []).some(
          (r) => r && String(r.requestId) === requestId && (r.state === "pending" || r.state === "approved")
        );
        if (exists) return { error: "already_reviewed" as const };

        store.reviews = store.reviews || [];
        store.reviews.push(review);
        return { review };
      });
      if (result.error === "request_not_found") return res.status(404).json({ ok: false, error: "request_not_found" });
      if (result.error === "not_your_request") return res.status(403).json({ ok: false, error: "not_your_request" });
      if (result.error === "request_not_done") return res.status(400).json({ ok: false, error: "request_not_done" });
      if (result.error === "already_reviewed") return res.status(400).json({ ok: false, error: "already_reviewed" });

      return res.json({ ok: true, id: review.id, state: review.state });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  // ---- Admin moderation ----
  router.get("/admin/reviews", async (req, res) => {
    try {
      const { isOwner } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });

      const store = await readStore();
      const list = (store.reviews || []).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const counts = {
        pending: list.filter((r) => r.state === "pending").length,
        approved: list.filter((r) => r.state === "approved").length,
        rejected: list.filter((r) => r.state === "rejected").length
      };

      return res.json({ ok: true, reviews: list, counts });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/reviews/:id/approve", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const id = String(req.params.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });

      const { result } = await mutateStore((store) => {
        const r = (store.reviews || []).find((x) => String(x.id) === id);
        if (!r) return { notFound: true as const };

        r.state = "approved";
        r.approved_at = new Date().toISOString();
        r.approved_by = user.id;
        return { notFound: false as const, review: { ...r } };
      });
      if (result.notFound) return res.status(404).json({ ok: false, error: "not_found" });
      return res.json({ ok: true, review: result.review });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/reviews/:id/reject", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const id = String(req.params.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });

      const { result } = await mutateStore((store) => {
        const r = (store.reviews || []).find((x) => String(x.id) === id);
        if (!r) return { notFound: true as const };

        r.state = "rejected";
        r.rejected_at = new Date().toISOString();
        r.rejected_by = user.id;
        return { notFound: false as const, review: { ...r } };
      });
      if (result.notFound) return res.status(404).json({ ok: false, error: "not_found" });
      return res.json({ ok: true, review: result.review });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  router.post("/admin/reviews/:id/reply", async (req, res) => {
    try {
      const { isOwner, user } = await requireAdmin(req);
      if (!isOwner) return res.status(403).json({ ok: false, error: "not_owner" });
      const id = String(req.params.id || "").trim();
      if (!id) return res.status(400).json({ ok: false, error: "bad_id" });

      const text = String(req.body?.text || "").trim();
      if (text.length < 1) return res.status(400).json({ ok: false, error: "text_required" });

      const { result } = await mutateStore((store) => {
        const r = (store.reviews || []).find((x) => String(x.id) === id);
        if (!r) return { notFound: true as const };

        r.company_reply = { text, created_at: new Date().toISOString(), by: user.id };
        return { notFound: false as const, review: { ...r } };
      });
      if (result.notFound) return res.status(404).json({ ok: false, error: "not_found" });
      return res.json({ ok: true, review: result.review });
    } catch (e: any) {
      return res.status(401).json({ ok: false, error: e?.message || "auth_failed" });
    }
  });

  return router;
}
