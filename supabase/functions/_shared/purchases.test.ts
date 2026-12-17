import { describe, expect, it } from 'vitest';
import {
  beginDeepAccess,
  DEEP_FOLLOWUP_LIMIT,
  inputFingerprint,
  parseSubscriber,
  settleFailure,
  settleSuccess,
  unusedTransactions,
  type DeepBeginOutcome,
  type DeepLedger,
  type FollowUpBeginOutcome,
} from './purchases.ts';
import { DEEP_FOLLOWUP_TRIAL_COUNT } from '../../../src/config/products';
import type { DrawnCard } from './types.ts';

interface Row {
  user: string;
  consultation: string;
  tx: string;
  status: 'reserved' | 'confirmed';
  requestId: string | null;
  hash: string | null;
  followUps: number;
}

/** supabase/sql/deep_uses_v2.sql 의 RPC 와 같은 규칙을 메모리에서 흉내 낸 가짜 */
function fakeLedger(initial: Partial<Row>[] = []): DeepLedger & { rows: Row[]; deepBeginCalls: number } {
  const rows: Row[] = initial.map((r) => ({ user: 'u1', consultation: 'x', tx: 'x', status: 'confirmed', requestId: null, hash: null, followUps: 0, ...r }));
  const find = (u: string, c: string) => rows.find((r) => r.user === u && r.consultation === c);
  const ledger = {
    rows,
    deepBeginCalls: 0,
    async deepBegin(u: string, c: string, hash: string, requestId: string, candidates: string[] | null): Promise<{ outcome: DeepBeginOutcome; txId: string | null }> {
      ledger.deepBeginCalls++;
      const row = find(u, c);
      if (row) {
        if (row.hash && row.hash !== hash) return { outcome: 'input_mismatch', txId: null };
        row.hash = row.hash ?? hash;
        if (row.status === 'confirmed') return { outcome: 'rerun', txId: null };
        row.requestId = requestId;
        return { outcome: 'resumed', txId: null };
      }
      if (candidates === null) return { outcome: 'need_purchase_check', txId: null };
      const used = new Set(rows.filter((r) => r.user === u).map((r) => r.tx));
      const tx = candidates.find((t) => !used.has(t));
      if (!tx) return { outcome: 'no_credit', txId: null };
      rows.push({ user: u, consultation: c, tx, status: 'reserved', requestId, hash, followUps: 0 });
      return { outcome: 'reserved', txId: tx };
    },
    async deepConfirm(u: string, c: string) {
      const row = find(u, c);
      if (row) row.status = 'confirmed';
    },
    async deepRelease(u: string, c: string, requestId: string) {
      const i = rows.findIndex((r) => r.user === u && r.consultation === c && r.status === 'reserved' && r.requestId === requestId);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    async followUpBegin(u: string, c: string, hash: string, limit: number): Promise<FollowUpBeginOutcome> {
      const row = find(u, c);
      if (!row) return 'no_credit';
      if (row.hash && row.hash !== hash) return 'input_mismatch';
      if (row.status !== 'confirmed') return 'deep_not_finished';
      if (row.followUps >= limit) return 'followup_used_up';
      row.followUps++;
      row.hash = row.hash ?? hash;
      return 'ok';
    },
    async followUpRefund(u: string, c: string) {
      const row = find(u, c);
      if (row) row.followUps = Math.max(row.followUps - 1, 0);
    },
    async usedTransactionIds(u: string) {
      return rows.filter((r) => r.user === u).map((r) => r.tx);
    },
  };
  return ledger;
}

function countedSnapshot(ids: string[]) {
  const fn = Object.assign(async () => { fn.calls++; return { deepTransactionIds: ids, adFree: false }; }, { calls: 0 });
  return fn;
}

const noSnap = async () => ({ deepTransactionIds: [] as string[], adFree: false });

describe('심층 구매 확인', () => {
  it('RevenueCat 응답에서 심층 거래를 구매 순으로, 광고 제거는 만료되지 않았을 때만 읽는다', () => {
    const snap = parseSubscriber({
      subscriber: {
        non_subscriptions: { deep_reading_1: [{ id: 'b', purchase_date: '2026-10-02T02:00:00Z' }, { id: 'a', purchase_date: '2026-10-01T02:00:00Z' }] },
        entitlements: { ad_free: { expires_date: null } },
      },
    });
    expect(snap.deepTransactionIds).toEqual(['a', 'b']);
    expect(snap.adFree).toBe(true);
    expect(parseSubscriber({ subscriber: { entitlements: { ad_free: { expires_date: '2000-01-01T00:00:00Z' } } } }).adFree).toBe(false);
    expect(parseSubscriber({}).deepTransactionIds).toEqual([]);
  });

  it('쓰지 않은 거래만 남긴다', () => {
    expect(unusedTransactions(['a', 'b', 'c'], ['b'])).toEqual(['a', 'c']);
  });

  it('추가 질문 한도는 앱의 체험 횟수와 같다', () => {
    expect(DEEP_FOLLOWUP_LIMIT).toBe(DEEP_FOLLOWUP_TRIAL_COUNT);
  });
});

describe('입력 지문', () => {
  const cards: DrawnCard[] = [
    { cardId: 'fool', positionId: 'core' },
    { cardId: 'moon', positionId: 'blindspot', reversed: true },
    { cardId: 'sun', positionId: 'next', reversed: false },
  ];

  it('64자 16진수이고 카드 순서가 달라도, reversed 가 없음/false 여도 같다', async () => {
    const a = await inputFingerprint('고민', cards);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await inputFingerprint('고민', [cards[2], cards[0], cards[1]])).toBe(a);
    expect(await inputFingerprint('고민', cards.map((c) => (c.reversed === false ? { cardId: c.cardId, positionId: c.positionId } : c)))).toBe(a);
  });

  it('고민·카드·방향 중 하나만 달라도 다르다', async () => {
    const a = await inputFingerprint('고민', cards);
    expect(await inputFingerprint('다른 고민', cards)).not.toBe(a);
    expect(await inputFingerprint('고민', [{ ...cards[0], cardId: 'magician' }, cards[1], cards[2]])).not.toBe(a);
    expect(await inputFingerprint('고민', [{ ...cards[0], reversed: true }, cards[1], cards[2]])).not.toBe(a);
  });
});

