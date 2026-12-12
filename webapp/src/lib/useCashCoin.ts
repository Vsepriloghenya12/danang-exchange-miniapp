import { useCallback, useEffect, useState } from "react";
import type { MyReferrals } from "./referrals";
import { cachedReferralWallet, loadReferralWallet } from "./referralWallet";

export default function useCashCoin(token: string, enabled: boolean) {
  const [wallet, setWallet] = useState<MyReferrals | null>(null);
  const refresh = useCallback(async () => {
    if (!enabled || !token || token === "demo") return;
    const data = await loadReferralWallet(token, true);
    setWallet(data);
    return data;
  }, [token, enabled]);
  useEffect(() => {
    let live = true;
    setWallet(enabled ? cachedReferralWallet(token) ?? null : null);
    const load = () => {
      if (!enabled || !token || token === "demo" || document.visibilityState === "hidden") return;
      loadReferralWallet(token).then(data => { if (live) setWallet(data); }).catch(() => {});
    };
    load();
    document.addEventListener("visibilitychange", load);
    window.addEventListener("focus", load);
    return () => { live = false; document.removeEventListener("visibilitychange", load); window.removeEventListener("focus", load); };
  }, [token, enabled]);
  return { wallet, refresh };
}
