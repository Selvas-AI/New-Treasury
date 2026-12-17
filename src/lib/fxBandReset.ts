/**
 * fxBandReset — 정책 밴드 하한 복귀(리셋) 계획 (2026-12-17, 순수 함수)
 *
 * ⭐ 왜 필요한가
 *   과거엔 외화 비중이 상한(예 30%)을 넘으면 **상한까지만** 되돌렸다. 그러면 비중이 30% 바로
 *   아래에 붙어 있다가 조금만 늘어도 또 넘고, 매번 소액 매각이 반복된다("쫀쫀바리").
 *   원래 컨셉은 "상한을 넘으면 밴드 하한(예 25%)까지 확 내린다"였다.
 *
 * 규칙 (정책회의가 ② 정책 기준에서 조정)
 *   1. 의무   — 상한 초과분은 즉시 상한까지 (기존 fxBandExceed · threshold 지시, 여기서 다루지 않음)
 *   2. 재량   — 상한 아래~하한 구간은 **유리할 때만** 판다.
 *               유리 = 그날 판정 환율 ≥ 매각 계좌(보통예금) FIFO 로트의 장부환율.
 *               FIFO 순서대로 장부환율이 판정 환율 이하인 로트까지만 판다 → 손실이 생기지 않는다.
 *   3. 대기   — 유리한 로트가 없으면 판정 환율(09:00 고시)로 매일 다시 본다.
 *   4. 기계적 — 상한을 처음 넘은 날부터 waitDays 영업일이 지나도 하한에 못 가면
 *               매주 stepPct %p 씩 판다(분기 손실 한도 안에서). 최근 5영업일 안에
 *               매각 지시가 있었으면 이번 주 몫은 끝난 것으로 본다.
 *   5. 히스테리시스 — 한 번 상한을 넘으면 하한 이하로 내려갈 때까지 리셋 상태가 유지된다.
 *
 * ⚠ 리셋 시작일(since)은 policy_params 에 저장된다(BAND_RESET_PARAM_KEYS.since).
 *   이 함수는 저장하지 않는다 — 다음에 저장할 값(nextSince)만 돌려준다.
 *   저장은 실무 화면이 **live 모드 · 로드 완료(ready)** 일 때만 한다(세션26차 since 리셋 사고).
 * ⚠ 매각 계좌는 lib/fxLots.DEFAULT_SALE_ACCOUNT — 체결 모달 기본값·지시 취득환율과 같은 계좌.
 */
import { allocateAcrossBasket, type FxAllocationRow } from './fxBandExceed'
import { availableAmount, previewFifoConsumption, DEFAULT_SALE_ACCOUNT, type FxLot } from './fxLots'
import { nextBizDay } from './bizDay'

/**
 * from 이후 ~ to 까지의 영업일 수 (from < to 가 아니면 0).
 * ⚠ bizDay.bizDaysBetween 은 시작일이 주말이면 nextBizDay 가 종료일을 건너뛰어 끝나지 않을 수 있다
 *   — 시작일(since)은 주말에 저장될 수 있으므로 여기서는 '< to' 비교로 센다.
 */
export function bizDaysAfter(from: string, to: string): number {
  let n = 0
  let cur = from
  for (let i = 0; i < 2000 && cur < to; i++) {
    cur = nextBizDay(cur)
    if (cur <= to) n++
  }
  return n
}

export const BAND_RESET_PARAM_KEYS = {
  /** 상한 초과 후 기계적 분할 매각까지 기다리는 영업일 */
  waitDays: 'fx_reset_wait_bizdays',
  /** 기계적 분할 매각 1회(주) 크기, 총자금 대비 %p */
  stepPct: 'fx_reset_step_pct',
  /** 리셋 시작일(상한을 처음 넘은 날) — param_text */
  since: 'fx_band_reset_since',
  /** 대시보드 경보용 스냅샷 — 실무 화면이 판정할 때 남긴다(param_text / param_value) */
  phase: 'fx_band_reset_phase',
  execKRW: 'fx_band_reset_exec_krw',
  asOf: 'fx_band_reset_asof',
} as const

export interface BandResetSnapshot {
  since: string | null
  phase: BandResetPhase
  execKRW: number
  asOf: string | null
}

