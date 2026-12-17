import { describe, it, expect } from 'vitest'
import { computeTranslation, remainingAsOf, recentQuarterEnds } from './fxTranslation'
import { lastBizDayOfMonth } from './bizDay'
import type { FxLot } from './fxLots'

const lot = (id: string, accountType: FxLot['accountType'], acquiredDate: string, amt: number, rate: number,
  extra: Partial<FxLot> = {}): FxLot => ({
  id, company: 'C', currency: 'USD', acquiredDate, originalAmount: amt, remainingAmount: amt,
  acqRate: rate, accountType, annualInterestRate: 0, sourceType: 'manual', ...extra,
})

describe('remainingAsOf', () => {
  it('기준일 이후 처분은 되돌려 본다', () => {
    const l = lot('a', 'demand_deposit', '2026-01-10', 100, 1400)
    const cons = [{ lot_id: 'a', disposed_date: '2026-03-20', amount: 30 },
                  { lot_id: 'a', disposed_date: '2026-04-02', amount: 50 }]
    expect(remainingAsOf(l, cons, '2026-03-31')).toBe(70)
  })
  it('기준일 이후에 생긴 로트는 0', () => {
    expect(remainingAsOf(lot('b', 'mmda', '2026-04-05', 10, 1400), [], '2026-03-31')).toBe(0)
  })
  it('결산 재평가 소진은 기준일 당일분을 되돌려 본다(확정 후에도 같은 명세)', () => {
    const l = lot('c', 'mmda', '2025-06-01', 100, 1500)
    const cons = [{ lot_id: 'c', disposed_date: '2026-12-31', amount: 100, txn_type: 'revaluation' }]
    expect(remainingAsOf(l, cons, '2026-12-31')).toBe(100)
    expect(remainingAsOf(l, cons, '2027-03-31')).toBe(0)
  })
})

describe('computeTranslation', () => {
  it('계좌별로 묶고 환산손익 = 잔액 × (기말환율 − 장부환율)', () => {
    const lots = [
      lot('d1', 'demand_deposit', '2026-02-01', 100, 1300),
      lot('m1', 'mmda', '2025-11-01', 200, 1500),
      lot('t1', 'term_deposit', '2026-06-17', 50, 1450, { maturityDate: '2026-12-17' }),
    ]
    const r = computeTranslation(lots, {}, '2026-09-30', 1400)
    expect(r.accounts.map(a => a.accountType)).toEqual(['demand_deposit', 'mmda', 'term_deposit'])
    expect(r.accounts[0].pnlKRW).toBeCloseTo(100 * 100)
    expect(r.accounts[1].pnlKRW).toBeCloseTo(200 * -100)
    expect(r.pnlKRW).toBeCloseTo(10000 - 20000 - 2500)
    expect(r.amountFx).toBe(350)
  })
  it('결산 재평가 로트는 결산일 명세에 들어오지 않는다(다음 날 생성)', () => {
    const lots = [
      lot('old', 'mmda', '2025-11-01', 100, 1500, { remainingAmount: 0 }),
      lot('new', 'mmda', '2025-11-01', 100, 1435, { sourceType: 'revaluation', availableFrom: '2027-01-01' }),
    ]
    const cons = { old: [{ lot_id: 'old', disposed_date: '2026-12-31', amount: 100, txn_type: 'revaluation' }] }
    const ye = computeTranslation(lots, cons, '2026-12-31', 1435)
    expect(ye.amountFx).toBe(100)
    expect(ye.pnlKRW).toBeCloseTo(100 * -65)
    const q1 = computeTranslation(lots, cons, '2027-03-31', 1400)
    expect(q1.accounts[0].lots[0].bookRate).toBe(1435)   // 다음 해 분기 환산은 결산 환율 기준
  })
})

describe('결산월 기준일', () => {
  it('마지막 영업일 — 주말이면 직전 금요일', () => {
    expect(lastBizDayOfMonth(2026, 12)).toBe('2026-12-31')
    expect(lastBizDayOfMonth(2026, 5)).toBe('2026-05-29')
  })
  it('최근 분기말 목록', () => {
    expect(recentQuarterEnds('2026-12-17', 3)).toEqual([
      { year: 2026, month: 12 }, { year: 2026, month: 9 }, { year: 2026, month: 6 }])
  })
})
