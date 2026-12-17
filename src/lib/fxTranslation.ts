/**
 * 외화환산 명세 (2026-12-17) — 결산월 마지막 영업일 기준, 계좌별·로트별.
 *
 * 회사 기준(회계 확인):
 *   · 적용 환율 = 결산월(3·6·9·12월) 마지막 영업일 서울외국환중개 매매기준율
 *   · 분기말(3·6·9월) 환산손익은 다음 분기 초 환입 → 원장 장부환율은 바꾸지 않는다(이 명세는 조회 전용)
 *   · 연말(12월)은 환산액이 다음 연도 장부금액으로 확정 → revalue_fx_lots_year_end RPC 로 원장 반영
 *
 * ⭐ 기준일 시점 잔액을 소진 이력으로 되돌려 계산한다 — 오늘 잔액을 쓰면 결산일 이후
 *   처분이 빠진 금액으로 환산된다. 계좌별 FIFO 이므로 로트마다 계좌가 고정이다.
 * ⚠ 결산 재평가 자체(txn_type='revaluation')는 기준일 당일·이후분을 되돌려 본다 —
 *   12월 확정 후에도 12월 명세가 확정 전과 같은 값을 보여야 한다(재평가 로트는 다음 날 생성).
 */
import type { FxLot, FxAccountType } from './fxLots'

export interface TranslationConsumption {
  lot_id: string
  disposed_date: string
  amount: number
  txn_type?: string | null
}

export interface TranslationLotRow {
  lotId: string
  accountType: FxAccountType
  acquiredDate: string
  bookRate: number
  amountFx: number
  bookKRW: number
  evalKRW: number
  pnlKRW: number
}

export interface TranslationAccountRow {
  accountType: FxAccountType
  amountFx: number
  bookKRW: number
  evalKRW: number
  pnlKRW: number
  lots: TranslationLotRow[]
}

export interface TranslationResult {
  asOf: string
  rate: number
  amountFx: number
  bookKRW: number
  evalKRW: number
  pnlKRW: number
  accounts: TranslationAccountRow[]
}

/** 기준일 시점의 로트 잔액 */
export function remainingAsOf(
  lot: Pick<FxLot, 'originalAmount' | 'acquiredDate' | 'availableFrom'>,
  consumptions: TranslationConsumption[],
  asOf: string,
): number {
  const since = lot.availableFrom ?? lot.acquiredDate
  if (since > asOf) return 0
  const used = consumptions.reduce((s, c) => {
    if (c.disposed_date > asOf) return s
    if (c.txn_type === 'revaluation' && c.disposed_date >= asOf) return s
    return s + Number(c.amount)
  }, 0)
  return Math.max(0, lot.originalAmount - used)
}

const ACCOUNT_ORDER: FxAccountType[] = ['demand_deposit', 'mmda', 'term_deposit']

export function computeTranslation(
  lots: FxLot[],
  consumptionsByLotId: Record<string, TranslationConsumption[] | undefined>,
  asOf: string,
  rate: number,
): TranslationResult {
  const byAccount = new Map<FxAccountType, TranslationAccountRow>()
  for (const lot of lots) {
    const amt = remainingAsOf(lot, consumptionsByLotId[lot.id] ?? [], asOf)
    if (amt <= 1e-8) continue
    const bookKRW = amt * lot.acqRate
    const evalKRW = amt * rate
    const row: TranslationLotRow = {
      lotId: lot.id, accountType: lot.accountType, acquiredDate: lot.acquiredDate,
      bookRate: lot.acqRate, amountFx: amt, bookKRW, evalKRW, pnlKRW: evalKRW - bookKRW,
    }
    const acc = byAccount.get(lot.accountType)
      ?? { accountType: lot.accountType, amountFx: 0, bookKRW: 0, evalKRW: 0, pnlKRW: 0, lots: [] }
    acc.amountFx += amt; acc.bookKRW += bookKRW; acc.evalKRW += evalKRW; acc.pnlKRW += row.pnlKRW
    acc.lots.push(row)
    byAccount.set(lot.accountType, acc)
  }
  const accounts = [...byAccount.values()].sort(
    (a, b) => ACCOUNT_ORDER.indexOf(a.accountType) - ACCOUNT_ORDER.indexOf(b.accountType))
  for (const a of accounts) a.lots.sort((x, y) => x.acquiredDate.localeCompare(y.acquiredDate))
  const sum = (k: 'amountFx' | 'bookKRW' | 'evalKRW' | 'pnlKRW') => accounts.reduce((s, a) => s + a[k], 0)
  return { asOf, rate, amountFx: sum('amountFx'), bookKRW: sum('bookKRW'), evalKRW: sum('evalKRW'),
           pnlKRW: sum('pnlKRW'), accounts }
}

/** 결산월 목록 — 오늘 기준 직전 분기말부터 최근 n개 + 이번 분기말(아직 오지 않았으면 표시만) */
export function recentQuarterEnds(today: string, n = 5): { year: number; month: number }[] {
  const y = Number(today.slice(0, 4)); const m = Number(today.slice(5, 7))
  let qy = y; let qm = Math.ceil(m / 3) * 3   // 이번 분기말 월
  const out: { year: number; month: number }[] = []
  for (let i = 0; i < n; i++) {
    out.push({ year: qy, month: qm })
    qm -= 3; if (qm <= 0) { qm += 12; qy -= 1 }
  }
  return out
}