/** 대시보드·자금일보가 읽는 리셋 스냅샷 — 엔진을 돌리지 않는다 */
export function readBandResetSnapshot(params: {
  get: (k: string) => number | null
  getText: (k: string) => string | null
}): BandResetSnapshot {
  const phase = params.getText(BAND_RESET_PARAM_KEYS.phase) as BandResetPhase | null
  return {
    since: params.getText(BAND_RESET_PARAM_KEYS.since),
    phase: phase ?? 'off',
    execKRW: Math.max(0, params.get(BAND_RESET_PARAM_KEYS.execKRW) ?? 0),
    asOf: params.getText(BAND_RESET_PARAM_KEYS.asOf),
  }
}

export const BAND_RESET_PHASE_LABEL: Record<BandResetPhase, string> = {
  off: '해당 없음',
  favorable: '손실 없는 매각 가능',
  waiting: '유리한 환율 대기',
  mechanical: '주간 분할 매각 차례',
  mechanical_done: '이번 주 분할 매각 완료',
}

export const BAND_RESET_DEFAULTS = { waitDays: 20, stepPct: 1 } as const

/** 기계적 분할 매각 주기(영업일) */
const WEEK_BIZDAYS = 5
const EPS = 1e-9

export type BandResetPhase =
  | 'off'              // 리셋 상태 아님
  | 'favorable'        // 유리한 로트가 있어 하한까지(또는 유리한 만큼) 판다
  | 'waiting'          // 유리한 로트 없음 — 대기
  | 'mechanical'       // 대기 기간 경과 — 이번 주 분할 매각
  | 'mechanical_done'  // 대기 기간 경과 — 이번 주 몫은 이미 지시됨

export interface BandResetCurrency {
  fifoLots: FxLot[]
  /** 판정 환율(원/1외화) */
  rate: number
}

export interface BandResetInput {
  currentRatio: number
  minRatio: number | null
  maxRatio: number | null
  denominatorKRW: number
  basket: Record<string, { nativeAmount: number; krwAmount: number }>
  currencies: Record<string, BandResetCurrency>
  since: string | null
  today: string
  waitDays: number
  stepPct: number
  /** 가장 최근 매각 지시(취소 제외)의 지시일 */
  lastSellOrderDate: string | null
  /** 이번 분기 남은 손실 한도(원). null = 한도 없음 */
  lossRemainingKRW: number | null
}

export interface BandResetRow extends FxAllocationRow {
  rate: number
  /** 매각 계좌 FIFO 다음 로트 장부환율 */
  nextBookRate: number | null
  /** 손실 없이 팔 수 있는 수량(외화) */
  favorableFx: number
}

export interface BandResetPlan {
  phase: BandResetPhase
  /** 저장해야 할 리셋 시작일 — 현재 저장값과 다르면 저장한다 */
  nextSince: string | null
  /** 상한 초과분(의무, 원) — 참고 표시용. 집행은 한도초과 지시 경로 */
  obligationKRW: number
  /** 하한까지 남은 재량 구간(원) */
  discretionaryKRW: number
  /** 오늘 집행할 재량 매각(원) */
  execKRW: number
  /** execKRW 의 통화별 배분 */
  rows: BandResetRow[]
  /** 통화별 유리 판정(표시용) */
  checks: BandResetRow[]
  daysSince: number | null
  waitDays: number
  stepPct: number
  cappedByLoss: boolean
  /** 조치 카드 근거 한 줄 */
  reason: string | null
}

const eok = (v: number) => {
  const a = Math.abs(v)
  if (a >= 1e8) return `${(v / 1e8).toFixed(1)}억원`
  if (a >= 1e4) return `${Math.round(v / 1e4).toLocaleString()}만원`
  return `${Math.round(v).toLocaleString()}원`
}
const pct = (r: number) => `${(r * 100).toFixed(1)}%`

/** 매각 계좌 로트 — 없으면 전체(대체 후 매각 예정) */
function saleLots(lots: FxLot[]): FxLot[] {
  const scoped = lots.filter(l => l.accountType === DEFAULT_SALE_ACCOUNT)
  return scoped.length ? scoped : lots
}

