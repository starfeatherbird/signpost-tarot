-- 심층 이용권을 상담 한 건에 정확히 묶기 (v2): 상태·지문·추가 질문 횟수 + 원자적 RPC 5개
-- 실행 순서: deep_uses.sql → deep_uses_delete_grant.sql → 이 파일 → deep_uses_v2_check.sql → 함수 배포
-- 실행: npx supabase db query --linked --project-ref fvtarvatvqcozsrfetbf -f supabase/sql/deep_uses_v2.sql
-- 여러 번 실행해도 안전합니다. 기존 행은 옮기지 않습니다(status=confirmed, 지문 없음 → 새 함수의 첫 요청이 지문을 저장).
-- 기본값이 confirmed 인 이유: SQL 을 먼저 돌리고 함수는 옛것인 동안 옛 함수가 넣는 행도 "사용됨"으로 남게 하려는 것입니다.

alter table public.tarot_deep_uses add column if not exists status text not null default 'confirmed';
alter table public.tarot_deep_uses add column if not exists request_id uuid;
alter table public.tarot_deep_uses add column if not exists input_hash text;
alter table public.tarot_deep_uses add column if not exists followup_used integer not null default 0;
alter table public.tarot_deep_uses add column if not exists updated_at timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'tarot_deep_uses_status_check') then
    alter table public.tarot_deep_uses
      add constraint tarot_deep_uses_status_check check (status in ('reserved', 'confirmed'));
  end if;
end $$;

-- 1) 심층 시작: 같은 상담이면 이어받기/재실행, 새 상담이면 아직 쓰지 않은 첫 거래를 예약
create or replace function public.tarot_deep_begin(
  p_user uuid,
  p_consultation text,
  p_input_hash text,
  p_request_id uuid,
  p_candidates text[] default null
)
returns table (outcome text, tx_id text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.tarot_deep_uses%rowtype;
  v_tx text;
begin
  perform pg_advisory_xact_lock(hashtext('tarot_deep:' || p_user::text));

  select * into v_row from public.tarot_deep_uses d
   where d.user_id = p_user and d.consultation_id = p_consultation
   for update;

  if found then
    if v_row.input_hash is not null and v_row.input_hash <> p_input_hash then
      return query select 'input_mismatch'::text, null::text;
      return;
    end if;
    if v_row.status = 'confirmed' then
      update public.tarot_deep_uses d
         set input_hash = coalesce(d.input_hash, p_input_hash), updated_at = now()
       where d.user_id = p_user and d.consultation_id = p_consultation;
      return query select 'rerun'::text, null::text;
    else
      update public.tarot_deep_uses d
         set request_id = p_request_id, input_hash = coalesce(d.input_hash, p_input_hash), updated_at = now()
       where d.user_id = p_user and d.consultation_id = p_consultation;
      return query select 'resumed'::text, null::text;
    end if;
    return;
  end if;

  if p_candidates is null then
    return query select 'need_purchase_check'::text, null::text;
    return;
  end if;

  select c.tx into v_tx
    from unnest(p_candidates) with ordinality as c(tx, ord)
   where not exists (select 1 from public.tarot_deep_uses d where d.user_id = p_user and d.transaction_id = c.tx)
   order by c.ord
   limit 1;

  if v_tx is null then
    return query select 'no_credit'::text, null::text;
    return;
  end if;

  insert into public.tarot_deep_uses (user_id, consultation_id, transaction_id, status, request_id, input_hash)
  values (p_user, p_consultation, v_tx, 'reserved', p_request_id, p_input_hash);
  return query select 'reserved'::text, v_tx;
end;
$$;

-- 2) 결과를 돌려줬을 때 확정 (어느 요청이 불러도 확정)
create or replace function public.tarot_deep_confirm(p_user uuid, p_consultation text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('tarot_deep:' || p_user::text));
  update public.tarot_deep_uses d
     set status = 'confirmed', updated_at = now()
   where d.user_id = p_user and d.consultation_id = p_consultation;
end;
$$;

-- 3) 예약한 요청이 확실히 실패했고 넘겨받히지 않았을 때만 예약 삭제
create or replace function public.tarot_deep_release(p_user uuid, p_consultation text, p_request_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  perform pg_advisory_xact_lock(hashtext('tarot_deep:' || p_user::text));
  delete from public.tarot_deep_uses d
   where d.user_id = p_user and d.consultation_id = p_consultation
     and d.status = 'reserved' and d.request_id = p_request_id;
  get diagnostics v_count = row_count;
  return v_count > 0;
end;
$$;

-- 4) 추가 질문 시작: 확정된 상담에서만, 한도 안에서만
create or replace function public.tarot_followup_begin(p_user uuid, p_consultation text, p_input_hash text, p_limit integer)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.tarot_deep_uses%rowtype;
begin
  perform pg_advisory_xact_lock(hashtext('tarot_deep:' || p_user::text));

  select * into v_row from public.tarot_deep_uses d
   where d.user_id = p_user and d.consultation_id = p_consultation
   for update;

  if not found then return 'no_credit'; end if;
  if v_row.input_hash is not null and v_row.input_hash <> p_input_hash then return 'input_mismatch'; end if;
  if v_row.status <> 'confirmed' then return 'deep_not_finished'; end if;
  if v_row.followup_used >= p_limit then return 'followup_used_up'; end if;

  update public.tarot_deep_uses d
     set followup_used = d.followup_used + 1, input_hash = coalesce(d.input_hash, p_input_hash), updated_at = now()
   where d.user_id = p_user and d.consultation_id = p_consultation;
  return 'ok';
end;
$$;

-- 5) 추가 질문 실패 시 횟수 되돌리기
create or replace function public.tarot_followup_refund(p_user uuid, p_consultation text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(hashtext('tarot_deep:' || p_user::text));
  update public.tarot_deep_uses d
     set followup_used = greatest(d.followup_used - 1, 0), updated_at = now()
   where d.user_id = p_user and d.consultation_id = p_consultation;
end;
$$;

revoke all on function public.tarot_deep_begin(uuid, text, text, uuid, text[]) from public, anon, authenticated;
revoke all on function public.tarot_deep_confirm(uuid, text) from public, anon, authenticated;
revoke all on function public.tarot_deep_release(uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.tarot_followup_begin(uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.tarot_followup_refund(uuid, text) from public, anon, authenticated;
grant execute on function public.tarot_deep_begin(uuid, text, text, uuid, text[]) to service_role;
grant execute on function public.tarot_deep_confirm(uuid, text) to service_role;
grant execute on function public.tarot_deep_release(uuid, text, uuid) to service_role;
grant execute on function public.tarot_followup_begin(uuid, text, text, integer) to service_role;
grant execute on function public.tarot_followup_refund(uuid, text) to service_role;
