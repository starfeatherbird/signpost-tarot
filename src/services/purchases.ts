import { LOG_LEVEL, PRODUCT_CATEGORY, Purchases, PURCHASES_ERROR_CODE, type CustomerInfo, type PurchasesStoreProduct } from '@revenuecat/purchases-capacitor';
import { ENTITLEMENT_AD_FREE, PRODUCT_DEEP_READING, PRODUCT_REMOVE_ADS, REVENUECAT_ANDROID_KEY } from '../config/purchases';
import { isNativeApp } from './native';
import { readJson, writeJson } from './storage';

/**
 * 인앱 결제 (RevenueCat). 네이티브 앱 + SDK 키가 있을 때만 동작합니다.
 * - 사용자 id 는 Supabase 로그인 id 를 씁니다(서버가 같은 id 로 구매를 확인). 로그아웃하면 익명 id 로 돌아갑니다.
 * - 광고 제거: entitlement `ad_free` 가 활성이면 true.
 * - 심층 상담 1회: 소모성 상품. 구매 사실은 서버가 RevenueCat 에서 확인하고 상담 1건에 1회를 묶습니다.
 */
export const purchasesAvailable = isNativeApp && REVENUECAT_ANDROID_KEY.length > 0;

const UNKNOWN_USER = '\u0000unknown'; // 계정 전환이 실패해 SDK 의 현재 사용자를 모르는 상태 (다음에 다시 맞춥니다)
let configuredFor: string | null | undefined; // undefined = 아직 configure 안 함

export type PurchaseOutcome = 'purchased' | 'cancelled' | 'error';

// 초기화·계정 전환은 한 번에 하나씩 차례로 실행합니다.
let queue: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** SDK 의 현재 사용자 id 가 인증된 계정과 같은지 확인합니다 (비회원이면 익명 id 여야 함). */
async function sdkMatches(userId: string | null): Promise<boolean> {
  const { isAnonymous } = await Purchases.isAnonymous();
  if (!userId) return isAnonymous;
  const { appUserID } = await Purchases.getAppUserID();
  return !isAnonymous && appUserID === userId;
}

// 가장 최근에 요청된 계정. 큐에서 기다리던 구매·조회 작업은 시작 계정과 이 값이 다르면 중단됩니다.
let requestedUser: string | null | undefined;

/**
 * RevenueCat 사용자를 로그인한 계정(없으면 익명)에 맞춥니다.
 * 맞춰졌고 SDK 의 현재 사용자가 계정과 일치할 때만 true. 실패하면 false 이며 구매를 막아야 합니다.
 */
export function configurePurchases(userId: string | null): Promise<boolean> {
  if (!purchasesAvailable) return Promise.resolve(false);
  requestedUser = userId;
  return serialize(() => configureNow(userId));
}

type Guarded<T> = { ok: true; value: T } | { ok: false };

/**
 * 계정 확인부터 작업이 끝날 때까지 SDK 계정 변경과 같은 큐에서 실행합니다.
 * 시작 계정이 더 이상 현재 계정이 아니거나 계정을 맞추지 못하면 실행하지 않고 {ok:false}.
 * fn 에 넘기는 current() 는 단계 사이사이에 계정이 그대로인지 확인하는 데 씁니다.
 */
function onAccount<T>(userId: string | null, fn: (current: () => boolean) => Promise<T>): Promise<Guarded<T>> {
  if (!purchasesAvailable) return Promise.resolve({ ok: false });
  return serialize(async () => {
    const current = () => requestedUser === undefined || requestedUser === userId;
    if (!current() || !(await configureNow(userId)) || !current()) return { ok: false } as const;
    return { ok: true, value: await fn(current) } as const;
  });
}

async function configureNow(userId: string | null): Promise<boolean> {
  {
    try {
      if (configuredFor === undefined) {
        await Purchases.setLogLevel({ level: import.meta.env.DEV ? LOG_LEVEL.DEBUG : LOG_LEVEL.WARN });
        await Purchases.configure({ apiKey: REVENUECAT_ANDROID_KEY, appUserID: userId ?? undefined });
        configuredFor = userId;
      } else if (configuredFor !== userId || !(await sdkMatches(userId))) {
        configuredFor = UNKNOWN_USER;
        if (userId) await Purchases.logIn({ appUserID: userId });
        else if (!(await Purchases.isAnonymous()).isAnonymous) await Purchases.logOut();
        configuredFor = userId;
      }
      if (await sdkMatches(userId)) return true;
      configuredFor = UNKNOWN_USER;
      console.warn('[purchases] SDK user does not match the signed-in account');
      return false;
    } catch (err) {
      console.warn('[purchases] configure failed', err);
      if (configuredFor !== undefined) configuredFor = UNKNOWN_USER;
      return false;
    }
  }
}