describe('심층 시작 (beginDeepAccess)', () => {
  it('로그인·상담 id 가 없으면 막는다', async () => {
    const ledger = fakeLedger();
    expect(await beginDeepAccess('deep', null, 'c1', 'h', 'r1', noSnap, ledger)).toEqual({ allowed: false, reason: 'login_required' });
    expect(await beginDeepAccess('deep', 'u1', undefined, 'h', 'r1', noSnap, ledger)).toEqual({ allowed: false, reason: 'no_consultation' });
  });

  it('새 상담은 구매 조회 1회 뒤 첫 미사용 거래를 예약하고, 같은 상담 재요청은 조회하지 않는다', async () => {
    const ledger = fakeLedger([{ user: 'u1', consultation: 'old', tx: 'a' }]);
    const snap = countedSnapshot(['a', 'b']);
    const first = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', snap, ledger);
    expect(first).toEqual({ allowed: true, settle: { kind: 'deep', refundable: true }, txId: 'b' });
    expect(snap.calls).toBe(1);
    const again = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r2', snap, ledger);
    expect(again).toEqual({ allowed: true, settle: { kind: 'deep', refundable: false } }); // 아직 예약 중 → 넘겨받기
    expect(snap.calls).toBe(1);
    await ledger.deepConfirm('u1', 'c1');
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r3', snap, ledger)).toEqual({ allowed: true, settle: { kind: 'deep', refundable: false } });
    expect(snap.calls).toBe(1);
  });

  it('남은 거래가 없으면 no_credit, 지문이 다르면 input_mismatch', async () => {
    const ledger = fakeLedger();
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', countedSnapshot(['a']), ledger)).toMatchObject({ allowed: true });
    expect(await beginDeepAccess('deep', 'u1', 'c2', 'h2', 'r2', countedSnapshot(['a']), ledger)).toEqual({ allowed: false, reason: 'no_credit' });
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'OTHER', 'r3', countedSnapshot(['a']), ledger)).toEqual({ allowed: false, reason: 'input_mismatch' });
  });
});

