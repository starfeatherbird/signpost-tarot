import { describe, expect, it } from 'vitest';
import { authFailure, isAnonToken, readBearer } from './auth.ts';
import { parseDeepSummary } from './validate.ts';

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

describe('auth (IJ-10)', () => {
  it('토큰이 없거나 anon 키·anon 역할이면 익명으로 본다', () => {
    expect(isAnonToken('', 'k')).toBe(true);
    expect(isAnonToken('k', 'k')).toBe(true);
    expect(isAnonToken(`h.${b64({ role: 'anon' })}.s`, 'other')).toBe(true);
    expect(isAnonToken(`h.${b64({ role: 'authenticated' })}.s`, 'k')).toBe(false);
    expect(isAnonToken('garbage', 'k')).toBe(false);
  });

  it('인증 확인 실패는 4xx 면 401, 그 밖에는 503', () => {
    expect(authFailure(401)).toMatchObject({ ok: false, status: 401 });
    expect(authFailure(500)).toMatchObject({ ok: false, status: 503 });
    expect(authFailure(undefined)).toMatchObject({ ok: false, status: 503 });
  });
});

describe('parseDeepSummary (IJ-11)', () => {
  const ok = { priority: 'p', criteriaSummary: 'c', executionSteps: ['a', 'b'], obstacles: [{ obstacle: 'o', response: 'r' }] };
  it('올바른 요약은 통과한다', () => {
    expect(parseDeepSummary(ok).executionSteps).toEqual(['a', 'b']);
  });
  it('빈 객체·타입 오류·너무 긴 문자열·너무 많은 항목은 400', () => {
    for (const bad of [{}, null, [], { ...ok, executionSteps: 'x' }, { ...ok, obstacles: [null] }, { ...ok, priority: 'x'.repeat(2001) }, { ...ok, executionSteps: Array(9).fill('a') }]) {
      expect(() => parseDeepSummary(bad)).toThrowError();
      try { parseDeepSummary(bad); } catch (e) { expect((e as { status?: number }).status).toBe(400); }
    }
  });
});

describe('readBearer (R16)', () => {
  it('헤더 없음·형식 오류·정상 토큰을 구분한다', () => {
    expect(readBearer(null)).toEqual({ kind: 'none' });
    expect(readBearer('')).toEqual({ kind: 'none' });
    expect(readBearer('Basic abc')).toEqual({ kind: 'invalid' });
    expect(readBearer('Bearer')).toEqual({ kind: 'invalid' });
    expect(readBearer('Bearer abc.def')).toEqual({ kind: 'token', token: 'abc.def' });
  });
});
