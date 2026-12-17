-- 심층 이용권 반환(결과를 만들지 못한 요청의 사용 기록 삭제)에 필요한 권한입니다.
-- deep_uses.sql 은 service_role 에 select, insert 만 부여했으므로, tarot-reading 함수의 이용권 반환(DELETE)이 거부될 수 있습니다.
-- 함수(tarot-reading)를 배포하기 전에 한 번 실행하세요. (이 파일은 저장소에 두기만 하고 자동 실행되지 않습니다.)
-- 실행: npx supabase db query --linked --project-ref fvtarvatvqcozsrfetbf -f supabase/sql/deep_uses_delete_grant.sql

grant delete on table public.tarot_deep_uses to service_role;