describe('추가 질문 (beginDeepAccess followUp)', () => {
  it('행이 없으면 no_credit, 예약 중이면 deep_not_finished', async () => {
    const ledger = fakeLedger();
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'r1', noSnap, ledger)).toEqual({ allowed: false, reason: 'no_credit' });
    await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', countedSnapshot(['a']), ledger);
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'r2', noSnap, ledger)).toEqual({ allowed: false, reason: 'deep_not_finished' });
  });

  it('확정된 뒤 한 번 ok, 다음은 followup_used_up, 반환하면 다시 ok', async () => {
    const ledger = fakeLedger();
    await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', countedSnapshot(['a']), ledger);
    await ledger.deepConfirm('u1', 'c1');
    const ok = await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'r2', noSnap, ledger);
    expect(ok).toEqual({ allowed: true, settle: { kind: 'followUp' } });
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'r3', noSnap, ledger)).toEqual({ allowed: false, reason: 'followup_used_up' });
    expect(await settleFailure({ kind: 'followUp' }, ledger, 'u1', 'c1', 'r2')).toBe('refunded');
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'r4', noSnap, ledger)).toMatchObject({ allowed: true });
  });

  it('다른 지문의 추가 질문은 input_mismatch', async () => {
    const ledger = fakeLedger();
    await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', countedSnapshot(['a']), ledger);
    await ledger.deepConfirm('u1', 'c1');
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'OTHER', 'r2', noSnap, ledger)).toEqual({ allowed: false, reason: 'input_mismatch' });
  });
});

describe('이용권 정산 (IJ-06, IJ-R3-04)', () => {
  it('A 예약 → B 넘겨받음 → A 실패는 kept 로 행 유지 → B 성공 후 확정, 이용권 그대로, 추가 질문 가능', async () => {
    const ledger = fakeLedger();
    const snap = countedSnapshot(['a', 'b']);
    const A = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rA', snap, ledger);
    const B = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rB', snap, ledger);
    if (!A.allowed || !B.allowed) throw new Error('허용돼야 함');
    expect(await settleFailure(A.settle, ledger, 'u1', 'c1', 'rA')).toBe('kept');
    expect(ledger.rows).toHaveLength(1);
    await settleSuccess(B.settle, ledger, 'u1', 'c1');
    expect(ledger.rows[0].status).toBe('confirmed');
    expect(unusedTransactions(['a', 'b'], await ledger.usedTransactionIds('u1'))).toEqual(['b']);
    expect(await beginDeepAccess('followUp', 'u1', 'c1', 'h', 'rF', noSnap, ledger)).toMatchObject({ allowed: true });
  });

  it('A 실패(released) 뒤에는 같은 거래로 다른 상담을 예약할 수 있다', async () => {
    const ledger = fakeLedger();
    const A = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rA', countedSnapshot(['a']), ledger);
    if (!A.allowed) throw new Error('허용돼야 함');
    expect(await settleFailure(A.settle, ledger, 'u1', 'c1', 'rA')).toBe('released');
    expect(ledger.rows).toHaveLength(0);
    expect(await beginDeepAccess('deep', 'u1', 'c2', 'h2', 'rC', countedSnapshot(['a']), ledger)).toMatchObject({ allowed: true, txId: 'a' });
  });

  it('둘 다 실패해도 행이 남고 세 번째 요청은 resumed 로 이어받는다', async () => {
    const ledger = fakeLedger();
    const snap = countedSnapshot(['a']);
    const A = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rA', snap, ledger);
    const B = await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rB', snap, ledger);
    if (!A.allowed || !B.allowed) throw new Error('허용돼야 함');
    expect(await settleFailure(A.settle, ledger, 'u1', 'c1', 'rA')).toBe('kept');
    expect(await settleFailure(B.settle, ledger, 'u1', 'c1', 'rB')).toBe('kept'); // 넘겨받은 쪽은 반환하지 않음
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0].status).toBe('reserved');
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'h', 'rC', snap, ledger)).toEqual({ allowed: true, settle: { kind: 'deep', refundable: false } });
  });

  it('기존 행(지문 없음, confirmed)은 첫 요청이 지문을 저장하고 다음 다른 지문은 input_mismatch', async () => {
    const ledger = fakeLedger([{ user: 'u1', consultation: 'c1', tx: 'a' }]);
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'h', 'r1', noSnap, ledger)).toEqual({ allowed: true, settle: { kind: 'deep', refundable: false } });
    expect(ledger.rows[0].hash).toBe('h');
    expect(await beginDeepAccess('deep', 'u1', 'c1', 'other', 'r2', noSnap, ledger)).toEqual({ allowed: false, reason: 'input_mismatch' });
  });

  it('release 가 예외를 던지면 settleFailure 도 예외를 올린다', async () => {
    const ledger = fakeLedger();
    ledger.deepRelease = async () => { throw new Error('permission denied'); };
    await expect(settleFailure({ kind: 'deep', refundable: true }, ledger, 'u1', 'c1', 'r1')).rejects.toThrow('permission denied');
    expect(await settleFailure({ kind: 'none' }, ledger, 'u1', 'c1', 'r1')).toBe('none');
  });
});
