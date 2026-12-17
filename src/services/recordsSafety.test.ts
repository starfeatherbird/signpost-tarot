import { beforeEach, describe, expect, it } from 'vitest';
import { STORAGE_KEYS } from '../config/appConfig';
import type { ConsultationRecord, ReadingResult } from '../domain/types';
import { cancelWipeOnLogout, loadDeleted, markWipeOnLogout, reconcileOwner, saveDeleted } from './ownership';
import { logoutDescription } from './logoutNotice';
import { countUnsynced, mergeRecords, mergeRemote, parseImportWithSkipped } from './records';
import { createRemoteRecordStore } from './recordsRemote';
import type { SupabaseClient } from '@supabase/supabase-js';

function installFakeStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => store.clear(),
  };
  (globalThis as unknown as { window: unknown }).window = { localStorage: storage };
  return storage;
}

const result: ReadingResult = { priority: 'p', reasons: ['r'], alternatives: [], actions: ['x'], perspectives: [], isSample: false, notes: [], generatedAt: '2026-09-10T00:00:00.000Z' };

function record(id: string, updatedAt = '2026-09-10T00:00:00.000Z'): ConsultationRecord {
  return {
    id, consultationId: `c-${id}`, createdAt: updatedAt, updatedAt, plan: 'basic', concern: `고민 ${id}`,
    answers: [], deepAnswers: [], cards: [{ cardId: 'fool', positionId: 'core' }, { cardId: 'sun', positionId: 'blindspot' }, { cardId: 'star', positionId: 'next' }],
    result, deepResult: null, followUps: [], actionChecks: [], isSample: false, followUpMemo: '',
  };
}

describe('기록 검증 (IJ-13)', () => {
  it('answers 에 null 이 섞였거나 result 가 비어 있거나 카드가 깨진 기록은 거르고 건수를 센다', () => {
    const good = record('a');
    const nullAnswer = { ...record('b'), answers: [null, { questionId: 'q', questionText: 't', value: '값' }] };
    const emptyResult = { ...record('c'), result: {} };
    const badCards = { ...record('d'), cards: [null] };
    const { records, skipped } = parseImportWithSkipped(JSON.stringify({ records: [good, nullAnswer, emptyResult, badCards] }));
    expect(records.map((r) => r.id)).toEqual(['a', 'b']);
    expect(records[1].answers).toHaveLength(1); // 잘못된 답변 항목만 버림
    expect(skipped).toBe(2);
  });

  it('서버에서 내려온 깨진 행은 무시한다', () => {
    const { records } = mergeRemote([], [{ id: 'x', updated_at: '2026-09-10T00:00:00.000Z', deleted_at: null, data: { ...record('x'), result: {} } }]);
    expect(records).toHaveLength(0);
  });
});

describe('가져오기·삭제 표식 (IJ-03, IJ-04)', () => {
  it('가져오기는 새로 들어왔거나 갱신된 기록만 changed 로 돌려준다', () => {
    const existing = [record('a', '2026-09-10T02:00:00.000Z'), record('b', '2026-09-10T00:00:00.000Z')];
    const merged = mergeRecords(existing, [record('a', '2026-09-10T01:00:00.000Z'), record('b', '2026-09-10T03:00:00.000Z'), record('c')]);
    expect(merged.changed.map((r) => r.id).sort()).toEqual(['b', 'c']);
  });

  it('삭제 표식이 있는 id 는 서버에서 내려와도 되살리지 않고 다시 올리지도 않는다', () => {
    const row = { id: 'a', updated_at: '2026-09-10T00:00:00.000Z', deleted_at: null, data: record('a') };
    const merged = mergeRemote([], [row], { a: { at: '2026-09-11T00:00:00.000Z' } });
    expect(merged.records).toHaveLength(0);
    const withLocal = mergeRemote([record('a')], [], { a: { at: '2026-09-11T00:00:00.000Z' } });
    expect(withLocal.records).toHaveLength(0);
    expect(withLocal.toUpload).toHaveLength(0);
  });

  it('삭제 표식은 계정별로 저장·해제된다', () => {
    installFakeStorage();
    saveDeleted('u1', { a: { at: 't' } });
    expect(loadDeleted('u1')).toEqual({ a: { at: 't' } });
    expect(loadDeleted('u2')).toEqual({});
    saveDeleted('u1', {});
    expect(loadDeleted('u1')).toEqual({});
  });
});

