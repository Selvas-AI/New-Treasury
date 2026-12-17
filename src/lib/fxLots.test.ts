import { describe, expect, it } from 'vitest'
import {
  consumeFifoLots, previewFifoConsumption, weightedBookRate, fifoAcqRate, saleFifoAcqRate,
  isLotAvailable, availableAmount, parseAccountPriority,
  expectedTermInterestFx, interestStartDate, type FxLot,
} from './fxLots'

const lot = (over: Partial<FxLot>): FxLot => ({
  id: 'x', company: '메디아나', currency: 'USD', acquiredDate: '2026-01-01',
  originalAmount: 100, remainingAmount: 100, acqRate: 1400,
  accountType: 'demand_deposit', annualInterestRate: 0, sourceType: 'opening', ...over,
})

const lots: FxLot[] = [
  { id: 'old', company: '메디아나', currency: 'USD', acquiredDate: '2026-01-01', originalAmount: 100,
    remainingAmount: 100, acqRate: 1500, accountType: 'demand_deposit', annualInterestRate: 0, sourceType: 'opening' },
  { id: 'new', company: '메디아나', currency: 'USD', acquiredDate: '2026-02-01', originalAmount: 100,
    remainingAmount: 100, acqRate: 1300, accountType: 'demand_deposit', annualInterestRate: 0, sourceType: 'manual' },
]

describe('계좌 유형별 환전 가능성', () => {
  // ⚠ 과거 구현은 'demand_deposit' 만 허용하는 화이트리스트였다.
  //   그래서 mmda 가 추가됐을 때 조용히 잠긴 것으로 취급돼 환전 가능액이 과소 계산됐다.
  it('보통예금은 항상 환전 가능', () => {
    expect(isLotAvailable(lot({ accountType: 'demand_deposit' }), '2026-08-12')).toBe(true)
  })
  it('mmda 는 만기가 없어도 환전 가능 (수시입출식)', () => {
    expect(isLotAvailable(lot({ accountType: 'mmda', maturityDate: null }), '2026-08-12')).toBe(true)
  })
  it('정기예금은 만기 전 잠김 / 만기일부터 가능', () => {
    const td = lot({ accountType: 'term_deposit', maturityDate: '2026-09-11' })
    expect(isLotAvailable(td, '2026-09-10')).toBe(false)
    expect(isLotAvailable(td, '2026-09-11')).toBe(true)   // 만기일 당일 포함
    expect(isLotAvailable(td, '2026-09-12')).toBe(true)
  })
  it('만기 전 정기예금은 환전 가능액과 FIFO 후보에서 빠진다', () => {
    const mixed = [
      lot({ id: 'dd', accountType: 'demand_deposit', remainingAmount: 100 }),
      lot({ id: 'mm', accountType: 'mmda', remainingAmount: 200, annualInterestRate: 3 }),
      lot({ id: 'td', accountType: 'term_deposit', remainingAmount: 6000, maturityDate: '2026-09-17' }),
    ]
    expect(availableAmount(mixed, '2026-08-12')).toBe(300)      // 정기예금 6000 제외
    expect(availableAmount(mixed, '2026-09-17')).toBe(6300)     // 만기 후 포함
    const rows = previewFifoConsumption(mixed, 6300, 1500, '2026-08-12')
    expect(rows.map(r => r.lotId)).toEqual(['dd', 'mm'])         // td 는 후보에서 제외
  })
})

