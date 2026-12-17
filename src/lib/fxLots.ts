/** 외화 로트와 FIFO 계산 — UI/DB에 의존하지 않는 순수 함수 */
export type FxCostMethod = 'FIFO' | 'WAVG'
/**
 * 계좌 유형
 *   demand_deposit — 보통예금. 즉시 환전 가능
 *   mmda           — 수시입출식 고금리 예금(Money Market Deposit Account).
 *                    **환전 가능성은 보통예금과 동일**하고 이자율만 붙는다. 만기 없음.
 *   term_deposit   — 정기예금. **만기일 전에는 환전 불가**
 */
export type FxAccountType = 'demand_deposit' | 'term_deposit' | 'mmda'

/** 만기 잠금이 걸리는 유형 — 여기 없는 유형은 즉시 환전 가능하다 */
export const LOCKED_ACCOUNT_TYPES: readonly FxAccountType[] = ['term_deposit']

export const ACCOUNT_TYPE_LABEL: Record<FxAccountType, string> = {
  demand_deposit: '보통예금',
  mmda:           'MMDA(수시입출)',
  term_deposit:   '정기예금',
}

export interface FxLot {
  id: string
  company: string
  currency: string
  acquiredDate: string
  originalAmount: number
  remainingAmount: number
  acqRate: number
  accountType: FxAccountType
  annualInterestRate: number
  maturityDate?: string | null
  sourceType: 'opening' | 'daily_report_item' | 'manual' | 'adjustment'
    | 'transfer' | 'interest' | 'investment' | 'report_item' | 'revaluation'
  sourceId?: string | null
  /** 계좌 대체로 생긴 로트의 원천 대체 이벤트 (세션26차 Phase 1) */
  transferId?: string | null
  /** 연결된 운용자금(investments) 레코드 — 정기예금 연동 (Phase 2) */
  investmentId?: string | null
  /**
   * 이 로트가 **장부에 생긴 날** (fx_lots.available_from, 2026-11-25 F-04).
   * 대체 로트는 원본 취득일을 승계하므로 acquiredDate 와 다르다 — 대체일이다.
   * 처분일보다 늦게 생긴 로트는 FIFO 소진 대상이 아니다. 없으면 acquiredDate 로 본다.
   */
  availableFrom?: string | null
  /** 연말 결산 재평가로 생긴 로트의 재평가 이벤트 (2026-12-17) */
  revaluationId?: string | null
  /**
   * 정기예금 이자 기산일(fx_lots.interest_start_date). 결산 재평가 로트는 취득일을 승계하지만
   * 이자는 원 로트의 기산일부터 계산해야 하므로 이 값을 둔다. 없으면 대체일 → 취득일.
   */
  interestStartDate?: string | null
  memo?: string | null
}

/**
 * 이 로트를 asOfDate 시점에 환전할 수 있는가.
 *
 * ⚠ 과거 구현은 `accountType === 'demand_deposit'` 를 화이트리스트로 썼다.
 *   그러면 mmda 처럼 새 유형이 추가될 때마다 **조용히 잠긴 것으로 취급**되어
 *   환전 가능액이 과소 계산된다. 잠기는 유형(term_deposit)만 명시하는 쪽으로 뒤집는다.
 */
export function isLotAvailable(
  lot: Pick<FxLot, 'accountType' | 'maturityDate'> & Partial<Pick<FxLot, 'acquiredDate' | 'availableFrom'>>,
  asOfDate: string,
): boolean {
  // ⚠ 그 날짜에 **아직 장부에 없던 로트**는 환전할 수 없다(F-04).
  //   과거엔 소급 체결이 처분일 이후에 들어온 로트까지 소진했다. 서버 RPC 의
  //   `available_from <= 처분일` 조건과 **반드시 같은 규칙**이어야 미리보기와 실제 소진이 일치한다.
  //   (docs/db/fx_fifo_integrity_and_scope.sql)
  const since = lot.availableFrom ?? lot.acquiredDate
  if (since && since > asOfDate) return false
  if (!LOCKED_ACCOUNT_TYPES.includes(lot.accountType)) return true
  return !!lot.maturityDate && lot.maturityDate <= asOfDate
}

export function availableAmount(lots: FxLot[], asOfDate: string): number {
  return lots.filter(lot => isLotAvailable(lot, asOfDate))
    .reduce((sum, lot) => sum + Math.max(0, lot.remainingAmount), 0)
}

/**
 * 정기예금 로트의 **이자 기산일**.
 *
 * ⚠ 대체(재예치·신규 예치)로 만들어진 로트는 FIFO 순서 보존을 위해 **원본의 취득일을
 *   승계**한다(세션26차 12일차 설계). 그래서 `acquiredDate` 를 예치 시작일로 쓰면
 *   **이전 예치 기간까지 이자를 계산**한다 — 재예치를 반복할수록 오차가 누적된다.
 *   실측(2026-09-18): 06-17 취득 승계 / 만기 12-17 로트가 183일로 계산됐으나
 *   실제 재예치 기간은 09-17→12-17 = 91일이었다(약 2배 과대).
 * → 대체 로트는 그 대체가 실행된 날(fx_lot_transfers.transfer_date)이 예치 시작일이다.
 *   대체가 아닌 로트(개시·수동 유입·자금일보 반영)는 acquiredDate 가 곧 예치일이라 그대로 쓴다.
 */