describe('계정별 저장소 분리 (IJ-01)', () => {
  let storage: ReturnType<typeof installFakeStorage>;
  beforeEach(() => { storage = installFakeStorage(); });
  const records = () => JSON.parse(storage.getItem(STORAGE_KEYS.records) ?? 'null');

  it('비회원 기록은 첫 로그인 계정이 이어받는다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('g')]));
    reconcileOwner('A');
    expect(records()).toHaveLength(1);
  });

  it('다른 계정으로 로그인하면 이전 기록·초안은 보관되고 빈 상태로 시작하며, 돌아오면 되살아난다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    storage.setItem(STORAGE_KEYS.draft, JSON.stringify({ concern: 'A 의 고민' }));
    reconcileOwner('A');
    reconcileOwner('B');
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.draft)).toBeNull();
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('b1')]));
    reconcileOwner('A');
    expect(records().map((r: ConsultationRecord) => r.id)).toEqual(['a1']);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.draft)!).concern).toBe('A 의 고민');
    reconcileOwner('B');
    expect(records().map((r: ConsultationRecord) => r.id)).toEqual(['b1']);
  });

  it('같은 계정이나 로그아웃(null)은 아무것도 옮기지 않는다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    reconcileOwner('A');
    reconcileOwner('A');
    reconcileOwner(null);
    expect(records()).toHaveLength(1);
  });
});

describe('2차 지적 회귀 (R01, R05, R07, R12, R17)', () => {
  it('stone 의 promise 가 객체인 기록은 잘못된 stone 만 제거해 읽는다 (R12)', () => {
    const bad = { ...record('s'), result: { ...result, stone: { stoneId: 'moonstone', promise: { text: 'x' } }, reflectionQuestion: 5 } };
    const { records } = parseImportWithSkipped(JSON.stringify({ records: [bad] }));
    expect(records[0].result?.stone).toBeUndefined();
    expect(records[0].result?.reflectionQuestion).toBeUndefined();
    const ok = { ...record('t'), result: { ...result, stone: { stoneId: 'moonstone', promise: '약속' } } };
    expect(parseImportWithSkipped(JSON.stringify([ok])).records[0].result?.stone?.promise).toBe('약속');
  });

  it('원격의 손상된 행은 건너뛴 개수를 돌려준다 (R17)', () => {
    const rows = [{ id: 'x', updated_at: '2026-09-10T00:00:00.000Z', deleted_at: null, data: { broken: true } }];
    expect(mergeRemote([], rows).skipped).toBe(1);
  });

  it('보관에 실패하면 false 를 돌려주고 이전 계정의 기록을 그대로 두며, 공간이 생기면 이어서 마친다 (R01)', () => {
    const storage = installFakeStorage();
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    expect(reconcileOwner('A')).toBe(true);
    const realSet = storage.setItem;
    storage.setItem = (k: string, v: string) => { if (k.includes('archive')) throw new Error('quota'); realSet(k, v); };
    expect(reconcileOwner('B')).toBe(false);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1); // 지워지지 않음
    storage.setItem = realSet;
    expect(reconcileOwner('B')).toBe(true);
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
    expect(reconcileOwner('A')).toBe(true);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1);
  });

  it('삭제 표식 저장 실패는 결과로 알린다 (R05)', () => {
    const storage = installFakeStorage();
    storage.setItem = () => { throw new Error('quota'); };
    expect(saveDeleted('u1', { a: { at: 't' } }).ok).toBe(false);
  });

  it('fetchAll 은 페이지를 끝까지 읽고, 중간에 실패하면 예외를 던진다 (R07)', async () => {
    const total = 1100;
    let failAt = -1;
    const client = {
      from: () => {
        const q = {
          select: () => q, eq: () => q, order: () => q,
          range: async (from: number, to: number) => {
            if (from === failAt) return { data: null, error: { message: 'boom' } };
            return { data: Array.from({ length: Math.max(0, Math.min(to + 1, total) - from) }, (_, i) => ({ id: String(from + i) })), error: null };
          },
        };
        return q;
      },
    } as unknown as SupabaseClient;
    const store = createRemoteRecordStore(client, 'u1');
    expect(await store.fetchAll()).toHaveLength(total);
    failAt = 500;
    await expect(store.fetchAll()).rejects.toThrow();
  });
});