/** FIFO 순서대로 장부환율 ≤ rate 인 로트까지의 수량 (손실 없이 팔 수 있는 양) */
function favorableQty(lots: FxLot[], want: number, rate: number, today: string): { qty: number; next: number | null } {
  const rows = previewFifoConsumption(lots, want, rate, today)
  let qty = 0
  for (const r of rows) {
    if (r.acqRate > rate + EPS) break
    qty += r.amount
  }
  return { qty, next: rows.length ? rows[0].acqRate : null }
}

function lossOf(rows: { code: string; nativeAmount: number | null; rate: number }[],
                currencies: Record<string, BandResetCurrency>, scale: number, today: string): number {
  let loss = 0
  for (const r of rows) {
    const lots = currencies[r.code]?.fifoLots ?? []
    if (!lots.length || !r.nativeAmount) continue
    for (const c of previewFifoConsumption(saleLots(lots), r.nativeAmount * scale, r.rate, today)) {
      if (c.realizedPnlKRW < 0) loss -= c.realizedPnlKRW
    }
  }
  return loss
}

export function planBandReset(input: BandResetInput): BandResetPlan {
  const { currentRatio: c, minRatio: lo, maxRatio: hi, denominatorKRW: D, today } = input
  const waitDays = input.waitDays > 0 ? input.waitDays : BAND_RESET_DEFAULTS.waitDays
  const stepPct  = input.stepPct  > 0 ? input.stepPct  : BAND_RESET_DEFAULTS.stepPct
  const base: BandResetPlan = {
    phase: 'off', nextSince: input.since, obligationKRW: 0, discretionaryKRW: 0, execKRW: 0,
    rows: [], checks: [], daysSince: null, waitDays, stepPct, cappedByLoss: false, reason: null,
  }
  // 밴드가 없거나 잘못됐으면 아무것도 하지 않는다(저장값도 건드리지 않는다)
  if (lo == null || hi == null || lo >= hi || !(D > 0)) return base

  const over = c > hi + EPS
  const reached = c <= lo + 0.0005   // 하한 0.05%p 이내면 도달로 본다(반올림 오차)
  const nextSince = over ? (input.since ?? today) : reached ? null : input.since
  if (!nextSince) return { ...base, nextSince: null }

  const obligationKRW = Math.max(0, c - hi) * D
  const discretionaryKRW = Math.max(0, Math.min(c, hi) - lo) * D
  const daysSince = bizDaysAfter(nextSince, today)

  // 통화별 유리 판정 — 재량 구간을 구성비대로 나눈 뒤, 그 몫 안에서 손실 없는 수량
  const share = allocateAcrossBasket(discretionaryKRW, input.basket)
  const checks: BandResetRow[] = share.map(a => {
    const cur = input.currencies[a.code]
    const rate = cur?.rate ?? 0
    const lots = cur?.fifoLots ?? []
    const want = rate > 0 ? a.krwAmount / rate : 0
    const scoped = saleLots(lots)
    const avail = lots.length ? Math.max(0, availableAmount(scoped, today)) : 0
    const capped = Math.min(want, avail)
    const { qty, next } = lots.length && rate > 0 ? favorableQty(scoped, capped, rate, today) : { qty: 0, next: null }
    return { ...a, rate, nativeAmount: capped, krwAmount: capped * rate, nextBookRate: next, favorableFx: qty }
  })
  const favRows: BandResetRow[] = checks
    .filter(r => r.favorableFx > EPS)
    .map(r => ({ ...r, nativeAmount: r.favorableFx, krwAmount: r.favorableFx * r.rate }))
  const favorableKRW = favRows.reduce((t, r) => t + r.krwAmount, 0)

  const common = { nextSince, obligationKRW, discretionaryKRW, checks, daysSince, waitDays, stepPct }
  const range = `하한 ${pct(lo)}까지 ${eok(discretionaryKRW)}`

  // ── 대기 기간 중 ──
  if (daysSince < waitDays) {
    if (favorableKRW > EPS) {
      return { ...common, phase: 'favorable', execKRW: favorableKRW, rows: favRows, cappedByLoss: false,
        reason: `상한 ${pct(hi)} 초과로 리셋 구간입니다(${daysSince}/${waitDays}영업일). ` +
                `판정 환율이 매각 계좌 장부환율 이상인 로트가 있어 **손실 없이 ${eok(favorableKRW)}** 를 팝니다(${range} 남음).` }
    }
    return { ...common, phase: 'waiting', execKRW: 0, rows: [], cappedByLoss: false,
      reason: `상한 ${pct(hi)} 초과로 리셋 구간이지만(${daysSince}/${waitDays}영업일), 판정 환율이 매각 계좌 ` +
              `다음 로트 장부환율보다 낮아 **유리해질 때까지 대기**합니다(${range} 남음). ` +
              `${waitDays}영업일이 지나면 주 ${stepPct}%p 씩 분할 매각합니다.` }
  }

  // ── 대기 기간 경과 — 기계적 분할 ──
  const doneThisWeek = input.lastSellOrderDate != null && input.lastSellOrderDate >= nextSince
    && bizDaysAfter(input.lastSellOrderDate, today) < WEEK_BIZDAYS
  const stepKRW = Math.min(discretionaryKRW, (stepPct / 100) * D)
  if (doneThisWeek || stepKRW <= favorableKRW + EPS) {
    if (favorableKRW > EPS) {
      return { ...common, phase: 'favorable', execKRW: favorableKRW, rows: favRows, cappedByLoss: false,
        reason: `리셋 ${daysSince}영업일째 — 손실 없이 팔 수 있는 ${eok(favorableKRW)} 를 팝니다(${range} 남음).` }
    }
    return { ...common, phase: 'mechanical_done', execKRW: 0, rows: [], cappedByLoss: false,
      reason: `리셋 ${daysSince}영업일째 — 이번 주 분할 매각(주 ${stepPct}%p)은 이미 지시됐습니다. 다음 주에 다시 판정합니다(${range} 남음).` }
  }

  // 이번 주 몫 — 구성비대로, 매각 계좌 재고 한도 안에서
  const mech: BandResetRow[] = allocateAcrossBasket(stepKRW, input.basket).map(a => {
    const chk = checks.find(x => x.code === a.code)
    const rate = chk?.rate ?? 0
    const want = rate > 0 ? a.krwAmount / rate : 0
    const lots = input.currencies[a.code]?.fifoLots ?? []
    const avail = lots.length ? Math.max(0, availableAmount(saleLots(lots), today)) : want
    const q = Math.min(want, avail)
    return { ...a, rate, nativeAmount: q, krwAmount: q * rate,
             nextBookRate: chk?.nextBookRate ?? null, favorableFx: chk?.favorableFx ?? 0 }
  }).filter(r => (r.nativeAmount ?? 0) > EPS)

  // 분기 손실 한도 — 손실(총)이 남은 한도를 넘지 않는 최대 비율(FIFO 라 단조 증가 → 이분 탐색)
  let scale = 1
  const cap = input.lossRemainingKRW
  if (cap != null && lossOf(mech, input.currencies, 1, today) > cap) {
    let a = 0; let b = 1
    for (let i = 0; i < 40; i++) {
      const m = (a + b) / 2
      if (lossOf(mech, input.currencies, m, today) <= cap) a = m; else b = m
    }
    scale = a
  }
  const rows = mech.map(r => ({ ...r, nativeAmount: (r.nativeAmount ?? 0) * scale, krwAmount: r.krwAmount * scale }))
    .filter(r => (r.nativeAmount ?? 0) > EPS)
  const execKRW = rows.reduce((t, r) => t + r.krwAmount, 0)
  const cappedByLoss = scale < 1 - 1e-9
  return { ...common, phase: execKRW > EPS ? 'mechanical' : 'waiting', execKRW, rows, cappedByLoss,
    reason: execKRW > EPS
      ? `리셋 ${daysSince}영업일째(대기 ${waitDays}영업일 경과) — 환율과 무관하게 이번 주 ` +
        `${stepPct}%p 분할 매각 ${eok(execKRW)}` + (cappedByLoss ? ' (분기 손실 한도로 축소)' : '') + `(${range} 남음).`
      : `리셋 ${daysSince}영업일째 — 분할 매각 차례지만 분기 손실 한도가 남지 않았습니다. 한도 조정은 회의체 승인이 필요합니다.` }
}
