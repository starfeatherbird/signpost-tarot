/**
 * 심층 상담 구매 확인 (RevenueCat).
 * - 앱은 RevenueCat 에 Supabase 사용자 id 를 app_user_id 로 등록하므로, 서버는 같은 id 로 구매 내역을 조회합니다.
 * - 심층 1회(deep_reading_1)는 소모성 상품입니다. "어느 거래를 어느 상담에 썼는지"를 tarot_deep_uses 표에 남깁니다.
 *   한 거래는 한 상담(고민·카드 지문)에만 쓰이고, 같은 상담의 재정리는 다시 차감하지 않으며,
 *   추가 질문은 상담당 DEEP_FOLLOWUP_LIMIT 회입니다. 상태 변화는 DB 함수(supabase/sql/deep_uses_v2.sql)가 원자적으로 처리합니다.
 * - REVENUECAT_SECRET_KEY 시크릿이 없으면 확인을 하지 않습니다(오픈 기간: 심층 무료).
 */
import type { DrawnCard } from './types.ts';

export const DEEP_PRODUCT_ID = 'deep_reading_1';
export const AD_FREE_ENTITLEMENT = 'ad_free';

export interface SubscriberSnapshot {
  /** 심층 상품 거래 id 목록 (구매 순) */
  deepTransactionIds: string[];
  adFree: boolean;
}