describe('3차 지적 회귀 (R3-03, R3-10)', () => {
  it('삭제 표식이 있어도 표식 시각보다 나중에 다른 기기가 고친 행은 받아들인다', () => {
    const row = { id: 'a', updated_at: '2026-09-12T00:00:00.000Z', deleted_at: null, data: record('a', '2026-09-12T00:00:00.000Z') };
    expect(mergeRemote([], [row], { a: { at: '2026-09-11T00:00:00.000Z' } }).records).toHaveLength(1);
    const stale = { ...row, updated_at: '2026-09-10T00:00:00.000Z' };
    expect(mergeRemote([], [stale], { a: { at: '2026-09-11T00:00:00.000Z' } }).records).toHaveLength(0);
  });

  it('잘못된 날짜의 기록은 거르고, 같은 id 가 여러 번 들어오면 가장 새것 하나만 changed 에 남는다', () => {
    const badDate = { ...record('d'), updatedAt: 'not-a-date' };
    const { records, skipped } = parseImportWithSkipped(JSON.stringify([record('a'), badDate]));
    expect(records).toHaveLength(1);
    expect(skipped).toBe(1);
    const merged = mergeRecords([], [record('a', '2026-09-10T00:00:00.000Z'), record('a', '2026-09-12T00:00:00.000Z'), record('a', '2026-09-11T00:00:00.000Z')]);
    expect(merged.changed).toHaveLength(1);
    expect(merged.changed[0].updatedAt).toBe('2026-09-12T00:00:00.000Z');
  });

  it('원래 삭제 시각 이후 수정된 서버 행은 삭제하지 않는 조건으로 요청한다', async () => {
    const calls: { method: string; args: unknown[] }[] = [];
    const q: Record<string, unknown> = {};
    for (const m of ['update', 'in', 'eq', 'lte']) q[m] = (...args: unknown[]) => { calls.push({ method: m, args }); return q; };
    q.select = async () => ({ data: [{ id: 'a' }], error: null });
    const client = { from: () => q } as unknown as SupabaseClient;
    const affected = await createRemoteRecordStore(client, 'u1').softDeleteIfNotNewer([{ id: 'a', at: '2026-09-11T00:00:00.000Z' }]);
    expect(affected).toEqual(['a']);
    expect(calls.find((c) => c.method === 'lte')?.args).toEqual(['updated_at', '2026-09-11T00:00:00.000Z']);
  });
});

