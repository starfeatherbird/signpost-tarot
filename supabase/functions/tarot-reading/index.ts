// 타로 상담 결과 생성 Edge Function (Deno)
// 배포: npm run server:deploy  (= npx supabase functions deploy tarot-reading, 프로젝트는 supabase link 로 지정)
// 시크릿: ANTHROPIC_API_KEY, GEMINI_API_KEY, (선택) TAROT_MODELS
//
// 흐름: 앱 → 이 함수(입력 검증 + 프롬프트 구성) → 후보 모델 순서대로 시도(자동 후계 전환) → JSON 검증 → 앱
// API 키는 Supabase 시크릿에만 존재하고 앱 번들에는 들어가지 않습니다.

import { buildUserMessage, PROMPT_VERSION, SYSTEM_PROMPT } from '../_shared/prompt.ts';
import { callAnthropic, type ProviderCall } from '../_shared/providers/anthropic.ts';
import { callGemini } from '../_shared/providers/gemini.ts';
import { candidateLabel, parseCandidates, ProviderError, runWithFallback, type Candidate } from '../_shared/registry.ts';
import { BASIC_SCHEMA, DEEP_SCHEMA, FOLLOWUP_SCHEMA, type JsonSchema } from '../_shared/schema.ts';
import type { Provenance, ReadingRequest } from '../_shared/types.ts';
import { assertCards, normalizeBasic, normalizeDeep, normalizeFollowUp, parseDeepSummary } from '../_shared/validate.ts';
import { authFailure, isAnonToken, readBearer, type AuthResult } from '../_shared/auth.ts';
import { checkRateLimit, clientIp, hashIp, parseLimits, retryAfterSeconds, type HitResult } from '../_shared/rateLimit.ts';
import { buildUsageRow, type UsageRow } from '../_shared/usage.ts';
import { beginDeepAccess, DEEP_ACCESS_MESSAGES, fetchSubscriber, inputFingerprint, settleFailure, settleSuccess, unusedTransactions, type DeepBeginOutcome, type DeepLedger, type FollowUpBeginOutcome, type Settlement } from '../_shared/purchases.ts';
import { createClient } from 'npm:@supabase/supabase-js@2';