export function interestStartDate(lot: FxLot, transferDateById?: Map<string, string>): string {
  if (lot.interestStartDate) return lot.interestStartDate
  if (lot.transferId && transferDateById) {
    const d = transferDateById.get(lot.transferId)
    if (d) return d
  }
  return lot.acquiredDate
}

/**
 * 단리 기준 예상 이자(세전). 이자 입금 전에는 FIFO 원금에 합치지 않는다.
 *
 * ⚠ 기준 금액은 `remainingAmount` 다 — `originalAmount` 를 쓰면 **이미 해지·소진된
 *   정기예금까지 "앞으로 받을 이자"에 계상된다**(2026-09-18 실사고). 중도해지로 일부만
 *   남은 예금도 남은 원금 기준이 맞다. 같은 파일의 totalAmount/availableAmount 와도 일관된다.
 */
export function expectedTermInterestFx(lot: FxLot, transferDateById?: Map<string, string>): number {
  if (lot.accountType !== 'term_deposit' || !lot.maturityDate || lot.annualInterestRate <= 0) return 0
  if (lot.remainingAmount <= 0) return 0
  const start = Date.parse(`${interestStartDate(lot, transferDateById)}T00:00:00Z`)
  const end = Date.parse(`${lot.maturityDate}T00:00:00Z`)
  const days = Math.max(0, (end - start) / 86_400_000)
  return lot.remainingAmount * (lot.annualInterestRate / 100) * days / 365
}

export interface FxLotConsumptionPreview {
  lotId: string
  acquiredDate: string
  amount: number
  acqRate: number
  disposalRate: number
  realizedPnlKRW: number
}

export function remainingAmount(lots: Pick<FxLot, 'remainingAmount'>[]): number {
  return lots.reduce((sum, lot) => sum + Math.max(0, lot.remainingAmount), 0)
}

export function weightedBookRate(lots: Pick<FxLot, 'remainingAmount' | 'acqRate'>[]): number | null {
  const amount = remainingAmount(lots)
  if (amount <= 0) return null
  return lots.reduce((sum, lot) => sum + Math.max(0, lot.remainingAmount) * lot.acqRate, 0) / amount
}

export function unrealizedPnlKRW(
  lots: Pick<FxLot, 'remainingAmount' | 'acqRate'>[],
  marketRate: number,
): number {
  return lots.reduce(
    (sum, lot) => sum + Math.max(0, lot.remainingAmount) * (marketRate - lot.acqRate),
    0,
  )
}

/**
 * 계좌유형 소진 우선순위 파싱 (세션26차 11일차).
 *
 * `policy_params.fx_fifo_account_priority`(param_text, 예: `"demand_deposit,mmda"`)를
 * 순번 맵으로 바꾼다. 목록에 없는 유형은 999(항상 뒤). 빈 값이면 전부 999 →
 * **정렬에 영향이 없어 현행(순수 취득일 FIFO)과 동일**하다.
 *
 * ⚠ 서버 RPC(`fx_fifo_account_rank`, docs/db/fx_fifo_account_priority.sql)와 반드시
 *   같은 규칙이어야 한다 — 한쪽만 바꾸면 미리보기와 실제 소진 결과가 갈라진다.
 */
export function parseAccountPriority(text: string | null | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  if (!text) return out
  text.split(',').map(s => s.trim()).filter(Boolean)
    .forEach((t, i) => { if (!(t in out)) out[t] = i + 1 })
  return out
}

const rankOf = (priority: Record<string, number> | undefined, t: FxAccountType) =>
  priority?.[t] ?? 999

/**
 * 이번 매도로 **실제 소진될 로트**의 가중평균 장부환율 (2026-12-11).
 *
 * ⭐ 매각 지시의 취득환율(acq_rate)은 반드시 이 함수로 만든다. 보유 전체 평균(weightedBookRate)을
 *   쓰면 정기예금처럼 이번에 팔지 않는 물량까지 섞여 1,450.7 같은 값이 지시마다 반복 저장되고,
 *   예상 환차손익이 크게 부풀려진다(2026-12-11 리포트).
 *
 * skipAmount: 앞서 대기 중인 지시가 먼저 소진할 수량. 그만큼 건너뛴 **다음 구간**의 평균을 돌려준다
 *   (미체결 지시가 여러 건이면 각자 다른 로트를 소진한다).
 * 재고가 모자라 일부만 덮이면 덮인 부분의 평균이고, 한 푼도 못 덮으면 null.
 */
