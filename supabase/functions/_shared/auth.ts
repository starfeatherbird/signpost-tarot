/**
 * 로그인 없이 보낸 요청(anon 키)인지 판별합니다.
 * - 서버의 SUPABASE_ANON_KEY 와 같거나, role 이 anon 인 JWT 이면 익명 요청입니다.
 *   (서명 검증은 Supabase 게이트웨이가 이미 합니다. 여기서는 익명 요청을 사용자 확인 실패와 구분하는 데만 씁니다.)
 */
export function isAnonToken(token: string, anonKey: string): boolean {
  if (!token) return true;
  if (anonKey && token === anonKey) return true;
  try {
    const payload = token.split('.')[1];
    if (!payload) return false;
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(payload.length / 4) * 4, '='));
    return (JSON.parse(json) as { role?: unknown }).role === 'anon';
  } catch {
    return false;
  }
}

/** Authorization 헤더에서 Bearer 토큰을 꺼냅니다. 헤더가 없으면 'none', 형식이 틀리면 'invalid'. */
export function readBearer(header: string | null): { kind: 'none' } | { kind: 'invalid' } | { kind: 'token'; token: string } {
  if (header === null || header.trim() === '') return { kind: 'none' };
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? { kind: 'token', token: m[1] } : { kind: 'invalid' };
}

export type AuthResult =
  | { ok: true; userId: string | null }
  | { ok: false; status: 401 | 503; message: string };

/** getUser 가 돌려준 오류를 응답 상태로 바꿉니다: 4xx(토큰이 잘못됨·만료) → 401, 그 밖(장애·네트워크) → 503 */
export function authFailure(status: number | undefined): AuthResult {
  if (status !== undefined && status >= 400 && status < 500) {
    return { ok: false, status: 401, message: '로그인 정보가 만료됐어요. 다시 로그인한 뒤 시도해 주세요.' };
  }
  return { ok: false, status: 503, message: '지금은 로그인 상태를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.' };
}
