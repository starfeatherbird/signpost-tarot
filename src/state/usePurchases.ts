import { useCallback, useEffect, useState } from 'react';
import { PRODUCT_DEEP_READING, PRODUCT_REMOVE_ADS } from '../config/purchases';
import { buyDeepReading, buyRemoveAds, configurePurchases, getCustomerInfo, getPrices, isAdFree, loadAdFree, purchasesAvailable, restorePurchases, saveAdFree, type PurchaseOutcome } from '../services/purchases';

/**
 * 결제 상태 훅. 로그인 사용자 id 가 바뀌면 RevenueCat 에 같은 id 로 맞추고, 광고 제거 여부·가격을 읽습니다.
 * accountReady: RevenueCat 의 현재 사용자가 로그인한 계정과 일치할 때만 true. 아니면 구매를 막고 retryAccount 로 다시 맞춥니다.
 * 결제를 쓸 수 없는 환경(웹, 키 없음)에서는 available=false 이고 나머지는 비어 있습니다.
 */
export type RestoreResult = 'restored' | 'none' | 'failed';

export function usePurchases(userId: string | null) {
  // 마지막으로 확인된 광고 제거 권한을 계정별로 기억해 두고 시작값으로 씁니다 (조회가 실패해도 광고가 다시 뜨지 않게).
  const [adFree, setAdFreeState] = useState(() => (purchasesAvailable ? loadAdFree(userId) : false));
  const [prices, setPrices] = useState<Partial<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [accountReady, setAccountReady] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const setAdFree = useCallback((value: boolean) => {
    setAdFreeState(value);
    saveAdFree(userId, value);
  }, [userId]);

  useEffect(() => {
    if (!purchasesAvailable) return;
    let active = true;
    setAccountReady(false);
    (async () => {
      const ok = await configurePurchases(userId);
      if (!active) return;
      setAccountReady(ok);
      if (!ok) return;
      const [info, priceMap] = await Promise.all([getCustomerInfo(userId), getPrices(userId)]);
      if (!active) return;
      // 조회에 실패(null)했을 때는 마지막으로 확인한 광고 제거 권한을 그대로 둡니다.
      if (info) setAdFree(isAdFree(info));
      setPrices(priceMap);
    })();
    return () => {
      active = false;
    };
  }, [userId, attempt, setAdFree]);

  const retryAccount = useCallback(() => setAttempt((n) => n + 1), []);

  const ACCOUNT_ERROR = { outcome: 'error' as const, message: '결제 계정을 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.' };
  const BUSY_ERROR = { outcome: 'error' as const, message: '다른 결제 작업이 진행 중이에요. 잠시 뒤 다시 시도해 주세요.' };

  /** 계정 설정이 안 된 상태라면 한 번 다시 맞춰 본 뒤 진행합니다. */
  const ensureAccount = useCallback(async (): Promise<boolean> => {
    if (accountReady) return true;
    const ok = await configurePurchases(userId);
    setAccountReady(ok);
    return ok;
  }, [accountReady, userId]);

  const purchaseRemoveAds = useCallback(async (): Promise<{ outcome: PurchaseOutcome; message?: string }> => {
    if (busy) return BUSY_ERROR;
    setBusy(true);
    try {
      if (!(await ensureAccount())) return ACCOUNT_ERROR;
      const r = await buyRemoveAds(userId);
      if (r.outcome === 'purchased') setAdFree(isAdFree(r.info));
      return r;
    } finally {
      setBusy(false);
    }
  }, [busy, ensureAccount, userId, setAdFree]);

  const purchaseDeepReading = useCallback(async (): Promise<{ outcome: PurchaseOutcome; message?: string }> => {
    if (busy) return BUSY_ERROR;
    setBusy(true);
    try {
      if (!(await ensureAccount())) return ACCOUNT_ERROR;
      return await buyDeepReading(userId);
    } finally {
      setBusy(false);
    }
  }, [busy, ensureAccount, userId]);

  /** 복원 결과: 되살림 / 구매 없음 / 확인 실패(재시도 안내) */
  const restore = useCallback(async (): Promise<RestoreResult> => {
    if (busy) return 'failed';
    setBusy(true);
    try {
      if (!(await ensureAccount())) return 'failed';
      const info = await restorePurchases(userId);
      if (!info) return 'failed'; // 조회 실패는 '권한 없음'이 아니므로 기존 상태를 유지합니다.
      const free = isAdFree(info);
      setAdFree(free);
      return free ? 'restored' : 'none';
    } finally {
      setBusy(false);
    }
  }, [busy, ensureAccount, userId, setAdFree]);

  return {
    available: purchasesAvailable,
    adFree,
    busy,
    accountReady,
    retryAccount,
    deepPrice: prices[PRODUCT_DEEP_READING] ?? null,
    removeAdsPrice: prices[PRODUCT_REMOVE_ADS] ?? null,
    purchaseRemoveAds,
    purchaseDeepReading,
    restore,
  };
}

export type PurchasesApi = ReturnType<typeof usePurchases>;