describe('로그아웃 시 기기 자료 삭제', () => {
  let storage: ReturnType<typeof installFakeStorage>;
  beforeEach(() => { storage = installFakeStorage(); });
  const logoutAs = (userId: string) => { expect(markWipeOnLogout(userId)).toBe(true); };

  it('로그아웃 뒤 비회원으로 열면 그 계정의 기록·초안·보관분·삭제 표식이 모두 사라진다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    storage.setItem(STORAGE_KEYS.draft, JSON.stringify({ concern: 'A 의 고민' }));
    reconcileOwner('A');
    saveDeleted('A', { x: { at: 't' } });
    storage.setItem('tarot-counsel.archive.A.records.v1', JSON.stringify([record('old')]));
    storage.setItem('tarot-counsel.archive.A.draft.v1', JSON.stringify({ concern: '보관' }));
    logoutAs('A');
    expect(reconcileOwner(null)).toBe(true);
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
    expect(storage.getItem(STORAGE_KEYS.draft)).toBeNull();
    expect(loadDeleted('A')).toEqual({});
    for (const k of ['tarot-counsel.archive.A.records.v1', 'tarot-counsel.archive.A.draft.v1', 'tarot-counsel.owner.v1', 'tarot-counsel.pending-wipe.v1']) expect(storage.getItem(k)).toBeNull();
    // 다시 로그인하면 빈 상태에서 시작 (기록은 서버에서 내려옴)
    expect(reconcileOwner('A')).toBe(true);
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
  });

  it('다른 계정의 보관분은 건드리지 않는다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    reconcileOwner('A');
    reconcileOwner('B'); // A 보관
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('b1')]));
    logoutAs('B');
    reconcileOwner(null);
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
    expect(storage.getItem('tarot-counsel.archive.A.records.v1')).not.toBeNull();
  });

  it('로그아웃이 실패해 표시를 거두면 아무것도 지워지지 않는다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    reconcileOwner('A');
    logoutAs('A');
    cancelWipeOnLogout();
    reconcileOwner('A');
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1);
  });

  it('표시가 남은 채 같은 계정으로 다시 열려도(로그아웃 미완료) 지우지 않고 표시만 거둔다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    reconcileOwner('A');
    logoutAs('A');
    expect(reconcileOwner('A')).toBe(true);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1);
    expect(storage.getItem('tarot-counsel.pending-wipe.v1')).toBeNull();
  });

  it('지우지 못하면 false 를 돌려주고 표시를 남겨 다시 시도하게 한다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('a1')]));
    reconcileOwner('A');
    logoutAs('A');
    const realRemove = storage.removeItem;
    storage.removeItem = () => { throw new Error('blocked'); };
    expect(reconcileOwner(null)).toBe(false);
    storage.removeItem = realRemove;
    expect(reconcileOwner(null)).toBe(true);
    expect(storage.getItem(STORAGE_KEYS.records)).toBeNull();
  });

  it('처음부터 비회원으로 쓴 기록은 로그아웃 흐름과 무관하게 그대로다', () => {
    storage.setItem(STORAGE_KEYS.records, JSON.stringify([record('g1')]));
    expect(reconcileOwner(null)).toBe(true);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1);
    // 다른 계정의 로그아웃 표시가 있어도 소유자 표시가 없는 비회원 기록은 지우지 않는다
    logoutAs('Z');
    expect(reconcileOwner(null)).toBe(true);
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.records)!)).toHaveLength(1);
  });
});

describe('올라가지 않은 기록 판정과 안내', () => {
  const row = (r: ConsultationRecord, extra: object = {}) => ({ id: r.id, updated_at: r.updatedAt, deleted_at: null, ...extra });

  it('서버에 같은 시각으로 올라간 기록은 0건, 없거나 오래됐거나 서버에서 삭제된 기록만 센다', () => {
    const a = record('a'); const b = record('b'); const c = record('c', '2026-09-12T00:00:00.000Z'); const d = record('d');
    expect(countUnsynced([a, b], [row(a), row(b)])).toBe(0);
    expect(countUnsynced([a, b, c, d], [row(a), row(c, { updated_at: '2026-09-11T00:00:00.000Z' }), row(d, { deleted_at: '2026-09-13T00:00:00.000Z' })])).toBe(3); // b 없음, c 오래됨, d 삭제됨
  });

  it('안내문: 전부 올라갔으면 돌아온다고, 안 올라갔으면 되찾을 수 없다고 알린다', () => {
    expect(logoutDescription({ status: 'safe' })).toContain('다시 로그인하면 돌아와요');
    const warn = logoutDescription({ status: 'unsynced', records: 2, deletions: 1 });
    expect(warn).toContain('아직 계정에 저장되지 않은 기록 2개가 있어요');
    expect(warn).toContain('되찾을 수 없어요');
    expect(warn).toContain('삭제 1건');
    expect(logoutDescription({ status: 'unknown', records: 4 })).toContain('확인하지 못했어요');
  });
});
