-- ════════════════════════════════════════════════════════════════════════════
-- 외화 원장 연말 결산 재평가 (2026-12-17)
-- ════════════════════════════════════════════════════════════════════════════
-- 회사 기준(2026-12-17 회계 확인):
--   · 적용 환율 = 결산월(3·6·9·12월) 마지막 영업일에 고시된 서울외국환중개 매매기준율
--   · 분기말(3·6·9월) 환산손익은 다음 분기 초 환입 → 장부환율은 최초 인식 환율 그대로
--     ⇒ 원장은 바꾸지 않는다. 화면의 '외화환산 명세'(조회 전용)로만 계산한다.
--   · 연말(12월) 환산액은 다음 연도 장부금액으로 확정(환입 없음)
--     ⇒ 이 스크립트의 RPC 로 원장 장부환율을 확정 갱신한다.
--
-- 구조 — "같은 계좌로의 결산 재평가"
--   결산일에 잔존 로트마다 [잔액 소진(txn_type='revaluation', 손익=외화환산손익)
--   + 같은 계좌·같은 취득일·같은 만기·금리로 결산 환율 신규 로트] 를 한 트랜잭션으로 만든다.
--   · 기존 체결·출금·대체 RPC 는 **고치지 않는다** — 새 로트의 acq_rate 가 곧 기초 장부환율이다.
--   · 계좌별 FIFO 순서는 취득일 승계로 유지된다.
--   · 신규 로트의 available_from = 결산일 + 1일 — 결산일 이전 날짜의 처분이 새 로트를 소진하지 않게.
--   · 정기예금 이자 기산일은 interest_start_date 로 넘긴다(취득일을 쓰면 이자가 과대 계산된다).
--   · 원복: 새 로트가 하나도 소진되지 않았을 때만.
--
-- ⚠ 실행 조건: 결산일 **이후 날짜의 처분이 없어야** 한다(있으면 결산일 잔액을 알 수 없다).
--   결산일 거래를 모두 기록한 뒤, 새해 첫 처분 전에 실행할 것.
-- ⚠ 멱등: 같은 법인·통화·결산일에 활성 재평가가 있으면 거부한다.
-- 선행: fx_fifo_integrity_and_scope.sql (available_from), fx_txn_type.sql (txn_type)
-- ════════════════════════════════════════════════════════════════════════════

-- ── [0] 선행 조건 ───────────────────────────────────────────────────────────
do $$
declare v_missing text := '';
begin
  if not exists(select 1 from information_schema.columns
     where table_schema='public' and table_name='fx_lots' and column_name='available_from') then
    v_missing := v_missing || E'\n - fx_lots.available_from (fx_fifo_integrity_and_scope.sql)';
  end if;
  if not exists(select 1 from information_schema.columns
     where table_schema='public' and table_name='fx_lot_consumptions' and column_name='txn_type') then
    v_missing := v_missing || E'\n - fx_lot_consumptions.txn_type (fx_txn_type.sql)';
  end if;
  if v_missing <> '' then
    raise exception E'선행 마이그레이션이 적용되지 않아 중단합니다(아무것도 바뀌지 않았습니다):%', v_missing;
  end if;
end $$;

-- ── [1] 결산 재평가 이벤트 ──────────────────────────────────────────────────
create table if not exists public.fx_lot_revaluations (
  id           uuid primary key default gen_random_uuid(),
  company      text not null,
  currency     text not null,
  eval_date    date not null,
  rate         numeric not null check (rate > 0),
  rate_source  text,                       -- 예: 'smbs.biz 2026-12-31 매매기준율'
  lot_count    int not null default 0,
  amount       numeric not null default 0,  -- 재평가한 외화 잔액 합계
  revalue_pnl  numeric not null default 0,  -- 외화환산손익(원)
  memo         text,
  created_by   text,
  created_at   timestamptz not null default now(),
  reversed_at  timestamptz,
  reversed_by  text
);
create unique index if not exists fx_lot_revaluations_active_uniq
  on public.fx_lot_revaluations(company, currency, eval_date) where reversed_at is null;

alter table public.fx_lot_revaluations enable row level security;
drop policy if exists fx_lot_revaluations_select on public.fx_lot_revaluations;
create policy fx_lot_revaluations_select on public.fx_lot_revaluations for select
  to authenticated using (true);
-- 쓰기는 RPC(security definer)만.