export function fifoAcqRate(
  lots: FxLot[],
  amount: number,
  asOfDate = '9999-12-31',
  accountPriority?: Record<string, number>,
  skipAmount = 0,
): { rate: number; covered: number; lots: number } | null {
  if (!(amount > 0) || lots.length === 0) return null
  const skip = Math.max(0, skipAmount)
  const cost = (rows: FxLotConsumptionPreview[]) => rows.reduce((s, r) => s + r.amount * r.acqRate, 0)
  const qty  = (rows: FxLotConsumptionPreview[]) => rows.reduce((s, r) => s + r.amount, 0)
  const head = previewFifoConsumption(lots, skip, 0, asOfDate, accountPriority)
  const all  = previewFifoConsumption(lots, skip + amount, 0, asOfDate, accountPriority)
  const covered = qty(all) - qty(head)
  if (covered <= 1e-8) return null
  const lotCount = all.filter(r => !head.some(h => h.lotId === r.lotId && Math.abs(h.amount - r.amount) < 1e-8)).length
  return { rate: (cost(all) - cost(head)) / covered, covered, lots: lotCount }
}

/**
 * 매각의 기본 출금 계좌 (2026-12-17 — 실무 확인: 달러 환전은 보통예금에서 한다).
 * MMDA 는 오래된 고원가 로트가 있지만 환전 출금 계좌로 쓰지 않는다 → 체결 모달 기본값이자
 * 매각 지시 취득환율 추정의 기준 계좌. 회사는 **계좌별로** FIFO 를 적용한다.
 */
export const DEFAULT_SALE_ACCOUNT: FxAccountType = 'demand_deposit'

/**
 * 매각 지시 취득환율 추정 — 기본 출금 계좌(보통예금) 안의 FIFO 로 계산한다.
 * 보통예금에 재고가 전혀 없으면(=대체 후 매각 예정) 전체 로트 정책 순서로 폴백한다.
 * ⚠ 체결 모달의 기본 출금 계좌와 같은 계좌여야 지시의 acq_rate 와 실제 손익이 맞는다.
 */
export function saleFifoAcqRate(
  lots: FxLot[],
  amount: number,
  asOfDate = '9999-12-31',
  accountPriority?: Record<string, number>,
  skipAmount = 0,
): { rate: number; covered: number; lots: number; account: FxAccountType | null } | null {
  const scoped = lots.filter(l => l.accountType === DEFAULT_SALE_ACCOUNT)
  const r = fifoAcqRate(scoped, amount, asOfDate, undefined, skipAmount)
  if (r) return { ...r, account: DEFAULT_SALE_ACCOUNT }
  const all = fifoAcqRate(lots, amount, asOfDate, accountPriority, skipAmount)
  return all ? { ...all, account: null } : null
}

export function previewFifoConsumption(
  lots: FxLot[],
  requestedAmount: number,
  disposalRate: number,
  asOfDate = '9999-12-31',
  /** 계좌유형 소진 우선순위 (parseAccountPriority 결과). 없으면 취득일 순만 적용 */
  accountPriority?: Record<string, number>,
): FxLotConsumptionPreview[] {
  let remaining = Math.max(0, requestedAmount)
  const ordered = [...lots]
    .filter(lot => lot.remainingAmount > 0 && isLotAvailable(lot, asOfDate))
    .sort((a, b) =>
      rankOf(accountPriority, a.accountType) - rankOf(accountPriority, b.accountType)
      || a.acquiredDate.localeCompare(b.acquiredDate) || a.id.localeCompare(b.id))
  const rows: FxLotConsumptionPreview[] = []

  for (const lot of ordered) {
    if (remaining <= 1e-8) break
    const amount = Math.min(remaining, lot.remainingAmount)
    rows.push({
      lotId: lot.id,
      acquiredDate: lot.acquiredDate,
      amount,
      acqRate: lot.acqRate,
      disposalRate,
      realizedPnlKRW: amount * (disposalRate - lot.acqRate),
    })
    remaining -= amount
  }
  return rows
}

/** FIFO 소진 결과. 원본 로트는 변경하지 않는다. */
export function consumeFifoLots(lots: FxLot[], requestedAmount: number, disposalRate: number, asOfDate = '9999-12-31',
  accountPriority?: Record<string, number>) {
  const consumptions = previewFifoConsumption(lots, requestedAmount, disposalRate, asOfDate, accountPriority)
  const usedById = new Map(consumptions.map(row => [row.lotId, row.amount]))
  const nextLots = lots.map(lot => ({
    ...lot,
    remainingAmount: Math.max(0, lot.remainingAmount - (usedById.get(lot.id) ?? 0)),
  }))
  const consumedAmount = consumptions.reduce((sum, row) => sum + row.amount, 0)
  const realizedPnlKRW = consumptions.reduce((sum, row) => sum + row.realizedPnlKRW, 0)
  const consumedBookRate = consumedAmount > 0
    ? consumptions.reduce((sum, row) => sum + row.amount * row.acqRate, 0) / consumedAmount
    : null
  return { nextLots, consumptions, consumedAmount, realizedPnlKRW, consumedBookRate }
}
