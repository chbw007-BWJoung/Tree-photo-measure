-- ════════════════════════════════════════════════════════════════
--  측정 기록 삭제 허용 — Supabase 대시보드 > SQL Editor 에서 한 번 실행
--  · 기존 데이터·권한은 그대로 두고 '삭제' 권한만 추가합니다. 여러 번 실행해도 안전합니다.
--  · 안전장치: 최근 7일 안에 만든, 보관(archived) 전 기록만 삭제할 수 있습니다.
--  · 주의: 예전 supabase_schema.sql을 다시 실행하면 삭제 권한이 빠집니다
--          → 그 뒤에 이 파일을 다시 실행하세요.
-- ════════════════════════════════════════════════════════════════
grant delete on table public.tree_measurements to anon, authenticated;

drop policy if exists "anon delete recent" on public.tree_measurements;
create policy "anon delete recent" on public.tree_measurements
  for delete to anon, authenticated
  using (archived = false and created_at > now() - interval '7 days');
