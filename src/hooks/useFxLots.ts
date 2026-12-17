import { useCallback, useEffect, useMemo, useState } from 'react'
import { todayStr } from '../lib/bizDay'
import { restInsert, restSelect, restRpc } from '../lib/supabase'
import { availableAmount, expectedTermInterestFx, weightedBookRate, remainingAmount, isLotAvailable, type FxLot } from '../lib/fxLots'
import { inventoryMatchKey, type InventoryCsvRow } from '../lib/fxCsvImport'

/** 로트 memo 에 박아 둔 `import-key:` 회수 */
const keyOf = (memo: string | null | undefined) => memo?.match(/import-key:([^ ]+)/)?.[1] ?? null

/**
 * memo 만으로 **원래 의도된 계좌유형·만기**를 복원한다.
 *
 * 초기 이관이 account_type 컬럼 도입 전에 이뤄져 값이 memo 에만 남았다.
 *   `2026-08-11 개시재고 · term_deposit · 만기 2026-09-11 · import-key:2026-03-11|USD|term_deposit|1000000|1472.8`
 * import-key 의 3번째 필드가 계좌유형이라 가장 신뢰할 수 있다.
 *
 * ⚠ 연이율은 memo 에 없다 → CSV 가 있어야 채울 수 있다.
 *   다만 **환전 가능액을 바로잡는 데 필요한 것은 계좌유형과 만기뿐**이라,
 *   CSV 없이도 급한 교정은 가능하다.
 */
function intentFromMemo(memo: string | null | undefined): {
  accountType: FxLot['accountType']; maturityDate: string | null
} | null {
  if (!memo) return null
  const key = keyOf(memo)
  const fromKey = key?.split('|')[2]
  const fromText = memo.match(/·\s*(demand_deposit|term_deposit|mmda)\s*·/)?.[1]
  const t = (fromKey || fromText) as FxLot['accountType'] | undefined
  if (t !== 'demand_deposit' && t !== 'term_deposit' && t !== 'mmda') return null
  const maturity = memo.match(/만기\s*(\d{4}-\d{2}-\d{2})/)?.[1] ?? null
  return { accountType: t, maturityDate: t === 'term_deposit' ? maturity : null }
}

/** CSV 한 행과 기존 로트의 차이 — 계좌유형 교정 대상 */
export interface LotRepairPlanItem {
  lotId: string
  key: string
  date: string
  currency: string
  amount: number
  from: { accountType: FxLot['accountType']; annualInterestRate: number; maturityDate: string | null }
  to:   { accountType: FxLot['accountType']; annualInterestRate: number; maturityDate: string | null }
  acquiredDate: string
  acqRate: number
  memo: string
}

interface FxLotRow {
  id: string; company: string; currency: string; acquired_date: string
  original_amount: number; remaining_amount: number; acq_rate: number
  source_type: FxLot['sourceType']; source_id: string | null; memo: string | null
  account_type: FxLot['accountType']; annual_interest_rate: number; maturity_date: string | null
  transfer_id?: string | null; investment_id?: string | null
  /** 장부에 생긴 날 — fx_fifo_integrity_and_scope.sql 적용 전에는 없다(acquired_date 로 폴백) */
  available_from?: string | null
  revaluation_id?: string | null
  interest_start_date?: string | null
}

function mapRow(row: FxLotRow): FxLot {
  return { id: row.id, company: row.company, currency: row.currency, acquiredDate: row.acquired_date,
    originalAmount: Number(row.original_amount), remainingAmount: Number(row.remaining_amount),
    acqRate: Number(row.acq_rate), accountType: row.account_type ?? 'demand_deposit',
    annualInterestRate: Number(row.annual_interest_rate ?? 0), maturityDate: row.maturity_date,
    sourceType: row.source_type, sourceId: row.source_id,
    transferId: row.transfer_id ?? null, investmentId: row.investment_id ?? null,
    availableFrom: row.available_from ?? null,
    revaluationId: row.revaluation_id ?? null,
    interestStartDate: row.interest_start_date ?? null,
    memo: row.memo }
}

