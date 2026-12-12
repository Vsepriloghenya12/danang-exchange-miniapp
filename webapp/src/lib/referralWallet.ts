import { referralApi, type MyReferrals } from "./referrals";
import { reportClientIssue } from "./diagnostics";

const walletFreshFor = 30_000;
let current: {
  token: string;
  data?: MyReferrals;
  loadedAt: number;
  pending?: Promise<MyReferrals>;
} | undefined;

export function cachedReferralWallet(token: string) {
  return current?.token === token ? current.data : undefined;
}

export function loadReferralWallet(token: string, force = false): Promise<MyReferrals> {
  if (!current || current.token !== token) current = { token, loadedAt: 0 };
  const entry = current;
  if (entry.pending && !force) return entry.pending;
  if (!force && entry.data && Date.now() - entry.loadedAt < walletFreshFor) return Promise.resolve(entry.data);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const pending = referralApi<MyReferrals>(token, "/referrals", undefined, controller.signal).then(data => {
    if (entry.pending === pending) {
      entry.data = data;
      entry.loadedAt = Date.now();
    }
    return data;
  }).catch(error => {
    reportClientIssue("referrals_load_failed", error);
    throw error;
  }).finally(() => {
    clearTimeout(timer);
    if (entry.pending === pending) entry.pending = undefined;
  });
  entry.pending = pending;
  return pending;
}