describe('fxLots FIFO', () => {
  it('오래된 로트부터 소진한다', () => {
    const rows = previewFifoConsumption(lots, 150, 1400)
    expect(rows.map(row => [row.lotId, row.amount])).toEqual([['old', 100], ['new', 50]])
  })

  it('실현손익과 잔존 장부환율을 계산한다', () => {
    const result = consumeFifoLots(lots, 100, 1400)
    expect(result.realizedPnlKRW).toBe(-10_000)
    expect(weightedBookRate(result.nextLots)).toBe(1300)
    expect(lots[0].remainingAmount).toBe(100)
  })

  it('정기예금은 만기일 전에는 FIFO 소진하지 않고 만기일부터 소진한다', () => {
    const term: FxLot = { ...lots[0], id: 'term', accountType: 'term_deposit',
      annualInterestRate: 3.5, maturityDate: '2026-09-11' }
    expect(previewFifoConsumption([term, lots[1]], 100, 1400, '2026-09-10')[0].lotId).toBe('new')
    expect(previewFifoConsumption([term, lots[1]], 100, 1400, '2026-09-11')[0].lotId).toBe('term')
  })
})

describe('계좌유형 소진 우선순위 (세션26차 11일차)', () => {
  // ⚠ 이건 원가흐름 가정의 변경이다 — 순서가 바뀌면 실현손익이 달라진다.
  //   서버 RPC(fx_fifo_account_rank)와 반드시 같은 규칙이어야 한다.
  const mixed: FxLot[] = [
    lot({ id: 'mmda-old',   accountType: 'mmda',           acquiredDate: '2026-01-01', acqRate: 1500 }),
    lot({ id: 'demand-new', accountType: 'demand_deposit', acquiredDate: '2026-02-01', acqRate: 1300 }),
  ]

  it('미설정이면 취득일 순 — 현행 동작 유지', () => {
    expect(parseAccountPriority(null)).toEqual({})
    expect(previewFifoConsumption(mixed, 100, 1400)[0].lotId).toBe('mmda-old')
    expect(previewFifoConsumption(mixed, 100, 1400, '9999-12-31', parseAccountPriority(''))[0].lotId).toBe('mmda-old')
  })

  it('보통예금 우선이면 취득일이 늦어도 보통예금부터 소진', () => {
    const p = parseAccountPriority('demand_deposit,mmda')
    expect(p).toEqual({ demand_deposit: 1, mmda: 2 })
    expect(previewFifoConsumption(mixed, 100, 1400, '9999-12-31', p)[0].lotId).toBe('demand-new')
  })

  it('MMDA 우선이면 MMDA부터 소진', () => {
    const p = parseAccountPriority('mmda,demand_deposit')
    expect(previewFifoConsumption(mixed, 100, 1400, '9999-12-31', p)[0].lotId).toBe('mmda-old')
  })

  it('우선순위에 따라 실현손익이 달라진다 (정책 변경의 실질)', () => {
    const demandFirst = consumeFifoLots(mixed, 100, 1400, '9999-12-31', parseAccountPriority('demand_deposit,mmda'))
    const mmdaFirst   = consumeFifoLots(mixed, 100, 1400, '9999-12-31', parseAccountPriority('mmda,demand_deposit'))
    expect(demandFirst.realizedPnlKRW).toBe(100 * (1400 - 1300))   // +10,000
    expect(mmdaFirst.realizedPnlKRW).toBe(100 * (1400 - 1500))     // -10,000
  })

  it('우선순위와 무관하게 정기예금은 만기 전 제외', () => {
    const term = lot({ id: 'term', accountType: 'term_deposit', acquiredDate: '2025-12-01',
      acqRate: 1200, maturityDate: '2026-09-11' })
    const p = parseAccountPriority('term_deposit,demand_deposit,mmda')
    const rows = previewFifoConsumption([term, ...mixed], 100, 1400, '2026-08-20', p)
    expect(rows[0].lotId).not.toBe('term')
  })

  it('목록에 없는 유형은 뒤로 밀린다', () => {
    const p = parseAccountPriority('demand_deposit')
    expect(previewFifoConsumption(mixed, 100, 1400, '9999-12-31', p)[0].lotId).toBe('demand-new')
  })
})