-- ── [2] 원장 컬럼 ───────────────────────────────────────────────────────────
alter table public.fx_lots add column if not exists revaluation_id uuid;
alter table public.fx_lots add column if not exists interest_start_date date;
comment on column public.fx_lots.revaluation_id is '연말 결산 재평가로 생긴 로트의 재평가 이벤트';
comment on column public.fx_lots.interest_start_date is
  '정기예금 이자 기산일. null 이면 대체일(transfer) 또는 취득일. 결산 재평가 로트는 원 로트의 기산일을 승계';

-- ── [3] 유형 제약 확장 ──────────────────────────────────────────────────────
alter table public.fx_lots drop constraint if exists fx_lots_source_type_check;
alter table public.fx_lots add constraint fx_lots_source_type_check
  check (source_type in ('opening','daily_report_item','manual','adjustment',
                         'transfer','interest','investment','report_item','revaluation'));

alter table public.fx_lots drop constraint if exists fx_lots_txn_type_check;
alter table public.fx_lots add constraint fx_lots_txn_type_check
  check (txn_type is null or txn_type in ('opening','acquisition','interest','transfer','adjustment','revaluation'));

alter table public.fx_lot_consumptions drop constraint if exists fx_lot_consumptions_txn_type_check;
alter table public.fx_lot_consumptions add constraint fx_lot_consumptions_txn_type_check
  check (txn_type is null or txn_type in ('sale','payment','transfer','adjustment','revaluation'));