export function isAdFree(info: CustomerInfo | null | undefined): boolean {
  return !!info?.entitlements.active[ENTITLEMENT_AD_FREE];
}

/** 조회 실패(계정 불일치 포함)는 null. 광고 제거 '없음'과 구분하세요. */
export async function getCustomerInfo(userId: string | null): Promise<CustomerInfo | null> {
  const r = await onAccount(userId, async () => {
    try {
      return (await Purchases.getCustomerInfo()).customerInfo;
    } catch {
      return null;
    }
  });
  return r.ok ? r.value : null;
}

/** 두 상품의 스토어 가격 문구. 못 받으면 빈 객체. */
export async function getPrices(userId: string | null): Promise<Partial<Record<string, string>>> {
  const r = await onAccount(userId, async () => {
    try {
      const { products } = await Purchases.getProducts({ productIdentifiers: [PRODUCT_DEEP_READING, PRODUCT_REMOVE_ADS], type: PRODUCT_CATEGORY.NON_SUBSCRIPTION });
      return Object.fromEntries(products.map((p: PurchasesStoreProduct) => [p.identifier, p.priceString]));
    } catch (err) {
      console.warn('[purchases] getProducts failed', err);
      return {};
    }
  });
  return r.ok ? r.value : {};
}

const ACCOUNT_CHANGED = { outcome: 'error' as const, message: '결제 계정이 바뀌어 중단했어요. 다시 시도해 주세요.' };

async function buy(userId: string | null, productId: string): Promise<{ outcome: PurchaseOutcome; info?: CustomerInfo; message?: string }> {
  if (!purchasesAvailable) return { outcome: 'error', message: '이 환경에서는 결제를 사용할 수 없어요.' };
  const r = await onAccount(userId, async (current): Promise<{ outcome: PurchaseOutcome; info?: CustomerInfo; message?: string }> => {
    try {
      const { products } = await Purchases.getProducts({ productIdentifiers: [productId], type: PRODUCT_CATEGORY.NON_SUBSCRIPTION });
      const product = products[0];
      if (!product) return { outcome: 'error', message: '스토어에서 상품을 찾지 못했어요. 잠시 뒤 다시 시도해 주세요.' };
      if (!current()) return ACCOUNT_CHANGED; // 상품 조회를 기다리는 사이 계정이 바뀌었다면 결제창을 열지 않습니다.
      const { customerInfo } = await Purchases.purchaseStoreProduct({ product });
      return { outcome: 'purchased', info: customerInfo };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e?.code === PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR) return { outcome: 'cancelled' };
      console.warn('[purchases] purchase failed', err);
      return { outcome: 'error', message: '결제를 마치지 못했어요. 잠시 뒤 다시 시도해 주세요.' };
    }
  });
  return r.ok ? r.value : ACCOUNT_CHANGED;
}

export const buyDeepReading = (userId: string | null) => buy(userId, PRODUCT_DEEP_READING);
export const buyRemoveAds = (userId: string | null) => buy(userId, PRODUCT_REMOVE_ADS);

/** 기기를 바꿨을 때 이전 구매(광고 제거) 되살리기. 조회 실패는 null (구매 없음과 구분). */
export async function restorePurchases(userId: string | null): Promise<CustomerInfo | null> {
  const r = await onAccount(userId, async () => {
    try {
      return (await Purchases.restorePurchases()).customerInfo;
    } catch (err) {
      console.warn('[purchases] restore failed', err);
      return null;
    }
  });
  return r.ok ? r.value : null;
}

// ---- 광고 제거 권한 기억 (계정별). 시작할 때 조회가 실패해도 마지막으로 확인된 값을 씁니다. ----
const adFreeKey = (userId: string | null) => `tarot-counsel.adfree.${userId ?? 'guest'}.v1`;

export function loadAdFree(userId: string | null): boolean {
  return readJson(adFreeKey(userId), (v): v is boolean => typeof v === 'boolean') ?? false;
}

export function saveAdFree(userId: string | null, value: boolean): void {
  writeJson(adFreeKey(userId), value);
}
