import { describe, expect, it } from 'vitest'
import { planBandReset, bizDaysAfter, type BandResetInput } from './fxBandReset'
import type { FxLot } from './fxLots'

const lot = (over: Partial<FxLot>): FxLot => ({
  id: 'x', company: 'Company A', currency: 'USD', acquiredDate: '2026-01-01',
  originalAmount: 100, remainingAmount: 100, acqRate: 1400,
  accountType: 'demand_deposit', annualInterestRate: 0, sourceType: 'opening', ...over,
})

// 총자금 100억, USD 단일 바구니. 판정 환율 1,350
const D = 10_000_000_000
const base = (over: Partial<BandResetInput> = {}): BandResetInput => ({
  currentRatio: 0.31, minRatio: 0.25, maxRatio: 0.30, denominatorKRW: D,
  basket: { USD: { nativeAmount: 3_100_000_000 / 1350, krwAmount: 3_100_000_000 } },
  currencies: { USD: { rate: 1350, fifoLots: [
    lot({ id: 'dd-cheap', acquiredDate: '2026-02-01', remainingAmount: 200_000, acqRate: 1320 }),
    lot({ id: 'dd-dear',  acquiredDate: '2026-03-01', remainingAmount: 2_000_000, acqRate: 1500 }),
    lot({ id: 'mm-old',   acquiredDate: '2025-01-01', remainingAmount: 1_000_000, acqRate: 1300, accountType: 'mmda' }),
  ] } },
  since: null, today: '2026-12-17', waitDays: 20, stepPct: 1,
  lastSellOrderDate: null, lossRemainingKRW: null, ...over,
})

describe('planBandReset — 상한 초과 시 하한까지 (2026-12-17)', () => {
  it('상한을 넘으면 오늘을 시작일로 잡고, 유리한 보통예금 로트만 손실 없이 판다', () => {
    const p = planBandReset(base())
    expect(p.nextSince).toBe('2026-12-17')
    expect(p.obligationKRW).toBeCloseTo(0.01 * D, 0)
    expect(p.discretionaryKRW).toBeCloseTo(0.05 * D, 0)
    expect(p.phase).toBe('favorable')
    // 장부 1,320 로트(20만불)까지만 — 1,500 로트에서 멈춘다. MMDA(1,300)는 매각 계좌가 아니라 제외
    expect(p.rows[0].nativeAmount).toBeCloseTo(200_000, 6)
    expect(p.execKRW).toBeCloseTo(200_000 * 1350, 0)
  })

  it('유리한 로트가 없으면 대기한다', () => {
    const p = planBandReset(base({ currencies: { USD: { rate: 1350, fifoLots: [
      lot({ id: 'dd-dear', remainingAmount: 2_000_000, acqRate: 1500 })] } } }))
    expect(p.phase).toBe('waiting')
    expect(p.execKRW).toBe(0)
  })

  it('상한 아래로 내려와도 하한 전까지는 리셋 상태가 유지된다(히스테리시스)', () => {
    const p = planBandReset(base({ currentRatio: 0.28, since: '2026-12-10' }))
    expect(p.nextSince).toBe('2026-12-10')
    expect(p.obligationKRW).toBe(0)
    expect(p.discretionaryKRW).toBeCloseTo(0.03 * D, 0)
  })

  it('하한에 닿으면 종료하고 시작일을 지운다', () => {
    const p = planBandReset(base({ currentRatio: 0.2502, since: '2026-12-10' }))
    expect(p.phase).toBe('off')
    expect(p.nextSince).toBeNull()
  })

  it('리셋 상태가 아니고 상한 이내면 아무것도 하지 않는다', () => {
    const p = planBandReset(base({ currentRatio: 0.28 }))
    expect(p.phase).toBe('off')
    expect(p.nextSince).toBeNull()
  })

  it('대기 기간이 지나면 환율과 무관하게 주 1%p 분할 매각', () => {
    const p = planBandReset(base({ currentRatio: 0.29, since: '2026-11-01',
      currencies: { USD: { rate: 1350, fifoLots: [lot({ id: 'dd-dear', remainingAmount: 2_000_000, acqRate: 1500 })] } } }))
    expect(p.phase).toBe('mechanical')
    expect(p.execKRW).toBeCloseTo(0.01 * D, -2)
  })

  it('이번 주에 이미 매각 지시가 있었으면 분할 매각을 다시 내지 않는다', () => {
    const p = planBandReset(base({ currentRatio: 0.29, since: '2026-11-01', lastSellOrderDate: '2026-12-15',
      currencies: { USD: { rate: 1350, fifoLots: [lot({ id: 'dd-dear', remainingAmount: 2_000_000, acqRate: 1500 })] } } }))
    expect(p.phase).toBe('mechanical_done')
    expect(p.execKRW).toBe(0)
  })

  it('분할 매각은 분기 손실 한도 안으로 줄인다', () => {
    const p = planBandReset(base({ currentRatio: 0.29, since: '2026-11-01', lossRemainingKRW: 5_000_000,
      currencies: { USD: { rate: 1350, fifoLots: [lot({ id: 'dd-dear', remainingAmount: 2_000_000, acqRate: 1500 })] } } }))
    expect(p.cappedByLoss).toBe(true)
    // 1%p = 1억원 ≈ 74,074불(손실 약 1,111만원) → 한도 500만원이면 약 33,333불
    expect(p.rows[0].nativeAmount!).toBeLessThanOrEqual(5_000_000 / 150 + 1)
    expect(p.rows[0].nativeAmount!).toBeGreaterThan(5_000_000 / 150 - 10)
  })

  it('밴드가 없으면 저장값을 건드리지 않는다', () => {
    const p = planBandReset(base({ minRatio: null, since: '2026-12-01' }))
    expect(p.phase).toBe('off')
    expect(p.nextSince).toBe('2026-12-01')
  })
})

describe('bizDaysAfter — 주말 시작일에도 끝난다', () => {
  it('토요일 시작 → 다음 주 월요일까지 1영업일', () => {
    expect(bizDaysAfter('2026-12-19', '2026-12-21')).toBe(1)
    expect(bizDaysAfter('2026-12-19', '2026-12-20')).toBe(0)
    expect(bizDaysAfter('2026-12-17', '2026-12-17')).toBe(0)
    expect(bizDaysAfter('2026-12-14', '2026-12-18')).toBe(4)
  })
})
