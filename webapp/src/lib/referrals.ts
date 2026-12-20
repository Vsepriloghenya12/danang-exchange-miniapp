export type BonusEntry = { id: string; tg_id?: number; cents: number; currency?: "CashCoin" | "USD"; kind: "welcome" | "referrer" | "payout" | "redemption" | "test_credit" | "manual_credit"; created_at: string; request_id?: string; note?: string };
export type BonusSummary = { legacyUsdCents?: number; balanceCents: number; availableCents?: number; reservedCents?: number; invitedCount: number; completedCount: number; earnedCents: number; paidCents: number };
export type MyReferrals = BonusSummary & { welcomeAvailable?: boolean; walletQuote?: { ratesDate: string; rates: Record<string, number>; key: string }; link: string | null; referred: boolean; rewarded: boolean; referralRejected?: string; history: BonusEntry[] };
export type ReferralReport = {
  testCreditsEnabled?: boolean;
  accounts: (BonusSummary & { tgId: number; name: string; fullName?: string; adminName?: string })[];
  referrals: { inviter: { tgId: number; name: string }; friend: { tgId: number; name: string }; invitedAt: string; rewardedAt?: string; firstRequestId?: string; status: string; completedCount: number; volume: Record<string, number>; inviterCents: number; friendCents: number; friendBonus?: { amount: number; currency: string; received: number; receiveCurrency: string } }[];
  ledger: BonusEntry[];
};
export function matchesBonusAccount(account: ReferralReport['accounts'][number], search: string) {
  const normalize = (s: string) => s.toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/@/g, '').trim();
  const text = normalize(`${account.name} ${account.fullName || ''} ${account.adminName || ''} ${account.tgId}`);
  return normalize(search).split(/\s+/).every(part => text.includes(part));
}
export function cashcoin(cents: number, isEn = false) {
  const amount = cents / 100;
  const category = new Intl.PluralRules(isEn ? "en" : "ru").select(amount);
  const unit = isEn ? (category === "one" ? "bonus" : "bonuses") : category === "one" ? "бонус" : (category === "few" || category === "other") ? "бонуса" : "бонусов";
  return `${amount.toLocaleString(isEn ? "en-US" : "ru-RU", { maximumFractionDigits: 2 })} ${unit}`;
}
const errors: Record<string, string> = {
  referral_delivery_rates_missing: "Для вычета доставки нужен курс получаемой валюты на сегодня. Обратитесь к менеджеру.",
  referral_delivery_exceeds_amount: "Сумма получения должна быть больше стоимости доставки.",
  referral_currency_changed: "Бонусный счёт обновлён. Обновите страницу перед операцией.",
  referral_base_amount_required: "Обновите страницу. В редакторе указываются суммы без бонусов; бонусы пересчитываются отдельно.",
  referral_test_only: "Тестовые начисления доступны только владельцу в тестовом сервисе.",
  referral_quote_changed: "Курс или бонусы изменились. Проверьте обновлённые суммы и отправьте заявку ещё раз.",
  referral_first_pending: "У вас уже есть заявка в работе с бонусом первого обмена. Бонус сохранён в ней. Откройте историю заявок или дождитесь завершения обмена.",
  referral_bonus_too_small: "Этого количества бонусов пока недостаточно для выбранной валюты.",
  referral_bad_amount: "Проверьте сумму обмена.",
  referral_rates_missing: "Для пересчёта бонусов нужны курсы обменника на сегодня. Обратитесь к менеджеру.",
  referral_completed_locked: "Деньги по этой заявке подтверждены. Завершённую сделку нельзя открыть повторно или отменить.",
  funds_received_required: "Подтвердите получение денег и завершение обмена.",
  referral_insufficient_balance: "На бонусном счёте недостаточно средств.",
  referral_bad_credit: "Укажите клиента, сумму от 0,01 до 1 000 000 бонусов и комментарий до 300 символов.",
  referral_bad_payout: "Укажите клиента, сумму с точностью до 0,01 бонуса и комментарий к операции.",
  referral_payout_conflict: "Эта операция уже записана с другими данными. Обновите историю.",
};
export function referralError(error: string) { return errors[error] || error || "Не удалось загрузить данные. Попробуйте ещё раз."; }
export class ReferralApiError extends Error {
  constructor(public code: string, public requestId?: string) {
    super(code === "referral_first_pending" && requestId
      ? `Заявка #${requestId.slice(-6)} уже в работе. Бонус первого обмена сохранён в ней. Откройте историю заявок или дождитесь завершения обмена.`
      : referralError(code));
    this.name = "ReferralApiError";
  }
}
export async function referralApi<T>(token: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const auth: Record<string, string> = token.startsWith("adminkey:") ? { "x-admin-key": token.slice(9) } : { "x-telegram-init-data": token };
  const multipart = body instanceof FormData;
  const response = await fetch(`/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    cache: "no-store",
    headers: multipart ? auth : { ...auth, "content-type": "application/json" },
    body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new ReferralApiError(String(data.error || "request_failed"), typeof data.requestId === "string" ? data.requestId : undefined);
  return data as T;
}

export const bonusEntryAmount = (entry: BonusEntry, isEn = false) => entry.currency === "CashCoin" ? cashcoin(entry.cents, isEn) : `${(entry.cents / 100).toFixed(2)} USD`;