describe('정기예금 예상 만기이자 (2026-09-18 실사고)', () => {
  const td = (over: Partial<FxLot>): FxLot => lot({
    accountType: 'term_deposit', annualInterestRate: 4,
    acquiredDate: '2026-06-17', maturityDate: '2026-12-17',
    originalAmount: 5_000_000, remainingAmount: 5_000_000, ...over,
  })

  it('소진 완료된 정기예금은 예상이자에 잡히지 않는다', () => {
    // ⚠ 과거엔 originalAmount 를 써서, 이미 해지된 예금까지 '앞으로 받을 이자'에 들어갔다.
    expect(expectedTermInterestFx(td({ remainingAmount: 0 }))).toBe(0)
  })

  it('중도해지로 일부만 남으면 남은 원금 기준으로 계산한다', () => {
    const full = expectedTermInterestFx(td({}))
    const half = expectedTermInterestFx(td({ remainingAmount: 2_500_000 }))
    expect(half).toBeCloseTo(full / 2, 6)
  })

  it('대체 로트는 승계된 취득일이 아니라 대체 실행일부터 계산한다', () => {
    // 06-17 취득 승계 / 09-17 재예치 / 만기 12-17 → 183일이 아니라 91일이어야 한다
    const l = td({ transferId: 't1' })
    const map = new Map([['t1', '2026-09-17']])
    expect(interestStartDate(l, map)).toBe('2026-09-17')
    const days = (Date.parse('2026-12-17') - Date.parse('2026-09-17')) / 86400000
    expect(expectedTermInterestFx(l, map)).toBeCloseTo(5_000_000 * 0.04 * days / 365, 6)
    // 맵이 없으면 취득일로 폴백한다(대체 이력 조회 실패 시에도 화면은 살아 있어야 한다)
    expect(interestStartDate(l)).toBe('2026-06-17')
  })

  it('대체가 아닌 로트는 취득일이 곧 예치 시작일이다', () => {
    const l = td({ transferId: null })
    expect(interestStartDate(l, new Map([['t1', '2026-09-17']]))).toBe('2026-06-17')
  })

  it('정기예금이 아니거나 만기·이율이 없으면 0', () => {
    expect(expectedTermInterestFx(td({ accountType: 'mmda' }))).toBe(0)
    expect(expectedTermInterestFx(td({ maturityDate: null }))).toBe(0)
    expect(expectedTermInterestFx(td({ annualInterestRate: 0 }))).toBe(0)
  })
})


// ── 처분일 이전에 장부에 있던 로트만 소진 (2026-11-25 전수조사 F-04) ─────────
// 소급 체결(체결일을 과거로 입력)이 처분일 **이후에** 들어온 로트까지 소진하던 문제.
// 서버 RPC 의 `available_from <= 처분일` 과 같은 규칙이어야 미리보기와 실제 소진이 일치한다.
describe('시점 무결성 — 처분일 이후에 생긴 로트는 소진하지 않는다', () => {
  it('취득일이 처분일보다 늦은 로트는 환전 가능하지 않다', () => {
    expect(isLotAvailable(lot({ acquiredDate: '2026-08-19' }), '2026-08-18')).toBe(false)
    expect(isLotAvailable(lot({ acquiredDate: '2026-08-18' }), '2026-08-18')).toBe(true)   // 당일 포함
  })

  it('대체 로트는 승계한 취득일이 아니라 **대체일**을 기준으로 본다', () => {
    // 1월에 취득한 원본을 8월 20일에 MMDA 로 대체 → 승계 취득일 01-01, 생성일 08-20
    const moved = lot({ acquiredDate: '2026-01-01', availableFrom: '2026-08-20', accountType: 'mmda' })
    expect(isLotAvailable(moved, '2026-08-19')).toBe(false)
    expect(isLotAvailable(moved, '2026-08-20')).toBe(true)
  })

  it('소급 체결 미리보기는 그 날짜 이후에 들어온 로트를 건너뛴다', () => {
    const book = [
      lot({ id: 'a', acquiredDate: '2026-08-01', remainingAmount: 100, acqRate: 1400 }),
      lot({ id: 'b', acquiredDate: '2026-08-19', remainingAmount: 100, acqRate: 1300 }),
    ]
    const rows = previewFifoConsumption(book, 150, 1450, '2026-08-18')
    expect(rows.map(r => r.lotId)).toEqual(['a'])       // b 는 8/19 에 생겨 8/18 체결에 쓸 수 없다
    expect(rows.reduce((s, r) => s + r.amount, 0)).toBe(100)   // 부족분 50 은 서버가 오류로 막는다
  })

  it('환전 가능액도 같은 규칙 — 미래 날짜로 등록된 유입은 오늘 가능액에 들어가지 않는다', () => {
    const book = [lot({ remainingAmount: 100 }), lot({ id: 'f', acquiredDate: '2099-01-01', remainingAmount: 50 })]
    expect(availableAmount(book, '2026-11-25')).toBe(100)
  })
})

