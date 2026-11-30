/**
 * fxSaleLink — 외화 매각 체결 → 자금일보 입출금 자동 연동 규칙 (2026-11-30)
 *
 * ⭐ 실무 리포트: 매각 지시로 체결한 외화 매각이 자금일보 입금·출금 칸에 잡히지 않아
 *   자금현황 행별로 `기초 + 입금 − 출금 = 마감` 이 깨졌다(보통예금 +7.58억 중 매각대금 6.71억,
 *   USD −500,000 이 출금 칸에 없음). 담당자가 두 다리를 항목으로 따로 넣으면 USD 출금 항목이
 *   외화거래명세에 **한 번 더** 반영돼 FIFO 가 이중 소진됐다.
 *
 * ⭐ 해법: 자금일보 항목을 만들지 않는다. 보고대상일의 체결(fx_trade_fills)을 그대로 읽어
 *   **읽기 전용 연동 행**으로 입출금 집계·검증에만 더한다. 원장에는 아무것도 쓰지 않으므로
 *   이중 소진이 구조적으로 생기지 않고, 체결을 취소하면 연동 행도 저절로 사라진다.
 *
 * ⚠ 배포일(FX_SALE_LINK_FROM) 이전 체결은 연동하지 않는다 — 그 이전 일보는 담당자가 이미
 *   두 다리를 수동으로 넣었을 수 있어, 연동하면 매각이 두 번 잡힌다(사용자 결정 2026-11-30).
 */

/** 이 날짜(체결일) 이후 체결만 자금일보에 연동한다 */
export const FX_SALE_LINK_FROM = '2026-11-30'

/** 매각대금 입금 계좌 — 자금현황 운전자금 행 키와 같다 */
export type SaleKrwAccount = 'krw_demand' | 'krw_mmda'
export const SALE_KRW_ACCOUNTS: readonly SaleKrwAccount[] = ['krw_demand', 'krw_mmda']
export const SALE_KRW_ACCOUNT_LABEL: Readonly<Record<SaleKrwAccount, string>> = {
  krw_demand: '보통예금/CMA',
  krw_mmda: '증권예수금/MMDA',
}

export function isSaleKrwAccount(v: unknown): v is SaleKrwAccount {
  return v === 'krw_demand' || v === 'krw_mmda'
}

/** fx_trade_fills 행 중 연동에 필요한 부분 (krw_account 는 SQL 적용 전엔 없다) */
export interface SaleFillRow {
  id: string
  trade_id: string
  currency: string
  fill_date: string
  amount_fx: number
  completed_rate: number
  krw_account?: string | null
}

/** 자금일보 입출금 집계에 더할 가상 항목 */
export interface SaleLinkFlow {
  fillId: string
  direction: 'in' | 'out'
  /** 자금현황 행 키 (krw_demand / krw_mmda / fx_usd …) */
  account: string
  currency: string
  amount: number
  /** 원화 확정액. null = 외화 다리 → 보는 시점 시세로 환산(검증식과 같은 규칙) */
  amountKrw: number | null
}

/** 이 보고대상일(=체결일)에 연동할 체결만 고른다 */
export function linkedSaleFills<T extends SaleFillRow>(fills: readonly T[], txnDate: string | null): T[] {
  if (!txnDate || txnDate < FX_SALE_LINK_FROM) return []
  return fills.filter(f => f.fill_date === txnDate && Number(f.amount_fx) > 0 && Number(f.completed_rate) > 0)
}

/** 매각대금(원화) — 수량 × 체결환율, 원 단위 반올림 */
export function saleProceedsKRW(f: Pick<SaleFillRow, 'amount_fx' | 'completed_rate'>): number {
  return Math.round(Number(f.amount_fx) * Number(f.completed_rate))
}

/** 체결 1건 → 원화 입금 + 외화 출금 두 다리 */
export function saleLinkFlows(fills: readonly SaleFillRow[]): SaleLinkFlow[] {
  const out: SaleLinkFlow[] = []
  for (const f of fills) {
    const krw = saleProceedsKRW(f)
    const account = isSaleKrwAccount(f.krw_account) ? f.krw_account : 'krw_demand'
    out.push({ fillId: f.id, direction: 'in', account, currency: 'KRW', amount: krw, amountKrw: krw })
    out.push({
      fillId: f.id, direction: 'out', account: `fx_${f.currency.toLowerCase()}`,
      currency: f.currency, amount: Number(f.amount_fx), amountKrw: null,
    })
  }
  return out
}
