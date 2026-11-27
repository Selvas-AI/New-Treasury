-- ============================================================
-- fx_report_item_delete_sync.sql  (2026-11-27)
-- 자금일보 외화 항목 **삭제 → 외화거래명세(원장) 반영도 함께 되돌림** (서버 보장)
--
-- ▶ 한 번 실행으로 끝납니다. 마지막에 결과표가 나옵니다. 여러 번 실행해도 안전합니다.
--   기존 데이터는 바꾸지 않습니다(함수·트리거 추가만). 결과표의 "고아 내역" 수는 조회만 합니다.
--
-- ── 왜 필요한가 (실무 요청) ─────────────────────────────────
--   자금일보에서 외화 항목을 지웠는데 외화거래명세에 내역이 남는 사례가 있었다.
--   원인: 화면의 "반영됨" 상태가 늦게 갱신돼, 삭제 직전 되돌리기를 건너뛰었다(화면 쪽도 수정).
--   이 트리거로 **어떤 경로로 지우든**(화면·일보 통째 삭제·직접 API) 원장 반영이 같이 되돌려진다.
--
-- ── 규칙 ────────────────────────────────────────────────────
--   · daily_report_items 삭제 직전, 그 항목이 원장에 남긴 기록(source_type='report_item')을
--     sync_report_item_ledger(…, p_remove => true) 로 되돌린다.
--   · 유입 로트가 이미 처분(매각·지급)됐으면 되돌릴 수 없으므로 **삭제 자체가 거부**된다
--     (sync_report_item_ledger 의 기존 안내 문구가 그대로 나온다).
--   · 승인 완료 일보의 항목은 trg_guard_approved_report_items 가 먼저 막는다(이름순 실행).
--
-- 선행: fx_report_item_ledger.sql · fx_report_item_account.sql (sync_report_item_ledger)
-- ⚠ begin/commit 을 쓰지 않는다 — [0] 에서 멈추면 아무것도 바뀌지 않는다.
-- ============================================================

-- ── [0] 선행 조건 ───────────────────────────────────────────
do $$
begin
  if not exists (select 1 from pg_proc where proname = 'sync_report_item_ledger') then
    raise exception E'선행 조건이 없어 중단합니다(아무것도 바뀌지 않았습니다):\n  · sync_report_item_ledger() → docs/db/fx_report_item_ledger.sql';
  end if;
end $$;

-- ── [1] 삭제 시 원장 되돌리기 트리거 ─────────────────────────
create or replace function public.reverse_report_item_ledger_on_delete()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from fx_lots where source_type = 'report_item' and source_id = old.id)
     or exists (select 1 from fx_lot_consumptions where source_type = 'report_item' and source_id = old.id) then
    perform public.sync_report_item_ledger(old.id, null, null, true);
  end if;
  return old;
end $$;

revoke all on function public.reverse_report_item_ledger_on_delete() from public, anon;

drop trigger if exists trg_reverse_report_item_ledger on public.daily_report_items;
create trigger trg_reverse_report_item_ledger
  before delete on public.daily_report_items
  for each row execute function public.reverse_report_item_ledger_on_delete();

-- ── [2] 결과표 ─────────────────────────────────────────────
-- "고아 내역" = 자금일보 항목은 이미 지워졌는데 원장에 남은 기록(이 SQL 이전에 생긴 것).
--   정리는 외화거래명세 탭 › "자금일보에서 삭제된 항목" 패널에서 담당자가 직접 한다.
select 항목, 결과 from (
  select 1 as 순서, '삭제 시 원장 되돌리기 트리거'::text as 항목,
    case when exists (select 1 from pg_trigger where tgname = 'trg_reverse_report_item_ledger') then 'OK' else '확인필요' end as 결과
  union all
  select 2, '고아 내역 · 유입 로트',
    (select count(*)::text || '건' from fx_lots l
      where l.source_type = 'report_item'
        and not exists (select 1 from daily_report_items i where i.id = l.source_id))
  union all
  select 3, '고아 내역 · 유출(소진)',
    (select count(distinct c.source_id)::text || '건' from fx_lot_consumptions c
      where c.source_type = 'report_item'
        and not exists (select 1 from daily_report_items i where i.id = c.source_id))
) r order by 순서;