-- ── [4] 연말 결산 재평가 실행 ───────────────────────────────────────────────
create or replace function public.revalue_fx_lots_year_end(
  p_company text, p_currency text, p_eval_date date, p_rate numeric,
  p_rate_source text default null, p_by text default null
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id uuid; v_lot fx_lots%rowtype; v_start date;
  v_count int := 0; v_amount numeric := 0; v_pnl numeric := 0; v_after int;
begin
  if auth.uid() is null then raise exception '인증된 사용자만 실행할 수 있습니다'; end if;
  if not exists(select 1 from treasury_users u where u.id=auth.uid() and u.is_active=true
    and (u.role in ('master','admin') or u.can_approve=true)
    and (coalesce(array_length(u.companies,1),0)=0 or p_company=any(u.companies))) then
    raise exception '이 법인(%)의 결산 재평가 권한이 없습니다', p_company;
  end if;
  if coalesce(p_rate,0) <= 0 then raise exception '결산 환율은 0보다 커야 합니다'; end if;
  if extract(month from p_eval_date) <> 12 then
    raise exception '원장 확정은 연말(12월) 결산에만 합니다 — 분기말(3·6·9월)은 다음 분기 초 환입되므로 조회만 합니다';
  end if;
  if exists(select 1 from fx_lot_revaluations where company=p_company and currency=p_currency
            and reversed_at is null and eval_date >= p_eval_date) then
    raise exception '이미 % 이후 결산 재평가가 있습니다 — 먼저 원복하세요', p_eval_date;
  end if;
  select count(*) into v_after from fx_lot_consumptions
   where company=p_company and currency=p_currency and disposed_date > p_eval_date;
  if v_after > 0 then
    raise exception '결산일(%) 이후 날짜의 처분이 %건 있어 결산일 잔액을 확정할 수 없습니다 — 그 처분을 취소한 뒤 실행하세요',
      p_eval_date, v_after;
  end if;

  v_id := gen_random_uuid();
  insert into fx_lot_revaluations(id,company,currency,eval_date,rate,rate_source,created_by)
  values(v_id,p_company,p_currency,p_eval_date,p_rate,p_rate_source,p_by);

  for v_lot in select * from fx_lots
    where company=p_company and currency=p_currency and remaining_amount > 0
      and available_from <= p_eval_date
    order by account_type, acquired_date, created_at, id
    for update
  loop
    v_start := coalesce(v_lot.interest_start_date,
                        (select t.transfer_date from fx_lot_transfers t where t.id = v_lot.transfer_id),
                        v_lot.acquired_date);

    insert into fx_lot_consumptions(id,company,currency,lot_id,disposed_date,amount,acq_rate,
      disposal_rate,realized_pnl,method,source_type,source_id,txn_type,memo,created_by)
    values(gen_random_uuid(),p_company,p_currency,v_lot.id,p_eval_date,v_lot.remaining_amount,
      v_lot.acq_rate,p_rate,(p_rate - v_lot.acq_rate) * v_lot.remaining_amount,'FIFO',
      'revaluation',v_id,'revaluation',format('연말 결산 재평가 @%s',p_rate),p_by);

    insert into fx_lots(id,company,currency,acquired_date,available_from,original_amount,remaining_amount,
      acq_rate,source_type,source_id,transfer_id,revaluation_id,investment_id,account_type,txn_type,
      annual_interest_rate,maturity_date,interest_start_date,memo,created_by)
    values(gen_random_uuid(),p_company,p_currency,v_lot.acquired_date,
      p_eval_date + 1,
      v_lot.remaining_amount,v_lot.remaining_amount,
      p_rate,'revaluation',null,null,v_id,v_lot.investment_id,v_lot.account_type,'revaluation',
      v_lot.annual_interest_rate,v_lot.maturity_date,v_start,
      format('%s 결산 재평가(원 장부환율 %s · 원 로트 %s)',p_eval_date,v_lot.acq_rate,v_lot.acquired_date),p_by);

    v_pnl    := v_pnl + (p_rate - v_lot.acq_rate) * v_lot.remaining_amount;
    v_amount := v_amount + v_lot.remaining_amount;
    v_count  := v_count + 1;
    update fx_lots set remaining_amount = 0 where id = v_lot.id;
  end loop;

  update fx_lot_revaluations set lot_count=v_count, amount=v_amount, revalue_pnl=round(v_pnl)
   where id = v_id;

  return jsonb_build_object('revaluation_id',v_id,'lots',v_count,'amount',v_amount,'revalue_pnl',round(v_pnl));
end $$;

revoke all on function public.revalue_fx_lots_year_end(text,text,date,numeric,text,text) from public, anon;
grant execute on function public.revalue_fx_lots_year_end(text,text,date,numeric,text,text) to authenticated;

-- ── [5] 결산 재평가 원복 ────────────────────────────────────────────────────
-- 재평가로 생긴 로트가 일부라도 소진됐으면 거부한다(그 소진이 가리키는 로트가 사라진다).
create or replace function public.reverse_fx_revaluation(p_revaluation_id uuid, p_reversed_by text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_r fx_lot_revaluations%rowtype; v_row fx_lot_consumptions%rowtype; v_used numeric;
begin
  if auth.uid() is null then raise exception '인증된 사용자만 실행할 수 있습니다'; end if;
  select * into v_r from fx_lot_revaluations where id=p_revaluation_id for update;
  if not found then raise exception '결산 재평가 이력을 찾을 수 없습니다'; end if;
  if v_r.reversed_at is not null then raise exception '이미 원복된 재평가입니다'; end if;
  if not exists(select 1 from treasury_users u where u.id=auth.uid() and u.is_active=true
    and (u.role in ('master','admin') or u.can_approve=true)
    and (coalesce(array_length(u.companies,1),0)=0 or v_r.company=any(u.companies))) then
    raise exception '이 법인(%)의 결산 재평가 원복 권한이 없습니다', v_r.company;
  end if;

  select coalesce(sum(original_amount - remaining_amount),0) into v_used
    from fx_lots where revaluation_id = p_revaluation_id;
  if v_used > 0.000001 then
    raise exception '재평가로 생긴 로트가 이미 % 소진됐습니다 — 해당 처분을 먼저 취소하세요', v_used;
  end if;

  delete from fx_lots where revaluation_id = p_revaluation_id;
  for v_row in select * from fx_lot_consumptions
    where source_type='revaluation' and source_id=p_revaluation_id for update
  loop
    update fx_lots set remaining_amount = remaining_amount + v_row.amount where id = v_row.lot_id;
  end loop;
  delete from fx_lot_consumptions where source_type='revaluation' and source_id=p_revaluation_id;
  update fx_lot_revaluations set reversed_at=now(), reversed_by=p_reversed_by where id=p_revaluation_id;

  return jsonb_build_object('revaluation_id',p_revaluation_id,'reversed',true);
end $$;

revoke all on function public.reverse_fx_revaluation(uuid,text) from public, anon;
grant execute on function public.reverse_fx_revaluation(uuid,text) to authenticated;

-- ── [6] 결과 확인 (읽기 전용) ──────────────────────────────────────────────
select 'fx_lot_revaluations 테이블' as 항목,
       case when to_regclass('public.fx_lot_revaluations') is not null then 'OK' else '확인필요' end as 상태
union all
select 'fx_lots.revaluation_id / interest_start_date',
       case when (select count(*) from information_schema.columns where table_schema='public'
                  and table_name='fx_lots' and column_name in ('revaluation_id','interest_start_date')) = 2
            then 'OK' else '확인필요' end
union all
select 'revalue_fx_lots_year_end RPC',
       case when exists(select 1 from pg_proc where proname='revalue_fx_lots_year_end') then 'OK' else '확인필요' end
union all
select 'reverse_fx_revaluation RPC',
       case when exists(select 1 from pg_proc where proname='reverse_fx_revaluation') then 'OK' else '확인필요' end;