describe('fifoAcqRate — 매각 지시 취득환율 (2026-12-11 리포트)', () => {
  // 실사례 구조: 보통예금은 1,32x 원대, 만기 전 정기예금은 1,5xx 원대.
  // 보유 전체 평균은 정기예금까지 섞여 1,450 근처로 고정돼 보였다.
  const pool: FxLot[] = [
    lot({ id: 'dd1', acquiredDate: '2026-10-01', remainingAmount: 300, acqRate: 1320 }),
    lot({ id: 'dd2', acquiredDate: '2026-11-01', remainingAmount: 300, acqRate: 1330 }),
    lot({ id: 'td', acquiredDate: '2026-03-01', remainingAmount: 1000, acqRate: 1513.5,
      accountType: 'term_deposit', maturityDate: '2027-03-01' }),
  ]

  it('만기 전 정기예금을 섞지 않고 이번에 소진될 로트만 평균낸다', () => {
    expect(weightedBookRate(pool)!).toBeGreaterThan(1440)   // 전체 평균은 정기예금에 끌려 올라간다
    expect(fifoAcqRate(pool, 300, '2026-12-11')!.rate).toBeCloseTo(1320, 6)
    expect(fifoAcqRate(pool, 400, '2026-12-11')!.rate).toBeCloseTo((300 * 1320 + 100 * 1330) / 400, 6)
  })

  it('앞선 대기 지시 수량만큼 건너뛴 구간을 평균낸다', () => {
    expect(fifoAcqRate(pool, 100, '2026-12-11', undefined, 300)!.rate).toBeCloseTo(1330, 6)
    expect(fifoAcqRate(pool, 200, '2026-12-11', undefined, 200)!.rate).toBeCloseTo(1325, 6)
  })

  it('환전 가능 재고를 넘으면 덮인 부분만, 하나도 없으면 null', () => {
    expect(fifoAcqRate(pool, 1000, '2026-12-11')!.covered).toBe(600)
    expect(fifoAcqRate(pool, 100, '2026-12-11', undefined, 600)).toBeNull()
    expect(fifoAcqRate([], 100)).toBeNull()
  })
})

describe('saleFifoAcqRate — 계좌별 FIFO, 기본 출금 계좌 보통예금 (2026-12-17)', () => {
  const pool: FxLot[] = [
    lot({ id: 'mm-old', acquiredDate: '2025-01-01', remainingAmount: 500, acqRate: 1450, accountType: 'mmda' }),
    lot({ id: 'dd1', acquiredDate: '2026-10-01', remainingAmount: 300, acqRate: 1320 }),
  ]

  it('MMDA 고원가 로트가 더 오래돼도 보통예금 안에서만 FIFO 한다', () => {
    const r = saleFifoAcqRate(pool, 200, '2026-12-17')!
    expect(r.rate).toBeCloseTo(1320, 6)
    expect(r.account).toBe('demand_deposit')
  })

  it('보통예금 재고가 전혀 없으면 전체 로트로 폴백한다', () => {
    const r = saleFifoAcqRate(pool.filter(l => l.accountType === 'mmda'), 100, '2026-12-17')!
    expect(r.rate).toBeCloseTo(1450, 6)
    expect(r.account).toBeNull()
  })
})
