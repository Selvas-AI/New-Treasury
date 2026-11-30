import { describe, expect, it } from 'vitest'
import { FX_SALE_LINK_FROM, linkedSaleFills, saleLinkFlows, saleProceedsKRW, type SaleFillRow } from './fxSaleLink'

const fill = (o: Partial<SaleFillRow> = {}): SaleFillRow => ({
  id: 'f1', trade_id: 't1', currency: 'USD', fill_date: '2026-12-01',
  amount_fx: 500000, completed_rate: 1342.7, ...o,
})

describe('외화 매각 → 자금일보 연동', () => {
  it('매각대금 = 수량 × 체결환율 (실사례 500,000 @1,342.7 = 671,350,000)', () => {
    expect(saleProceedsKRW(fill())).toBe(671_350_000)
  })

  it('체결 1건은 원화 입금 + 외화 출금 두 다리가 된다', () => {
    const [i, o] = saleLinkFlows([fill()])
    expect(i).toMatchObject({ direction: 'in', account: 'krw_demand', currency: 'KRW', amount: 671_350_000, amountKrw: 671_350_000 })
    expect(o).toMatchObject({ direction: 'out', account: 'fx_usd', currency: 'USD', amount: 500000, amountKrw: null })
  })

  it('입금 계좌를 MMDA 로 지정하면 그 행에 붙는다', () => {
    expect(saleLinkFlows([fill({ krw_account: 'krw_mmda' })])[0].account).toBe('krw_mmda')
  })

  it('입금 계좌가 없거나(SQL 적용 전) 알 수 없는 값이면 보통예금', () => {
    expect(saleLinkFlows([fill({ krw_account: undefined })])[0].account).toBe('krw_demand')
    expect(saleLinkFlows([fill({ krw_account: 'zzz' })])[0].account).toBe('krw_demand')
  })

  it('보고대상일과 같은 체결일만 고른다', () => {
    const fs = [fill({ id: 'a' }), fill({ id: 'b', fill_date: '2026-12-02' })]
    expect(linkedSaleFills(fs, '2026-12-01').map(f => f.id)).toEqual(['a'])
  })

  it('[사용자 결정] 배포일 이전 체결은 연동하지 않는다 — 과거 수동 입력과 이중 계상 방지', () => {
    const before = '2026-11-27'
    expect(before < FX_SALE_LINK_FROM).toBe(true)
    expect(linkedSaleFills([fill({ fill_date: before })], before)).toEqual([])
    expect(linkedSaleFills([fill({ fill_date: FX_SALE_LINK_FROM })], FX_SALE_LINK_FROM)).toHaveLength(1)
  })
})