/**
 * 훅 밖에서 특정 법인·통화의 로트를 1회 조회한다.
 *
 * 운용자금 화면(InvestPage)은 통화가 행마다 다르고 훅은 통화 하나에 고정돼 있어
 * useFxLots 를 그대로 쓸 수 없다(조건부 훅 호출 금지). 조회 경로만 함수로 빼서
 * **같은 테이블·같은 매핑**을 쓰게 한다 — 화면마다 restSelect 를 다시 쓰면
 * 매핑이 갈라진다(세션26차 autoRefreshPrices 사고 유형).
 */
export async function fetchFxLots(company: string, currency: string) {
  const { data, error: err } = await restSelect<FxLotRow>('fx_lots', {
    match: { company, currency }, order: 'acquired_date.asc', limit: 1000,
  })
  return { lots: (data ?? []).map(mapRow), error: err?.message ?? null }
}

export interface FxTermSettleInput {
  date: string; principal: number; toAccountType: FxLot['accountType']
  interest: number; interestRate: number | null
  /** 이자 행선지. 미지정이면 서버 기본값(재예치면 보통예금, 아니면 원금과 같은 곳) */
  interestAccountType?: FxLot['accountType'] | null
  maturityDate: string | null; annualInterestRate: number
  transferRate: number | null; allowEarly: boolean
  investmentId: string | null; memo: string; userCode: string
}

/**
 * 정기예금 해지·재예치 RPC 호출 (docs/db/fx_term_deposit_settle.sql
 * + fx_term_deposit_investment_link.sql).
 *
 * ⚠ 이 함수가 **유일한 호출 경로**다. 훅(settleTermDeposit)도, 운용자금 화면도 여기를 거친다 —
 *   인자 조립을 화면마다 다시 하면 한쪽만 새 파라미터를 놓친다.
 */
export async function settleFxTermDeposit(
  company: string, currency: string, input: FxTermSettleInput,
): Promise<string | null> {
  const { error: err } = await restRpc('settle_fx_term_deposit', {
    p_company: company, p_currency: currency, p_settle_date: input.date,
    p_principal: input.principal, p_to_account_type: input.toAccountType,
    p_interest: input.interest, p_interest_rate: input.interestRate,
    p_maturity_date: input.maturityDate, p_annual_interest_rate: input.annualInterestRate,
    p_transfer_rate: input.transferRate, p_allow_early: input.allowEarly,
    p_investment_id: input.investmentId, p_memo: input.memo, p_by: input.userCode,
    p_interest_account_type: input.interestAccountType ?? null,
  })
  return err?.message ?? null
}

/** 로트를 운용자금 레코드에 연결한다(훅 밖 경로 — 운용자금 화면의 자동 연동용). */
export async function linkFxLotsToInvestment(
  lotIds: string[], investmentId: string, userCode: string,
): Promise<string | null> {
  const { error: err } = await restRpc('link_fx_lots_to_investment', {
    p_lot_ids: lotIds, p_investment_id: investmentId, p_by: userCode,
  })
  return err?.message ?? null
}

