-- deep_uses_v2.sql 의 RPC 동작 확인. 전체가 begin ... rollback 안이라 운영 DB 에 흔적이 남지 않습니다.
-- 실행: npx supabase db query --linked --project-ref fvtarvatvqcozsrfetbf -f supabase/sql/deep_uses_v2_check.sql
-- 오류 없이 끝나면 통과, assert 가 틀리면 어떤 시나리오인지 메시지와 함께 오류가 납니다.
-- tarot_deep_uses.user_id 에는 auth.users 외래키가 없으므로(deep_uses.sql) 가짜 uuid 로 넣어도 됩니다.
-- (만약 나중에 외래키가 생기면 기존 사용자 id 하나를 골라 u 에 대입하세요. rollback 이라 데이터는 그대로입니다.)

begin;

do $$
declare
  u uuid := gen_random_uuid();
  ra uuid := gen_random_uuid();
  rb uuid := gen_random_uuid();
  rc uuid := gen_random_uuid();
  o text;
  t text;
  b boolean;
  s text;
  n integer;
begin
  -- 구매 확인이 먼저 필요한 상태
  select x.outcome, x.tx_id into o, t from public.tarot_deep_begin(u, 'c1', 'h1', ra, null) x;
  assert o = 'need_purchase_check', 'need_purchase_check 기대, 실제 ' || o;

  -- (1) A 예약 → A release → 행 삭제, 같은 거래로 다른 상담 예약 가능
  select x.outcome, x.tx_id into o, t from public.tarot_deep_begin(u, 'c1', 'h1', ra, array['tx1']) x;
  assert o = 'reserved' and t = 'tx1', '(1) 예약 실패: ' || o;
  b := public.tarot_deep_release(u, 'c1', ra);
  assert b, '(1) release 는 true 여야 함';
  select count(*) into n from public.tarot_deep_uses d where d.user_id = u;
  assert n = 0, '(1) 행이 삭제돼야 함';
  select x.outcome, x.tx_id into o, t from public.tarot_deep_begin(u, 'c2', 'h2', ra, array['tx1']) x;
  assert o = 'reserved' and t = 'tx1', '(1) 같은 거래로 다른 상담 예약 가능해야 함: ' || o;
  b := public.tarot_deep_release(u, 'c2', ra);

  -- (2) A 예약 → B 넘겨받음 → A release false, 행 유지 → confirm → 추가 질문 ok
  select x.outcome into o from public.tarot_deep_begin(u, 'c1', 'h1', ra, array['tx1']) x;
  assert o = 'reserved', '(2) 예약';
  select x.outcome into o from public.tarot_deep_begin(u, 'c1', 'h1', rb, array['tx1']) x;
  assert o = 'resumed', '(2) 넘겨받기: ' || o;
  b := public.tarot_deep_release(u, 'c1', ra);
  assert not b, '(2) 넘겨받힌 A 의 release 는 false';
  select count(*) into n from public.tarot_deep_uses d where d.user_id = u and d.consultation_id = 'c1';
  assert n = 1, '(2) 행 유지';
  s := public.tarot_followup_begin(u, 'c1', 'h1', 1);
  assert s = 'deep_not_finished', '(2) 확정 전 추가 질문은 deep_not_finished: ' || s;
  perform public.tarot_deep_confirm(u, 'c1');
  s := public.tarot_followup_begin(u, 'c1', 'h1', 1);
  assert s = 'ok', '(2) 확정 뒤 추가 질문 ok: ' || s;

  -- (9) 다음은 followup_used_up → refund 후 다시 ok
  s := public.tarot_followup_begin(u, 'c1', 'h1', 1);
  assert s = 'followup_used_up', '(9) followup_used_up: ' || s;
  perform public.tarot_followup_refund(u, 'c1');
  s := public.tarot_followup_begin(u, 'c1', 'h1', 1);
  assert s = 'ok', '(9) refund 후 다시 ok: ' || s;
  perform public.tarot_followup_refund(u, 'c1');
  perform public.tarot_followup_refund(u, 'c1'); -- 0 아래로 내려가지 않음
  select d.followup_used into n from public.tarot_deep_uses d where d.user_id = u and d.consultation_id = 'c1';
  assert n = 0, '(9) followup_used 는 0 이하로 내려가지 않음';

  -- 확정된 상담의 같은 지문 재요청은 rerun (다시 차감하지 않음)
  select x.outcome, x.tx_id into o, t from public.tarot_deep_begin(u, 'c1', 'h1', rc, null) x;
  assert o = 'rerun', 'rerun 기대: ' || o;

  -- (10) 확정된 상담에 다른 지문 → deep 도 followUp 도 input_mismatch
  select x.outcome into o from public.tarot_deep_begin(u, 'c1', 'OTHER', rc, null) x;
  assert o = 'input_mismatch', '(10) deep input_mismatch: ' || o;
  s := public.tarot_followup_begin(u, 'c1', 'OTHER', 1);
  assert s = 'input_mismatch', '(10) followUp input_mismatch: ' || s;

  -- (6) 서로 다른 상담 두 개가 후보 1개로 예약 → 뒤의 것은 no_credit (c1 이 tx1 을 이미 씀)
  select x.outcome into o from public.tarot_deep_begin(u, 'c3', 'h3', rc, array['tx1']) x;
  assert o = 'no_credit', '(6) no_credit: ' || o;
  s := public.tarot_followup_begin(u, 'c3', 'h3', 1);
  assert s = 'no_credit', '(6) 행 없는 상담의 추가 질문은 no_credit: ' || s;

  -- (4) A 예약 → B 넘겨받음 → 둘 다 실패(release false / 미호출) → reserved 로 남고 세 번째는 resumed
  select x.outcome into o from public.tarot_deep_begin(u, 'c4', 'h4', ra, array['tx1', 'tx2']) x;
  assert o = 'reserved', '(4) 예약: ' || o;
  select x.outcome into o from public.tarot_deep_begin(u, 'c4', 'h4', rb, array['tx1', 'tx2']) x;
  assert o = 'resumed', '(4) B 넘겨받기: ' || o;
  b := public.tarot_deep_release(u, 'c4', ra);
  assert not b, '(4) A release false';
  -- B 는 release 를 부르지 않음(또는 false)
  select d.status into s from public.tarot_deep_uses d where d.user_id = u and d.consultation_id = 'c4';
  assert s = 'reserved', '(4) reserved 로 남음: ' || s;
  select x.outcome into o from public.tarot_deep_begin(u, 'c4', 'h4', rc, array['tx1', 'tx2']) x;
  assert o = 'resumed', '(4) 세 번째는 resumed: ' || o;
  -- DB 함수는 지금 예약을 가진 요청(C)의 release 를 받아 줍니다. 다만 서버 코드는 넘겨받은 요청에서는 release 를 부르지 않습니다(purchases.ts 의 refundable:false).
  b := public.tarot_deep_release(u, 'c4', rc);
  assert b, '(4) 마지막 소유자의 release 는 true';

  -- 기존 행(지문 null, confirmed): 첫 요청이 지문을 저장하고, 다음 다른 지문은 input_mismatch
  insert into public.tarot_deep_uses (user_id, consultation_id, transaction_id) values (u, 'old', 'txold');
  select d.status, d.input_hash into s, t from public.tarot_deep_uses d where d.user_id = u and d.consultation_id = 'old';
  assert s = 'confirmed' and t is null, '기존 행은 confirmed + 지문 null';
  select x.outcome into o from public.tarot_deep_begin(u, 'old', 'hold', ra, null) x;
  assert o = 'rerun', '기존 행 rerun: ' || o;
  select d.input_hash into t from public.tarot_deep_uses d where d.user_id = u and d.consultation_id = 'old';
  assert t = 'hold', '첫 요청이 지문을 저장';
  select x.outcome into o from public.tarot_deep_begin(u, 'old', 'other', ra, null) x;
  assert o = 'input_mismatch', '기존 행도 다음 다른 지문은 input_mismatch: ' || o;
end $$;

rollback;