/** RevenueCat REST 로 구독자 정보를 읽습니다. 사용자가 없으면(구매 이력 없음) 빈 결과. */
export async function fetchSubscriber(secretKey: string, appUserId: string, fetchFn: typeof fetch = fetch): Promise<SubscriberSnapshot> {
  const res = await fetchFn(`https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`RevenueCat ${res.status}`);
  const body = (await res.json()) as {
    subscriber?: {
      non_subscriptions?: Record<string, { id: string; purchase_date: string }[]>;
      entitlements?: Record<string, { expires_date: string | null }>;
    };
  };
  return parseSubscriber(body);
}

export function parseSubscriber(body: { subscriber?: { non_subscriptions?: Record<string, { id: string; purchase_date: string }[]>; entitlements?: Record<string, { expires_date: string | null }> } }): SubscriberSnapshot {
  const list = body.subscriber?.non_subscriptions?.[DEEP_PRODUCT_ID] ?? [];
  const deepTransactionIds = [...list].sort((a, b) => a.purchase_date.localeCompare(b.purchase_date)).map((t) => t.id);
  const ent = body.subscriber?.entitlements?.[AD_FREE_ENTITLEMENT];
  const adFree = !!ent && (ent.expires_date === null || new Date(ent.expires_date).getTime() > Date.now());
  return { deepTransactionIds, adFree };
}

/** 아직 어떤 상담에도 쓰지 않은 거래 id (구매 순) */
export function unusedTransactions(all: string[], used: Iterable<string>): string[] {
  const usedSet = new Set(used);
  return all.filter((id) => !usedSet.has(id));
}

/** 상담당 추가 질문 횟수. 앱 src/config/products.ts 의 DEEP_FOLLOWUP_TRIAL_COUNT 와 같게 유지합니다. */
export const DEEP_FOLLOWUP_LIMIT = 1;

/**
 * 고민·카드 지문 (SHA-256 16진수 64자). 보충 내용·답변은 넣지 않습니다(보충 재분석과 답변 수정은 정식 기능).
 * 카드는 자리 순으로 정렬하고 reversed 의 없음/false 를 같게 봅니다.
 */
export async function inputFingerprint(concern: string, cards: DrawnCard[]): Promise<string> {
  const sorted = [...cards]
    .sort((a, b) => (a.positionId < b.positionId ? -1 : a.positionId > b.positionId ? 1 : 0))
    .map((c) => [c.cardId, c.positionId, !!c.reversed]);
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, concern, cards: sorted }));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export type DeepBeginOutcome = 'reserved' | 'resumed' | 'rerun' | 'need_purchase_check' | 'no_credit' | 'input_mismatch';
export type FollowUpBeginOutcome = 'ok' | 'no_credit' | 'input_mismatch' | 'deep_not_finished' | 'followup_used_up';
export type DenyReason = 'login_required' | 'no_consultation' | 'no_credit' | 'input_mismatch' | 'followup_used_up' | 'deep_not_finished';

/** tarot_deep_uses 를 다루는 DB 함수 묶음 (테스트에서는 가짜를 넣습니다) */
export interface DeepLedger {
  deepBegin(userId: string, consultationId: string, inputHash: string, requestId: string, candidates: string[] | null): Promise<{ outcome: DeepBeginOutcome; txId: string | null }>;
  deepConfirm(userId: string, consultationId: string): Promise<void>;
  deepRelease(userId: string, consultationId: string, requestId: string): Promise<boolean>;
  followUpBegin(userId: string, consultationId: string, inputHash: string, limit: number): Promise<FollowUpBeginOutcome>;
  followUpRefund(userId: string, consultationId: string): Promise<void>;
  usedTransactionIds(userId: string): Promise<string[]>;
}

/** 요청이 끝났을 때 정산할 내용 */
export type Settlement = { kind: 'none' } | { kind: 'deep'; refundable: boolean } | { kind: 'followUp' };

export type DeepAccess = { allowed: true; settle: Settlement; txId?: string } | { allowed: false; reason: DenyReason };

/** 심층·추가 질문 요청을 허용할지 정하고, 필요하면 이용권을 예약합니다. */
export async function beginDeepAccess(
  kind: 'deep' | 'followUp',
  userId: string | null,
  consultationId: string | undefined,
  inputHash: string,
  requestId: string,
  snapshot: () => Promise<SubscriberSnapshot>,
  ledger: DeepLedger,
): Promise<DeepAccess> {
  if (!userId) return { allowed: false, reason: 'login_required' };
  if (!consultationId) return { allowed: false, reason: 'no_consultation' };
  if (kind === 'followUp') {
    const outcome = await ledger.followUpBegin(userId, consultationId, inputHash, DEEP_FOLLOWUP_LIMIT);
    return outcome === 'ok' ? { allowed: true, settle: { kind: 'followUp' } } : { allowed: false, reason: outcome };
  }
  let res = await ledger.deepBegin(userId, consultationId, inputHash, requestId, null);
  if (res.outcome === 'need_purchase_check') {
    const snap = await snapshot();
    res = await ledger.deepBegin(userId, consultationId, inputHash, requestId, snap.deepTransactionIds);
  }
  switch (res.outcome) {
    case 'reserved': return { allowed: true, settle: { kind: 'deep', refundable: true }, txId: res.txId ?? undefined };
    case 'resumed':
    case 'rerun': return { allowed: true, settle: { kind: 'deep', refundable: false } };
    case 'input_mismatch': return { allowed: false, reason: 'input_mismatch' };
    default: return { allowed: false, reason: 'no_credit' };
  }
}

/** 결과를 돌려주기 전에 확정합니다. 예외는 호출 쪽이 처리합니다. */
export async function settleSuccess(settle: Settlement, ledger: DeepLedger, userId: string, consultationId: string): Promise<void> {
  if (settle.kind === 'deep') await ledger.deepConfirm(userId, consultationId);
}

/**
 * 결과를 만들지 못했을 때 정산합니다. 예약한 요청이 확실히 실패했고 넘겨받히지 않았을 때만 되돌리고(released),
 * 그 밖에는 유지합니다(kept) — 같은 상담의 재시도는 추가 결제 없이 허용됩니다. 예외는 호출 쪽으로 올립니다.
 */
export async function settleFailure(settle: Settlement, ledger: DeepLedger, userId: string, consultationId: string, requestId: string): Promise<'released' | 'kept' | 'refunded' | 'none'> {
  if (settle.kind === 'deep') {
    if (!settle.refundable) return 'kept';
    return (await ledger.deepRelease(userId, consultationId, requestId)) ? 'released' : 'kept';
  }
  if (settle.kind === 'followUp') {
    await ledger.followUpRefund(userId, consultationId);
    return 'refunded';
  }
  return 'none';
}

export const DEEP_ACCESS_MESSAGES: Record<DenyReason, string> = {
  login_required: '심층 상담은 로그인한 뒤 구매할 수 있어요.',
  no_credit: '이 상담에 쓸 심층 상담 구매가 없어요. 심층 상담 1회를 구매한 뒤 다시 시도해 주세요.',
  no_consultation: '상담 정보가 없어 심층 결과를 만들 수 없어요. 앱을 최신 버전으로 업데이트해 주세요.',
  input_mismatch: '이 심층 상담은 처음 결과를 받은 고민과 카드에만 쓸 수 있어요. 새 고민은 심층 상담을 새로 구매해 주세요.',
  followup_used_up: '이 상담의 추가 질문을 모두 사용했어요.',
  deep_not_finished: '심층 결과가 아직 확정되지 않았어요. 심층 결과를 다시 받은 뒤 물어봐 주세요.',
};
