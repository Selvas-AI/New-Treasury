-- ============================================================
-- fx_fill_krw_account.sql  (2026-11-30)
-- 외화 매각 체결의 **매각대금 입금 계좌**(보통예금/CMA · 증권예수금/MMDA)
--
-- ▶ 한 번 실행으로 끝납니다. 마지막에 결과표가 나옵니다. 여러 번 실행해도 안전합니다.
--   기존 데이터는 바꾸지 않습니다(컬럼 기본값 = 보통예금 → 지금까지의 동작과 같음).
--
-- ── 왜 필요한가 ─────────────────────────────────────────────
--   자금일보가 체결(fx_trade_fills)을 읽어 원화 입금·외화 출금을 자동 연동한다
--   (src/lib/fxSaleLink.ts). 매각대금이 어느 원화 계좌로 들어왔는지 체결에 기록이 없어
--   자금현황의 어느 행에 입금으로 붙일지 알 수 없었다.
--
-- ── 규칙 ────────────────────────────────────────────────────
--   · fx_trade_fills.krw_account  ('krw_demand' 기본 | 'krw_mmda')
--   · 체결 RPC(complete_fx_trade_fill)는 **건드리지 않는다** — 최신 판본
--     (fx_fifo_integrity_and_scope.sql)을 다시 정의하면 시점·법인 범위 검사가 덮일 위험이 있다.
--     대신 체결 직후 화면이 set_fx_fill_krw_account 로 계좌만 기록한다.
--   · 계좌 지정은 매각 결정이 아니라 사실 기록이라 편집 권한(editor 이상)으로 허용한다.
--     자금일보 작성 화면에서 담당자가 바로 고칠 수 있게.
--
-- ⚠ 미실행이어도 앱은 동작한다 — 연동은 전부 보통예금으로 붙고, MMDA 지정만 실패 안내가 뜬다.
-- ============================================================

alter table public.fx_trade_fills
  add column if not exists krw_account text not null default 'krw_demand';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'fx_trade_fills_krw_account_check') then
    alter table public.fx_trade_fills
      add constraint fx_trade_fills_krw_account_check check (krw_account in ('krw_demand','krw_mmda'));
  end if;
end $$;

create or replace function public.set_fx_fill_krw_account(p_fill_id uuid, p_account text)
returns void language plpgsql security definer set search_path = public as $$
declare v_fill fx_trade_fills%rowtype;
begin
  if auth.uid() is null then raise exception '인증된 사용자만 실행할 수 있습니다'; end if;
  if p_account not in ('krw_demand','krw_mmda') then
    raise exception '알 수 없는 입금 계좌: %', p_account;
  end if;
  select * into v_fill from fx_trade_fills where id = p_fill_id;
  if not found then raise exception '체결을 찾을 수 없습니다'; end if;
  if not exists(select 1 from treasury_users u where u.id = auth.uid() and u.is_active = true
    and (u.role in ('master','admin','editor') or u.can_approve = true)
    and (coalesce(array_length(u.companies,1),0) = 0 or v_fill.company = any(u.companies))) then
    raise exception '이 법인(%)의 입금 계좌를 지정할 권한이 없습니다', v_fill.company;
  end if;
  update fx_trade_fills set krw_account = p_account where id = p_fill_id;
end $$;

revoke all on function public.set_fx_fill_krw_account(uuid, text) from public, anon;
grant execute on function public.set_fx_fill_krw_account(uuid, text) to authenticated;

-- ── 결과표 ─────────────────────────────────────────────────
select 항목, 결과 from (
  select 1 as 순서, 'fx_trade_fills.krw_account 컬럼'::text as 항목,
    case when exists (select 1 from information_schema.columns
      where table_schema='public' and table_name='fx_trade_fills' and column_name='krw_account')
      then 'OK' else '확인필요' end as 결과
  union all
  select 2, 'set_fx_fill_krw_account 함수',
    case when exists (select 1 from pg_proc where proname='set_fx_fill_krw_account') then 'OK' else '확인필요' end
) r order by 순서;
