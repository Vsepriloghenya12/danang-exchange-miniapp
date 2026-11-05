import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createHmac } from "node:crypto";
import express from "express";
import { EXCHANGE_RATE_PAIRS } from "../webapp/src/domain/exchange.ts";
import { MARKUP_DIRECTIONS, defaultBonuses } from "../webapp/src/domain/pricing.ts";

test("API persists all pairs and publishes with bounded Telegram requests", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "danang-regression-"));
  process.env.STORE_PATH = join(dir, "store.json");
  delete process.env.DATABASE_URL;
  process.env.ADMIN_WEB_KEY = "test-only-key";
  process.env.GROUP_CHAT_ID = "@test_rates_channel";
  process.env.TMA_LINK = "https://t.me/test_rates_bot?startapp=rates";
  const { createApiRouter } = await import("../server/src/routes.ts");
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRouter({ botToken: "test-token" }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address() as { port: number };
  const localFetch = globalThis.fetch;
  const calls: Array<{ method: string; body: any }> = [];
  let mode: "ok" | "denied" | "blocked" | "unauthorized" | "timeout" | "photo-rejected" = "ok";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(String(url).startsWith("https://api.telegram.org/"), "Unexpected external request");
    assert.ok(init?.signal, "Telegram requests must have a timeout");
    const method = String(url).split("/").at(-1)!;
    const body = typeof init.body === "string" ? JSON.parse(init.body)
      : init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : init.body;
    if (method === "sendAnimation") {
      assert.ok(init.body instanceof FormData);
      assert.equal(new Headers(init.headers).get("content-type"), null, "fetch must generate the multipart boundary");
    }
    calls.push({ method, body });
    if (mode === "timeout") throw new DOMException("Timed out", "TimeoutError");
    if (mode === "unauthorized") return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
    if (mode === "blocked") return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
    if (mode === "denied") return Response.json({ ok: false, description: "Forbidden: bot is not a member of the channel chat" });
    if (mode === "photo-rejected" && method === "sendPhoto") return Response.json({ ok: false, description: "Bad Request: message caption is too long" });
    if (method === "getMe") return Response.json({ ok: true, result: { username: "test_rates_bot" } });
    return Response.json({ ok: true, result: { message_id: 42 } });
  });
  const api = async (path: string, body?: any, auth = true) => {
    const response = await localFetch(`http://127.0.0.1:${address.port}/api${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(auth ? { "x-admin-key": "test-only-key" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as any };
  };
  const assertStatusAnimation = async (status: "silver" | "gold") => {
    const call = calls.at(-1)!;
    assert.equal(call.method, "sendAnimation");
    assert.equal(call.body.chat_id, "123");
    assert.equal(call.body.show_caption_above_media, "true");
    const file = call.body.animation as File;
    assert.equal(file.type, "video/mp4");
    const expected = status === "silver" ? {
      filename: "IMG_6060.MP4",
      caption: 'Ваш статус в приложении изменен на "СЕРЕБРО"\nС этого момента при расчёте курса обмена будет применён дополнительный повышающий коэффициент. Спасибо, что остаётесь с нами!',
    } : {
      filename: "IMG_6061.MP4",
      caption: 'Ваш статус в приложении изменен на "ЗОЛОТО"\nС этого момента при расчёте курса обмена дополнительный повышающий коэффициент будет ещё больше. Спасибо, что остаётесь с нами!',
    };
    assert.equal(file.name, expected.filename);
    assert.equal(call.body.caption, expected.caption);
    const { readFile } = await import("node:fs/promises");
    const bundledFile = await readFile(new URL(`../server/assets/status/${expected.filename}`, import.meta.url));
    const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
    assert.equal(hash(new Uint8Array(await file.arrayBuffer())), hash(bundledFile));
    assert.ok(file.size > 0);
  };

  const rates = Object.fromEntries(EXCHANGE_RATE_PAIRS.filter(p => p.mode === "vnd").map(p => [p.base, { buy_vnd: 100.25, sell_vnd: 110.75 }]));
  rates.EUR = { buy_vnd: 28_123.45, sell_vnd: 28_200 };
  const cross = Object.fromEntries(EXCHANGE_RATE_PAIRS.filter(p => p.mode === "g").map(p => [`${p.base}/${p.quote}`, { buy: 10.125, sell: 11.375 }]));
  assert.equal((await api("/admin/rates/today", { rates, cross })).status, 200);
  const savedRates = (await api("/rates/today")).data.data;
  assert.deepEqual(savedRates.rates, rates);
  assert.deepEqual(savedRates.cross, cross);

  const bonuses = defaultBonuses();
  bonuses.pairs = Object.fromEntries(MARKUP_DIRECTIONS.map(d => [d.key, { tiers: [{ min: 0, standard: 0.1, silver: 0.2, gold: 0.3 }], methods: { cash: 0.01, transfer: 0.02, atm: 0.03 } }]));
  assert.equal((await api("/admin/bonuses", { bonuses })).status, 200);
  assert.deepEqual((await api("/bonuses")).data.bonuses.pairs, bonuses.pairs);

  await t.test("negative modifiers and KZT rates survive saving and reloading", async () => {
    bonuses.pairs["RUB>USDT"].tiers[0].silver = -0.5;
    bonuses.pairs["USD>KZT"].tiers[0].gold = -2;
    bonuses.pairs["KZT>RUB"].methods.transfer = -0.005;
    assert.equal((await api("/admin/bonuses", { bonuses })).status, 200);
    const reloaded = (await api("/bonuses")).data.bonuses;
    assert.equal(reloaded.pairs["RUB>USDT"].tiers[0].silver, -0.5);
    assert.equal(reloaded.pairs["USD>KZT"].tiers[0].gold, -2);
    assert.equal(reloaded.pairs["KZT>RUB"].methods.transfer, -0.005);
    assert.equal(savedRates.rates.KZT.buy_vnd, 100.25);
    assert.equal(Object.keys(savedRates.cross).length, 15);
  });

  assert.equal((await api("/admin/publish-template")).data.chatId, "@test_rates_channel");
  assert.equal((await api("/admin/publish-target", { chatId: "@other_channel" }, false)).status, 401);
  assert.equal((await api("/admin/publish-target", { chatId: "invalid" })).status, 400);
  assert.equal((await api("/admin/publish-target", { chatId: "https://t.me/other_channel" })).status, 200);
  assert.equal((await api("/admin/publish-template")).data.chatId, "@other_channel");

  const payload = { template: "Курс {{date}}\n{{rates}}" };
  const published = await api("/admin/publish", payload);
  assert.equal(published.status, 200);
  assert.equal(published.data.message_id, 42);
  assert.equal(calls.at(-1)?.body.chat_id, "@other_channel");
  assert.ok(!calls.at(-1)?.body.text.includes("{{"));
  assert.match(calls.at(-1)?.body.text, /100 USD — 10 025 vnd\n\n100 EUR — 2 812 345 vnd\n\n50 000 KZT/);
  assert.match(calls.at(-1)?.body.text, /50 000 KZT — 5 012 500 vnd\n\n5 000 THB — 501 250 vnd/);
  assert.doesNotMatch(calls.at(-1)?.body.text, /💸|💵/);

  await t.test("rate posts require valid EUR, KZT and THB rates before sending to Telegram", async () => {
    const { mutateStore } = await import("../server/src/store.ts");
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
    for (const currency of ["EUR", "KZT", "THB"] as const) {
      for (const invalid of [undefined, 0, -1]) {
        await mutateStore(store => {
          if (invalid === undefined) delete store.ratesByDate[today].rates[currency];
          else store.ratesByDate[today].rates[currency] = { buy_vnd: invalid, sell_vnd: 110.75 };
        });
        const before = calls.length;
        const result = await api("/admin/publish", payload);
        assert.equal(result.status, 400);
        assert.equal(result.data.error, "rates_missing");
        assert.ok(result.data.message.includes(currency));
        assert.equal(calls.length, before);
      }
      await mutateStore(store => { store.ratesByDate[today].rates[currency] = rates[currency]; });
    }
    assert.equal((await api("/admin/publish", payload)).status, 200);
  });

  const callsBeforeNoAuth = calls.length;
  assert.equal((await api("/admin/publish", payload, false)).status, 401);
  assert.equal(calls.length, callsBeforeNoAuth, "Reject missing admin credentials before contacting Telegram");

  mode = "unauthorized";
  const unauthorized = await api("/admin/publish", payload);
  assert.equal(unauthorized.status, 502, "Telegram authentication failure is not an admin login failure");
  assert.equal(unauthorized.data.error, "Unauthorized");
  assert.match(unauthorized.data.message, /BOT_TOKEN.*api/);
  assert.ok(!unauthorized.data.message.includes("test-token"));

  mode = "denied";
  const denied = await api("/admin/publish", payload);
  assert.equal(denied.status, 502);
  assert.match(denied.data.message, /администраторы/);

  mode = "timeout";
  const callsBefore = calls.length;
  const timedOut = await api("/admin/publish", payload);
  assert.equal(timedOut.status, 504);
  assert.match(timedOut.data.message, /не ответил вовремя/);
  assert.equal(calls.length, callsBefore + 1, "Never retry an ambiguous send timeout");

  mode = "photo-rejected";
  const fallback = await api("/admin/publish", { ...payload, imageDataUrl: "data:image/png;base64,aGVsbG8=" });
  assert.equal(fallback.data.mode, "message_fallback");
  assert.deepEqual(calls.slice(-2).map(c => c.method), ["sendPhoto", "sendMessage"]);

  mode = "ok";
  delete process.env.TMA_LINK;
  delete process.env.BOT_USERNAME;
  assert.equal((await api("/admin/publish", payload)).status, 200);
  assert.deepEqual(calls.slice(-2).map(c => c.method), ["getMe", "sendMessage"]);

  const { readStore, upsertUserFromTelegram } = await import("../server/src/store.ts");
  await upsertUserFromTelegram({ id: 123, username: "client_one" });

  await t.test("owner credit works outside staging and rejects unauthenticated clients and managers", async () => {
    const { mutateStore } = await import("../server/src/store.ts");
    const payload = { id: "owner-credit-api-retry", tgId: 123, cents: 12345, currency: "CashCoin", note: "Подарок клиенту" };
    assert.equal((await api("/admin/referrals/credit", payload, false)).status, 401);
    await mutateStore(store => { store.config.adminTgIds = [987]; });
    for (const id of [123, 987]) {
      const fields = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: "Test" }) });
      const data = [...fields.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
      const secret = createHmac("sha256", "WebAppData").update("test-token").digest();
      fields.set("hash", createHmac("sha256", secret).update(data).digest("hex"));
      const response = await localFetch(`http://127.0.0.1:${address.port}/api/admin/referrals/credit`, {
        method: "POST", headers: { "content-type": "application/json", "x-telegram-init-data": fields.toString() }, body: JSON.stringify(payload),
      });
      assert.equal(response.status, 403);
    }
    assert.equal((await api("/admin/referrals/credit", { ...payload, currency: "USD" })).status, 400);
    assert.equal((await api("/admin/referrals/credit", { ...payload, note: "" })).status, 400);
    const results = await Promise.all([api("/admin/referrals/credit", payload), api("/admin/referrals/credit", payload)]);
    for (const result of results) assert.equal(result.status, 200);
    assert.equal((await api("/admin/referrals/credit", { ...payload, cents: 1 })).status, 400);
    const entries = (await readStore()).bonusLedger.filter(e => e.id === `manual-credit:${payload.id}`);
    assert.equal(entries.length, 1); assert.equal(entries[0].cents, 12345); assert.equal(entries[0].by, 0);
    assert.equal(entries[0].kind, "manual_credit");
    const report = (await api("/admin/referrals")).data;
    assert.equal(report.accounts.find((a: any) => a.tgId === 123).availableCents, 12345);
    assert.equal((await api("/admin/referrals/payout", { ...payload, id: "owner-credit-api-payout" })).status, 200);
    assert.equal((await api("/admin/referrals")).data.accounts.find((a: any) => a.tgId === 123).balanceCents, 0);
  });

  await t.test("API accepts KZT transfer requests and rejects cash in both directions", async () => {
    const { mutateStore } = await import("../server/src/store.ts");
    await mutateStore(store => {
      store.config.adminTgIds = [987];
      store.requests.push({ id: "kzt-test", state: "in_progress", sellCurrency: "RUB", buyCurrency: "VND", sellAmount: 10000, buyAmount: 3000000, payMethod: "transfer", receiveMethod: "transfer", from: { id: 123 }, status: "standard", created_at: new Date().toISOString() });
    });
    const fields = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 987, first_name: "Test" }) });
    const data = [...fields.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
    const secret = createHmac("sha256", "WebAppData").update("test-token").digest();
    fields.set("hash", createHmac("sha256", secret).update(data).digest("hex"));
    for (const [sellCurrency, buyCurrency] of [["KZT", "VND"], ["USD", "KZT"]]) {
      const body = { sellCurrency, buyCurrency, sellAmount: 100, buyAmount: 500, payMethod: sellCurrency === "USD" ? "cash" : "transfer", receiveMethod: "transfer" };
      for (const invalid of [false, true]) {
        const payload = invalid ? { ...body, ...(sellCurrency === "KZT" ? { payMethod: "cash" } : { receiveMethod: "cash" }) } : body;
        const response = await localFetch(`http://127.0.0.1:${address.port}/api/staff/requests/kzt-test`, {
          method: "POST", headers: { "content-type": "application/json", "x-telegram-init-data": fields.toString() }, body: JSON.stringify(payload),
        });
        const result = await response.json() as any;
        assert.equal(response.status, invalid ? 400 : 200, JSON.stringify(result));
        if (invalid) assert.equal(result.error, "bad_method");
        else assert.equal(result.request.buyCurrency, buyCurrency);
      }
    }
  });

  await t.test("status saves notify once, including concurrent saves and downgrades", async () => {
    let before = calls.length;
    assert.equal((await api("/admin/users/123/status", { status: "gold" }, false)).status, 401);
    assert.equal((await api("/admin/users/123/status", { status: "invalid" })).status, 400);
    assert.equal(calls.length, before);
    const results = await Promise.all([
      api("/admin/users/123/status", { status: "gold" }),
      api("/admin/users/123/status", { status: "gold" }),
    ]);
    assert.deepEqual(results.map(r => r.data.notification.state).sort(), ["sent", "unchanged"]);
    assert.equal(calls.length, before + 1);
    await assertStatusAnimation("gold");
    assert.equal((await readStore()).users["123"].status, "gold");
    before = calls.length;
    assert.equal((await api("/admin/users/123/status", { status: "standard" })).data.notification.state, "sent");
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)?.method, "sendMessage");
    assert.match(calls.at(-1)?.body.text, /«золото» → «стандарт»/);
  });

  await t.test("contact edits resolve usernames and keep user status in sync", async () => {
    const beforeInvalid = calls.length;
    assert.equal((await api("/admin/contacts/upsert", { tg_id: -100123, status: "gold" })).status, 400);
    assert.equal(calls.length, beforeInvalid);
    const changed = await api("/admin/contacts/upsert", { username: "@CLIENT_ONE", status: "silver" });
    assert.equal(changed.data.notification.state, "sent");
    assert.equal(changed.data.contact.tg_id, 123);
    await assertStatusAnimation("silver");
    assert.equal((await readStore()).users["123"].status, "silver");
    const before = calls.length;
    await api("/admin/contacts/upsert", { username: "client_one", status: "silver", fullName: "New name" });
    await api("/admin/contacts/upsert", { username: "client_one", banks: [] });
    assert.equal(calls.length, before);
    const unknown = await api("/admin/contacts/upsert", { username: "unknown_client", status: "gold" });
    assert.equal(unknown.data.notification.state, "skipped");
    assert.equal(calls.length, before, "Never try to DM a private user by username");
    const linked = await api("/admin/contacts/upsert", { username: "unknown_client", tg_id: 456, status: "gold" });
    assert.equal(linked.data.notification.state, "unchanged", "Linking an ID is not a status change");
    assert.equal(calls.length, before);
    assert.equal((await readStore()).users["456"].status, "gold");
  });

  await t.test("delivery errors never undo a saved status or retry ambiguous sends", async () => {
    mode = "unauthorized";
    const rejected = await api("/admin/users/123/status", { status: "gold" });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.data.notification.state, "failed");
    assert.match(rejected.data.notification.message, /BOT_TOKEN/);
    assert.equal((await readStore()).users["123"].status, "gold");
    mode = "timeout";
    const before = calls.length;
    const timedOut = await api("/admin/users/123/status", { status: "silver" });
    assert.equal(timedOut.data.notification.state, "failed");
    assert.equal(calls.length, before + 1);
    assert.equal((await readStore()).users["123"].status, "silver");
    mode = "blocked";
    const blocked = await api("/admin/users/123/status", { status: "standard" });
    assert.equal(blocked.status, 200);
    assert.equal(blocked.data.notification.state, "failed");
    assert.match(blocked.data.notification.message, /не заблокирован/);
    assert.equal((await readStore()).users["123"].status, "standard");
    mode = "ok";
  });

  await t.test("setstatus bot command sends the same client notification", async () => {
    const { createBot } = await import("../server/src/bot.ts");
    const { Telegram } = await import("telegraf");
    const replies: any[] = [];
    const replyMock = t.mock.method(Telegram.prototype, "callApi", async (method: string, payload: any) => {
      assert.equal(method, "sendMessage");
      replies.push(payload);
      return { message_id: 100 };
    });
    try {
      const bot = createBot({ token: "test-token", ownerTgIds: [999] });
      bot.botInfo = { id: 111, is_bot: true, first_name: "Test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
      const command = (id: number) => bot.handleUpdate({ update_id: id, message: {
        message_id: id, date: 1, from: { id: 999, is_bot: false, first_name: "Owner" },
        chat: { id: 999, type: "private", first_name: "Owner" },
        text: "/setstatus 123 gold", entities: [{ offset: 0, length: 10, type: "bot_command" }],
      } });
      const before = calls.length;
      await command(1);
      await command(2);
      assert.equal(calls.length, before + 1);
      await assertStatusAnimation("gold");
      assert.equal(replies.length, 2);
      assert.match(replies[0].text, /отправлено уведомление/);
      assert.match(replies[1].text, /не изменился/);
    } finally {
      replyMock.mock.restore();
    }
  });
});
