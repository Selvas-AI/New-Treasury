import { describe, it, expect } from 'vitest'
import { officialRateTargetDate } from './useFx'

// 판정 환율 기준일 — 09:00 이전 = 전 영업일 고시, 이후 = 당일 고시, 휴일 = 직전 영업일
describe('officialRateTargetDate', () => {
  it('영업일 09:00 이전에는 전 영업일', () => {
    expect(officialRateTargetDate(new Date(2026, 11, 17, 8, 59))).toBe('2026-12-16')
  })
  it('영업일 09:00 부터는 당일', () => {
    expect(officialRateTargetDate(new Date(2026, 11, 17, 9, 0))).toBe('2026-12-17')
  })
  it('월요일 아침에는 직전 금요일', () => {
    expect(officialRateTargetDate(new Date(2026, 11, 14, 8, 0))).toBe('2026-12-11')
  })
  it('주말에는 시각과 무관하게 직전 금요일', () => {
    expect(officialRateTargetDate(new Date(2026, 11, 19, 15, 0))).toBe('2026-12-18')
  })
  it('공휴일(성탄절)에는 직전 영업일', () => {
    expect(officialRateTargetDate(new Date(2026, 11, 25, 10, 0))).toBe('2026-12-24')
  })
})