export function useFxLots(company: string, currency: string) {
  const [lots, setLots] = useState<FxLot[]>([])
  /** transfer_id → 대체 실행일. 정기예금 이자 기산일 판정에 쓴다. */
  const [transferDates, setTransferDates] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refetch = useCallback(async () => {
    setLoading(true); setError(null)
    const { data, error: err } = await restSelect<FxLotRow>('fx_lots', {
      match: { company, currency }, order: 'acquired_date.asc', limit: 1000,
    })
    if (err) { setError(err.message); setLots([]) }
    else setLots((data ?? []).map(mapRow))

    // 대체 실행일 — 정기예금 **이자 기산일**의 정본이다.
    // 대체 로트는 FIFO 순서 보존을 위해 원본 취득일을 승계하므로, 취득일을 예치
    // 시작일로 쓰면 이전 예치 기간까지 이자가 계산된다(fxLots.interestStartDate 주석 참조).
    // ⚠ 실패해도 로트 조회는 살린다 — 기산일 맵이 비면 acquiredDate 로 폴백되어
    //   종전과 같은(과대) 값이 나올 뿐, 화면이 깨지지는 않는다.
    const { data: tRows } = await restSelect<{ id: string; transfer_date: string }>(
      'fx_lot_transfers', { match: { company, currency }, limit: 1000 },
    )
    setTransferDates(new Map((tRows ?? []).map(r => [r.id, r.transfer_date])))
    setLoading(false)
  }, [company, currency])

  useEffect(() => { void refetch() }, [refetch])

  const addOpeningLot = useCallback(async (input: { date: string; amount: number; acqRate: number; accountType: FxLot['accountType']; annualInterestRate: number; maturityDate: string | null; memo: string; userCode: string }) => {
    const id = crypto.randomUUID()
    const { error: err } = await restInsert('fx_lots', { id, company, currency,
      acquired_date: input.date, original_amount: input.amount, remaining_amount: input.amount,
      acq_rate: input.acqRate, source_type: 'opening', source_id: id,
      account_type: input.accountType, annual_interest_rate: input.annualInterestRate,
      maturity_date: input.accountType === 'term_deposit' ? input.maturityDate : null,
      memo: input.memo || '개시 로트', created_by: input.userCode })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  const importOpeningLots = useCallback(async (rows: InventoryCsvRow[], userCode: string) => {
    const { data: allRows, error: readErr } = await restSelect<FxLotRow>('fx_lots', { match: { company }, limit: 1000 })
    if (readErr) return { inserted: 0, skipped: 0, error: readErr.message }
    // ⚠ 중복 판정 키는 반드시 inventoryMatchKey(5필드)를 쓴다.
    //   과거 데이터의 memo 에는 5필드 키가 저장돼 있는데, 한때 inventoryKey 가 7필드로
    //   확장되면서 기존 키와 절대 일치하지 않게 됐다. 그 상태로 같은 CSV 를 다시 올리면
    //   60건이 통째로 중복 삽입된다(2026-08-12 발견).
    //   이자율·만기는 교정 대상이라 키에 넣어서도 안 된다.
    const existingKeys = new Set((allRows ?? []).map(row => keyOf(row.memo)).filter(Boolean))
    const pending = rows.filter(row => !existingKeys.has(inventoryMatchKey(row)))
    if (!pending.length) return { inserted: 0, skipped: rows.length, error: null as string | null }
    const payload = pending.map(row => {
      const id = crypto.randomUUID(); const key = inventoryMatchKey(row)
      return { id, company, currency: row.currency, acquired_date: row.date,
        original_amount: row.amount, remaining_amount: row.amount, acq_rate: row.bookRate,
        account_type: row.accountType, annual_interest_rate: row.annualInterestRate,
        maturity_date: row.maturityDate,
        source_type: 'opening', source_id: id,
        memo: `2026-08-11 개시재고 · ${row.accountType}${row.accountType === 'term_deposit' ? ` · 연 ${row.annualInterestRate}% · 만기 ${row.maturityDate}` : ''} · import-key:${key}`,
        created_by: userCode }
    })
    const { error: err } = await restInsert('fx_lots', payload)
    if (!err) await refetch()
    return { inserted: err ? 0 : payload.length,
      skipped: rows.length - payload.length,
      error: err?.message ?? null }
  }, [company, refetch])

  const updateLot = useCallback(async (id: string, values: { acquiredDate: string; amount: number; acqRate: number; accountType: FxLot['accountType']; annualInterestRate: number; maturityDate: string | null; memo: string }) => {
    const { error: err } = await restRpc('update_unconsumed_fx_lot', { p_lot_id:id,
      p_acquired_date:values.acquiredDate,p_amount:values.amount,p_acq_rate:values.acqRate,
      p_account_type:values.accountType,p_annual_interest_rate:values.annualInterestRate,
      p_maturity_date:values.accountType === 'term_deposit' ? values.maturityDate : null,p_memo:values.memo })
    if (!err) await refetch(); return err?.message ?? null
  }, [refetch])

  /**
   * CSV 를 기준으로 **이미 등록된 로트의 계좌유형·이자율·만기를 교정**할 목록을 만든다.
   *
   * 배경(2026-08-12): 초기 이관이 `account_type` 컬럼 도입 전에 이뤄져,
   *   계좌유형·이자율·만기가 memo 텍스트로만 남고 컬럼은 전부 기본값(demand_deposit/0/null)이었다.
   *   그 결과 만기 전 정기예금 USD 6,000,000 이 **즉시 환전 가능**으로 집계되고 있었다.
   *
   * ⚠ 여기서는 **아무것도 저장하지 않는다.** 계획만 돌려주고, 실제 반영은
   *   사용자가 화면에서 확정 버튼을 눌러 applyLotRepair 를 호출할 때만 일어난다.
   */
  const planLotRepair = useCallback(async (rows?: InventoryCsvRow[]) => {
    const { data: allRows, error: readErr } = await restSelect<FxLotRow>('fx_lots', { match: { company }, limit: 1000 })
    if (readErr) return { plan: [] as LotRepairPlanItem[], unmatched: 0, missingRate: 0, error: readErr.message }

    // CSV 가 있으면 연이율까지 채울 수 있다. 없으면 memo 만으로 계좌유형·만기를 되돌린다.
    const csvByKey = new Map<string, InventoryCsvRow>()
    for (const row of rows ?? []) csvByKey.set(inventoryMatchKey(row), row)

    const plan: LotRepairPlanItem[] = []
    let unmatched = 0     // CSV 에는 있는데 DB 에 없는 행
    let missingRate = 0   // 교정 대상인데 연이율을 못 채운 건

    for (const lot of allRows ?? []) {
      const key = keyOf(lot.memo)
      const csv = key ? csvByKey.get(key) : undefined
      const intent = intentFromMemo(lot.memo)
      // CSV 가 우선, 없으면 memo 로 복원
      const want = csv
        ? { accountType: csv.accountType,
            annualInterestRate: csv.annualInterestRate,
            maturityDate: csv.accountType === 'term_deposit' ? csv.maturityDate : null }
        : intent
        ? { accountType: intent.accountType,
            // memo 에는 연이율이 없다 → 기존 값을 유지해 덮어쓰지 않는다
            annualInterestRate: Number(lot.annual_interest_rate ?? 0),
            maturityDate: intent.maturityDate }
        : null
      if (!want) continue

      const cur = {
        accountType: (lot.account_type ?? 'demand_deposit') as FxLot['accountType'],
        annualInterestRate: Number(lot.annual_interest_rate ?? 0),
        maturityDate: lot.maturity_date ?? null,
      }
      if (cur.accountType === want.accountType
        && cur.annualInterestRate === want.annualInterestRate
        && cur.maturityDate === want.maturityDate) continue

      if (!csv && want.accountType !== 'demand_deposit' && cur.annualInterestRate === 0) missingRate++

      plan.push({
        lotId: lot.id, key: key ?? lot.id,
        date: lot.acquired_date, currency: lot.currency, amount: Number(lot.original_amount),
        from: cur, to: want,
        acquiredDate: lot.acquired_date, acqRate: Number(lot.acq_rate),
        memo: lot.memo ?? '',
      })
    }

    // CSV 를 줬는데 DB 에서 못 찾은 행 수
    if (rows?.length) {
      const dbKeys = new Set((allRows ?? []).map(r => keyOf(r.memo)).filter(Boolean))
      unmatched = rows.filter(r => !dbKeys.has(inventoryMatchKey(r))).length
    }
    return { plan, unmatched, missingRate, error: null as string | null }
  }, [company])

  /** 교정 실행 — 사용자가 확정 버튼을 누른 경우에만 호출된다 */
  const applyLotRepair = useCallback(async (plan: LotRepairPlanItem[]) => {
    let updated = 0
    const failures: string[] = []
    for (const item of plan) {
      const { error: err } = await restRpc('update_unconsumed_fx_lot', {
        p_lot_id: item.lotId,
        p_acquired_date: item.acquiredDate,
        p_amount: item.amount,
        p_acq_rate: item.acqRate,
        p_account_type: item.to.accountType,
        p_annual_interest_rate: item.to.annualInterestRate,
        p_maturity_date: item.to.maturityDate,
        p_memo: item.memo,
      })
      if (err) failures.push(`${item.date} ${item.currency} ${item.amount}: ${err.message}`)
      else updated++
    }
    if (updated) await refetch()
    return { updated, failures }
  }, [refetch])

  const deleteLot = useCallback(async (id: string) => {
    const { error: err } = await restRpc('delete_unconsumed_fx_lot', { p_lot_id:id })
    if (!err) await refetch(); return err?.message ?? null
  }, [refetch])

  /**
   * 자금일보(운전자금) 잔액 증가분을 원장 유입 로트로 반영한다.
   * source_type='daily_report_item' + source_id=daily 행의 id — unique(company,currency,
   * source_type,source_id) 제약이 같은 날짜를 두 번 반영하는 것을 DB 레벨에서 막아준다.
   * (docs/db/fx_lots_daily_report_source.sql — 사용자 실행 필요)
   */
  const reconcileDailyInflow = useCallback(async (input: {
    dailyId: string; amount: number; rate: number; date: string; userCode: string
  }) => {
    const id = crypto.randomUUID()
    const { error: err } = await restInsert('fx_lots', { id, company, currency,
      acquired_date: input.date, original_amount: input.amount, remaining_amount: input.amount,
      acq_rate: input.rate, source_type: 'daily_report_item', source_id: input.dailyId,
      account_type: 'demand_deposit', annual_interest_rate: 0, maturity_date: null,
      memo: '자금일보 잔액 증감 자동 반영', created_by: input.userCode })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  /** 자금일보 잔액 감소분을 FIFO 소진(유출)으로 반영한다. */
  const reconcileDailyOutflow = useCallback(async (input: {
    dailyId: string; amount: number; rate: number; date: string; userCode: string
  }) => {
    const { error: err } = await restRpc('consume_fx_lots_for_source', {
      p_company: company, p_currency: currency, p_source_type: 'daily_report_item',
      p_source_id: input.dailyId, p_amount: input.amount, p_disposal_rate: input.rate,
      p_disposed_date: input.date, p_disposed_by: input.userCode,
      // 자금일보 잔액 감소는 지급·이체가 섞여 있어 매각으로 단정할 수 없다 → 대외 지급으로 본다.
      p_txn_type: 'payment',
    })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  /**
   * 외화 유출 수동 등록 — 자금일보/매각 워크플로우를 거치지 않는 외화 지급을
   * FIFO로 직접 소진한다(세션26차 9일차, "데이터 등록" 탭 유출 입력).
   * source_type='manual' + 매번 새 source_id — 반복 등록을 막을 자연키가 없어
   * daily_report_item 처럼 unique 제약으로 중복을 막지 못한다. 사용자가 실수로
   * 두 번 누르면 두 건이 남으므로, 화면에서 저장 확정 버튼을 한 번만 누르게 안내한다.
   */
  const addManualOutflow = useCallback(async (input: {
    date: string; amount: number; rate: number; memo: string; userCode: string
    /** 'sale'(환전) | 'payment'(대외 지급). 미지정 시 대외 지급 — 매각 실적에 섞이지 않게 */
    txnType?: 'sale' | 'payment'
    /**
     * 출금 계좌유형. 회사 규칙상 **외화결제대금은 보통예금에서만** 나가는 등
     * 거래 유형마다 출금 계좌가 정해져 있다(2026-08-21 리포트).
     * ⚠ 로트를 고르는 게 아니라 **은행에서 실제로 어느 계좌에서 나갔는지**를 기록하는 것이다.
     *   계좌 안에서는 여전히 취득일 FIFO 라 cherry-picking 은 불가능하다.
     * null 이면 정책 우선순위(fx_fifo_account_priority)를 따른다.
     */
    accountType?: FxLot['accountType'] | null
  }) => {
    const sourceId = crypto.randomUUID()
    const { error: err } = await restRpc('consume_fx_lots_for_source', {
      p_company: company, p_currency: currency, p_source_type: 'manual',
      p_source_id: sourceId, p_amount: input.amount, p_disposal_rate: input.rate,
      p_disposed_date: input.date, p_disposed_by: input.userCode,
      p_txn_type: input.txnType ?? 'payment',
      p_account_type: input.accountType ?? null,
    })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  /**
   * 계좌 간 대체 (세션26차 12일차, docs/db/fx_lot_transfer.sql).
   *
   * 총 외화 잔액이 변하지 않는 **내부 이동**이다 — 출금 계좌유형에서 FIFO 로 소진하고
   * 입금 계좌유형에 신규 로트를 만드는 것을 서버가 한 트랜잭션으로 처리한다.
   * 평가 방식(원가승계/재평가)은 법인 정책(policy_params.fx_transfer_valuation)이 정하며
   * 각 대체 건에 그때 쓴 방식이 기록된다.
   */
  const transferLots = useCallback(async (input: {
    date: string
    fromAccountType: FxLot['accountType']
    toAccountType: FxLot['accountType']
    amount: number
    maturityDate: string | null
    annualInterestRate: number
    /** 재평가 방식일 때만 사용 */
    transferRate: number | null
    allowEarly: boolean
    memo: string
    userCode: string
  }) => {
    const { error: err } = await restRpc('transfer_fx_lots', {
      p_company: company, p_currency: currency, p_transfer_date: input.date,
      p_from_account_type: input.fromAccountType, p_to_account_type: input.toAccountType,
      p_amount: input.amount, p_maturity_date: input.maturityDate,
      p_annual_interest_rate: input.annualInterestRate,
      p_transfer_rate: input.transferRate, p_allow_early: input.allowEarly,
      p_investment_id: null, p_memo: input.memo, p_by: input.userCode,
    })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  /**
   * 정기예금 해지·재예치 (세션26차 Phase 2, docs/db/fx_term_deposit_settle.sql).
   * 원금 대체 + 이자 신규 로트를 한 트랜잭션으로 처리한다.
   * ⚠ 이자는 새로 생긴 외화라 **해지일 환율의 신규 로트**다 — 원금 장부환율로 넣으면 원가가 희석된다.
   */
  const settleTermDeposit = useCallback(async (input: FxTermSettleInput) => {
    const err = await settleFxTermDeposit(company, currency, input)
    if (!err) await refetch()
    return err
  }, [company, currency, refetch])

  /** 이미 양쪽에 따로 들어가 있는 정기예금을 1회 연결한다(설계 §4 D). */
  const linkLotsToInvestment = useCallback(async (lotIds: string[], investmentId: string, userCode: string) => {
    const err = await linkFxLotsToInvestment(lotIds, investmentId, userCode)
    if (!err) await refetch()
    return err
  }, [refetch])

  /**
   * 수동 유출 / 자금일보 유출 취소 (세션26차 14일차).
   * 잘못 입력한 유출을 되돌려 로트 잔액을 복원한다.
   * ⚠ 매각 체결은 이 경로를 쓰지 않는다 — 거래 상태까지 함께 되돌려야 해서
   *   reverseFill(reverse_fx_trade_fill)을 써야 한다. 서버도 source_type 으로 막는다.
   */
  const reverseConsumption = useCallback(async (
    sourceType: 'manual' | 'daily_report_item', sourceId: string, userCode: string,
  ) => {
    const { error: err } = await restRpc('reverse_fx_consumption_by_source', {
      p_company: company, p_currency: currency,
      p_source_type: sourceType, p_source_id: sourceId, p_by: userCode,
    })
    if (!err) await refetch()
    return err?.message ?? null
  }, [company, currency, refetch])

  const reverseTransfer = useCallback(async (transferId: string, userCode: string) => {
    const { error: err } = await restRpc('reverse_fx_lot_transfer', {
      p_transfer_id: transferId, p_reversed_by: userCode,
    })
    if (!err) await refetch()
    return err?.message ?? null
  }, [refetch])

  // ⚠ KST 로컬 오늘 — UTC 를 쓰면 오전 9시 전엔 오늘 만기 정기예금이 잠긴 것으로 계산된다(F-17)
  const today = todayStr()
  return useMemo(() => ({ lots, loading, error, refetch, addOpeningLot,
    importOpeningLots, updateLot, deleteLot, planLotRepair, applyLotRepair,
    reconcileDailyInflow, reconcileDailyOutflow, addManualOutflow,
    transferLots, reverseTransfer, settleTermDeposit, linkLotsToInvestment, reverseConsumption,
    totalAmount: remainingAmount(lots),
    availableAmount: availableAmount(lots, today), lockedAmount: remainingAmount(lots)-availableAmount(lots, today),
    expectedInterestFx: lots.reduce((sum, lot) => sum + expectedTermInterestFx(lot, transferDates), 0),
    transferDates,
    bookRate: weightedBookRate(lots),
    // F-18: 지금 팔 수 있는 로트(정기예금 만기 전 제외)의 가중평균 장부환율 — 판정·손익 추정용.
    //   bookRate(전체 잔존)는 잠긴 정기예금까지 섞여 실제 매도 대상의 원가와 다르다.
    availableBookRate: weightedBookRate(lots.filter(l => isLotAvailable(l, today))) }),
  [lots, loading, error, refetch, addOpeningLot, importOpeningLots, updateLot, deleteLot,
   planLotRepair, applyLotRepair, reconcileDailyInflow, reconcileDailyOutflow, addManualOutflow,
   transferLots, reverseTransfer, settleTermDeposit, linkLotsToInvestment, reverseConsumption, today, transferDates])
}