/** tarot_deep_uses 표와 DB 함수 (supabase/sql/deep_uses.sql, deep_uses_v2.sql) */
function createDeepLedger(admin: ReturnType<typeof createClient>): DeepLedger {
  const one = <T>(data: unknown): T => (Array.isArray(data) ? data[0] : data) as T;
  return {
    async deepBegin(userId, consultationId, inputHash, requestId, candidates) {
      const { data, error } = await admin.rpc('tarot_deep_begin', { p_user: userId, p_consultation: consultationId, p_input_hash: inputHash, p_request_id: requestId, p_candidates: candidates });
      if (error) throw new Error(error.message);
      const row = one<{ outcome: DeepBeginOutcome; tx_id: string | null } | undefined>(data);
      if (!row) throw new Error('tarot_deep_begin returned no row');
      return { outcome: row.outcome, txId: row.tx_id ?? null };
    },
    async deepConfirm(userId, consultationId) {
      const { error } = await admin.rpc('tarot_deep_confirm', { p_user: userId, p_consultation: consultationId });
      if (error) throw new Error(error.message);
    },
    async deepRelease(userId, consultationId, requestId) {
      const { data, error } = await admin.rpc('tarot_deep_release', { p_user: userId, p_consultation: consultationId, p_request_id: requestId });
      if (error) throw new Error(error.message);
      return data === true;
    },
    async followUpBegin(userId, consultationId, inputHash, limit) {
      const { data, error } = await admin.rpc('tarot_followup_begin', { p_user: userId, p_consultation: consultationId, p_input_hash: inputHash, p_limit: limit });
      if (error) throw new Error(error.message);
      return one<FollowUpBeginOutcome>(data);
    },
    async followUpRefund(userId, consultationId) {
      const { error } = await admin.rpc('tarot_followup_refund', { p_user: userId, p_consultation: consultationId });
      if (error) throw new Error(error.message);
    },
    async usedTransactionIds(userId) {
      const { data, error } = await admin.from('tarot_deep_uses').select('transaction_id').eq('user_id', userId);
      if (error) throw new Error(error.message);
      return ((data ?? []) as { transaction_id: string }[]).map((r) => r.transaction_id);
    },
  };
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const MAX_CONCERN = 1000;
const MAX_FIELD = 600;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function cleanAnswers(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((a) => a && typeof a === 'object' && typeof a.questionId === 'string')
    .slice(0, 10)
    .map((a) => ({
      questionId: clip(a.questionId, 60),
      questionText: clip(a.questionText, 200),
      value: typeof a.value === 'string' ? clip(a.value, MAX_FIELD) : null,
      values: Array.isArray(a.values) ? a.values.filter((v: unknown) => typeof v === 'string').slice(0, 5).map((v: string) => clip(v, MAX_FIELD)) : undefined,
    }));
}

/** 요청 본문을 신뢰하지 않고 필요한 필드만 길이 제한을 두고 추립니다. */
function parseRequest(body: Record<string, unknown>): ReadingRequest {
  const kind = body.kind;
  const raw = (body.input ?? {}) as Record<string, unknown>;
  const concern = clip(raw.concern, MAX_CONCERN).trim();
  if (!concern) throw new ProviderError('고민 내용이 비어 있어요.', 'bad_request', 400);
  const base = {
    consultationId: clip(raw.consultationId, 80).trim() || undefined,
    concern,
    answers: cleanAnswers(raw.answers),
    cards: assertCards(raw.cards),
    supplement: clip(raw.supplement, MAX_FIELD).trim() || undefined,
  };
  if (kind === 'basic') return { kind, input: base };
  if (kind === 'deep') return { kind, input: { ...base, deepAnswers: cleanAnswers(raw.deepAnswers) } };
  if (kind === 'followUp') {
    const question = clip(raw.question, MAX_FIELD).trim();
    if (!question) throw new ProviderError('질문이 비어 있어요.', 'bad_request', 400);
    const deepResult = parseDeepSummary(raw.deepResult); // 형식·길이가 틀리면 400
    return {
      kind,
      input: {
        ...base,
        deepAnswers: cleanAnswers(raw.deepAnswers),
        deepResult,
        question,
      },
    };
  }
  throw new ProviderError('알 수 없는 요청 종류예요.', 'bad_request', 400);
}

/**
 * Authorization 헤더의 토큰이 로그인한 사용자의 것이면 그 id 를 돌려줍니다.
 * - 헤더가 없거나 anon 키(로그인 안 함)면 userId=null → IP 기준으로 처리합니다.
 * - 사용자 토큰으로 보이는데 확인에 실패하면 익명으로 넘기지 않고 401(토큰 문제) / 503(인증 서비스 장애)로 돌려보냅니다.
 */
async function resolveUser(admin: ReturnType<typeof createClient>, headers: Headers): Promise<AuthResult> {
  const bearer = readBearer(headers.get('authorization'));
  if (bearer.kind === 'invalid') return authFailure(401); // 헤더는 있는데 Bearer 형식이 아니면 익명으로 넘기지 않습니다.
  const token = bearer.kind === 'token' ? bearer.token : '';
  if (isAnonToken(token, Deno.env.get('SUPABASE_ANON_KEY') ?? '')) return { ok: true, userId: null };
  try {
    const { data, error } = await admin.auth.getUser(token);
    if (error) return authFailure(error.status);
    if (!data.user) return authFailure(401);
    return { ok: true, userId: data.user.id };
  } catch (err) {
    console.error('[tarot-reading] auth lookup failed', err);
    return authFailure(undefined);
  }
}

function schemaFor(kind: ReadingRequest['kind']): JsonSchema {
  return kind === 'basic' ? BASIC_SCHEMA : kind === 'deep' ? DEEP_SCHEMA : FOLLOWUP_SCHEMA;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'POST 만 지원해요.' }, 405);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: '요청 형식이 올바르지 않아요.' }, 400);
  }

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const ipHash = await hashIp(clientIp(req.headers));
  const user = await resolveUser(admin, req.headers);
  if (!user.ok) return json({ error: user.message }, user.status);
  const userId = user.userId;
  const revenueCatKey = Deno.env.get('REVENUECAT_SECRET_KEY') ?? '';
  const ledger = createDeepLedger(admin);

  // 구매 상태 조회: 아직 상담에 쓰지 않은 심층 횟수 (앱의 심층 안내 화면이 묻습니다)
  if (body.kind === 'credits') {
    if (!revenueCatKey) return json({ deepCredits: 0, enforced: false });
    if (!userId) return json({ deepCredits: 0, enforced: true });
    try {
      const [snap, used] = await Promise.all([fetchSubscriber(revenueCatKey, userId), ledger.usedTransactionIds(userId)]);
      return json({ deepCredits: unusedTransactions(snap.deepTransactionIds, used).length, enforced: true, adFree: snap.adFree });
    } catch (err) {
      console.error('[tarot-reading] credits lookup failed', err);
      return json({ error: '구매 상태를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.' }, 502);
    }
  }

  let request: ReadingRequest;
  try {
    request = parseRequest(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : '요청 형식이 올바르지 않아요.';
    return json({ error: message }, 400);
  }

  const startedAt = Date.now();

  /** 사용 기록(고민 내용은 저장하지 않음). 실패해도 응답에는 영향 없음. */
  const logUsage = async (row: UsageRow) => {
    try {
      const { error } = await admin.from('tarot_usage_log').insert(row);
      if (error) console.warn('[tarot-reading] usage log failed', error.message);
      // 보관 기간 90일 (개인정보처리방침 2항). 요청마다 오래된 행을 정리합니다(created_at 인덱스).
      await admin.from('tarot_usage_log').delete().lt('created_at', new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString());
    } catch (err) {
      console.warn('[tarot-reading] usage log failed', err);
    }
  };

  // ── 호출 횟수 제한 ──────────────────────────────
  // IP 별 시간당/하루 + 전체 하루 한도. 횟수 기록은 service role 로만 접근하는 테이블에 둡니다.
  // 한도를 확인하지 못하면(DB 장애 등) 비용이 드는 AI 호출을 하지 않고 503 으로 돌려보냅니다.
  try {
    const hit = async (key: string, windowSeconds: number, limit: number): Promise<HitResult> => {
      const { data, error } = await admin.rpc('tarot_rate_limit_hit', { p_key: key, p_window_seconds: windowSeconds, p_limit: limit });
      if (error) throw new Error(error.message);
      const row = (Array.isArray(data) ? data[0] : data) as HitResult | undefined;
      if (!row) throw new Error('rate limit rpc returned no row');
      return row;
    };
    const limits = parseLimits({
      ipHour: Deno.env.get('TAROT_LIMIT_IP_HOUR'),
      ipDay: Deno.env.get('TAROT_LIMIT_IP_DAY'),
      userHour: Deno.env.get('TAROT_LIMIT_USER_HOUR'),
      userDay: Deno.env.get('TAROT_LIMIT_USER_DAY'),
      globalDay: Deno.env.get('TAROT_LIMIT_GLOBAL_DAY'),
    });
    const decision = await checkRateLimit(hit, { ipHash, userId }, limits);
    if (!decision.allowed) {
      const retryAfter = retryAfterSeconds(decision.resetAt);
      console.log(`[tarot-reading] rate limited scope=${decision.scope} retryAfter=${retryAfter}s`);
      await logUsage(buildUsageRow({ kind: request.kind, ok: false, errorKind: `rate_limited:${decision.scope}`, durationMs: Date.now() - startedAt, ipHash, userId }));
      return new Response(JSON.stringify({ error: decision.message, scope: decision.scope, retryAfterSeconds: retryAfter }), {
        status: 429,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': String(retryAfter) },
      });
    }
  } catch (err) {
    console.error('[tarot-reading] rate limit check failed (rejecting request)', err);
    return new Response(JSON.stringify({ error: '지금은 요청을 확인하지 못했어요. 잠시 후 다시 시도해 주세요.' }), {
      status: 503,
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': '30' },
    });
  }

  // ── 심층 구매 확인 ──────────────────────────────
  // REVENUECAT_SECRET_KEY 가 설정된 뒤부터만 확인합니다(오픈 기간에는 무료). 기본 상담은 항상 무료.
  // 상담 한 건에 이용권을 묶고(예약), 결과를 돌려주면 확정, 확실히 실패하면 반환합니다 (규칙: supabase/README.md).
  const requestId = crypto.randomUUID();
  let settle: Settlement = { kind: 'none' };
  if (revenueCatKey && (request.kind === 'deep' || request.kind === 'followUp')) {
    try {
      const inputHash = await inputFingerprint(request.input.concern, request.input.cards);
      const access = await beginDeepAccess(request.kind, userId, request.input.consultationId, inputHash, requestId, () => fetchSubscriber(revenueCatKey, userId!), ledger);
      if (!access.allowed) {
        await logUsage(buildUsageRow({ kind: request.kind, ok: false, errorKind: `payment:${access.reason}`, durationMs: Date.now() - startedAt, ipHash, userId }));
        return json({ error: DEEP_ACCESS_MESSAGES[access.reason], code: 'payment_required', reason: access.reason }, 402);
      }
      settle = access.settle;
      if (access.txId) console.log(`[tarot-reading] deep credit reserved tx=${access.txId}`);
    } catch (err) {
      console.error('[tarot-reading] purchase check failed', err);
      return json({ error: '구매 상태를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.' }, 502);
    }
  }

  /** 결과를 못 만들었을 때 정산합니다 (예약한 요청이 넘겨받히지 않았을 때만 되돌림). */
  const releaseCredit = async () => {
    if (settle.kind === 'none' || !userId || !request.input.consultationId) return;
    const consultationId = request.input.consultationId;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const outcome = await settleFailure(settle, ledger, userId, consultationId, requestId);
        console.log(`[tarot-reading] deep credit ${outcome}`);
        return;
      } catch (err) {
        // 권한 오류나 DB 장애. 이용권이 소진된 채 남을 수 있어 로그로 추적합니다.
        console.error(`[tarot-reading] credit settle FAILED (attempt ${attempt}) user=${userId}`, err instanceof Error ? err.message : 'unknown');
      }
    }
  };

  /** 결과를 돌려주기 전에 확정합니다. 실패해도 돈 낸 사용자의 결과는 막지 않습니다. */
  const confirmCredit = async () => {
    if (settle.kind === 'none' || !userId || !request.input.consultationId) return;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await settleSuccess(settle, ledger, userId, request.input.consultationId);
        return;
      } catch (err) {
        console.error(`[tarot-reading] credit confirm FAILED (attempt ${attempt}) user=${userId}`, err instanceof Error ? err.message : 'unknown');
      }
    }
  };

  const keys = {
    anthropic: Deno.env.get('ANTHROPIC_API_KEY') ?? '',
    gemini: Deno.env.get('GEMINI_API_KEY') ?? '',
  };
  const candidates = parseCandidates(Deno.env.get('TAROT_MODELS'));
  const attempts: string[] = [];
  try {
    const call: Omit<ProviderCall, 'model'> = {
      system: SYSTEM_PROMPT,
      user: buildUserMessage(request), // 프롬프트 생성 오류도 아래에서 정상 오류 응답으로 처리합니다.
      schema: schemaFor(request.kind),
      maxTokens: request.kind === 'followUp' ? 2000 : 8000,
      effort: 'low',
    };
    const outcome = await runWithFallback(
      candidates,
      async (candidate: Candidate) => {
        const apiKey = keys[candidate.provider];
        if (!apiKey) throw new ProviderError(`${candidate.provider} 키가 설정되지 않았어요.`, 'config');
        let rawText: string;
        let usedModel = candidate.model;
        if (candidate.provider === 'anthropic') {
          rawText = await callAnthropic(apiKey, { ...call, model: candidate.model });
        } else {
          const gemini = await callGemini(apiKey, { ...call, model: candidate.model });
          rawText = gemini.text;
          usedModel = gemini.model; // 'auto' 면 실제로 성공한 모델 이름
        }
        const source: Provenance = { provider: candidate.provider, model: usedModel, promptVersion: PROMPT_VERSION };
        // 형식이 어긋나면 ProviderError('output') → 다음 후보로
        if (request.kind === 'basic') return normalizeBasic(rawText, request.input.cards, source);
        if (request.kind === 'deep') return normalizeDeep(rawText, request.input.cards, source);
        return normalizeFollowUp(rawText, source);
      },
      (message) => { attempts.push(message); console.log(`[tarot-reading] ${message}`); },
    );

    const result = outcome.value;
    if (result.source && outcome.fallbackFrom.length > 0) result.source.fallbackFrom = outcome.fallbackFrom;
    console.log(`[tarot-reading] ok kind=${request.kind} via ${candidateLabel(outcome.candidate)}`);
    await confirmCredit();
    await logUsage(buildUsageRow({ kind: request.kind, ok: true, provider: result.source?.provider, model: result.source?.model, promptVersion: result.source?.promptVersion, durationMs: Date.now() - startedAt, fallbackCount: outcome.fallbackFrom.length, ipHash, userId }));
    return json({ kind: request.kind, result });
  } catch (err) {
    // 공급자 원문 예외는 남기지 않고 분류와 상태 코드만 기록합니다.
    console.error('[tarot-reading] all candidates failed', err instanceof ProviderError ? `${err.kind} ${err.status ?? ''}` : 'unexpected error');
    await releaseCredit();
    const message = err instanceof ProviderError && err.kind === 'config'
      ? '분석 서비스가 아직 준비되지 않았어요. (서버 키 설정 필요)'
      : '지금은 결과를 정리하지 못했어요. 잠시 후 다시 시도해 주세요.';
    await logUsage(buildUsageRow({ kind: request.kind, ok: false, errorKind: err instanceof ProviderError ? err.kind : 'unknown', durationMs: Date.now() - startedAt, fallbackCount: attempts.length, ipHash, userId }));
    // detail: 어떤 후보가 왜 실패했는지 (대시보드 로그와 같은 내용). 키 값은 포함되지 않습니다.
    return json({ error: message, detail: attempts }, 502);
  }
});
