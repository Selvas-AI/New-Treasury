import { useState, useCallback, useMemo, useEffect } from 'react'
import { fetchOfficialRates, fetchExchangeRates } from './useGas'
import { isBusinessDay, prevBizDay, snapToBizDay, todayStr } from '../lib/bizDay'
import type { FxRate, FxCode } from '../types'

// 모든 통화를 1단위 KRW 로 보관한다 (JPY 도 1엔당).
// Sidebar 등 "100엔 기준" 표시는 각 컴포넌트에서 rate × 100 처리
const FX_UNITS: Record<FxCode, number> = {
  USD: 1, EUR: 1, JPY: 1, GBP: 1, CNY: 1,
}

// ── ⭐ 판정 환율 = 서울외국환중개 매매기준율, 매일 09:00 확정 (2026-12-17) ──────────
//
// 배경(2026-12-16 실무 문의): 화면의 "실시간 환율"은 하나은행 고시가 아니라 해외 무료 API
// (open.er-api.com, 일 1회 갱신)였고, 그 갱신 시각(UTC 0시 = KST 9~10시)에 매도 권고 금액이
// 5.2억 → 8.4억으로 바뀌어 실무 혼선이 났다. 또 실시간 변동은 실무상 판단을 어렵게 한다는 의견.
//   → 회사 회계(분개·분기말 환산)와 **같은 원천**인 서울외국환중개 매매기준율을 쓴다.
//   → 09:00 이전 = 전 영업일 고시, 09:00 이후 = 당일 고시. 하루 동안 바뀌지 않는다.
//   → 그날 값을 한 번 받으면 다시 부르지 않는다(GAS 할당량 사고 이력 — 2026-07-01).
//
// ⚠⚠ [CRITICAL] 환율이 없으면 toKRW 가 0 을 돌려준다 = **외화가 합계에서 통째로 사라진다**
//   (2026-10-12 실사용 리포트). 그래서
//     ① localStorage 영속 — 마지막 공식 환율을 보관해 실패해도 환산을 유지
//     ② 참고 환율 폴백   — 공식 환율을 **한 번도** 받지 못했을 때만 해외 API 사용
//     ③ stale/reference  — 옛 값·비공식 값으로 계산 중이라는 사실을 화면이 숨기지 않게
//   금지: 조회 실패를 조용히 0 으로 때우지 말 것.
const LS_KEY = 'treasury_fx_rates'
const RETRY_MS = 2 * 60 * 1000   // 실패 후 재시도 간격 — 화면 여러 곳이 동시에 폭주하지 않게
const SWITCH_HOUR = 9            // 이 시각부터 당일 고시를 적용

/** official = 서울외국환중개 매매기준율 / reference = 비공식 참고 환율(폴백) */
export type FxSource = 'official' | 'reference'

let sharedRates: FxRate[] = []
let sharedAt = 0                       // 마지막 **성공** 시각 (epoch ms)
let sharedSource: FxSource | null = null
let sharedRateDate: string | null = null   // 실제 고시일 (휴일이면 직전 고시일)
let sharedForDate: string | null = null    // 어느 적용일을 위해 받은 값인가
let lastError: string | null = null
let lastFailAt = 0
let inflight: Promise<void> | null = null
const listeners = new Set<() => void>()

interface FxCachePayload {
  at: number; rates: FxRate[]
  source?: FxSource; rateDate?: string | null; forDate?: string | null
}

/**
 * 지금 적용해야 할 고시 기준일 — 09:00 이전이면 전 영업일, 이후면 당일.
 * 오늘이 휴일이면 직전 영업일.
 */
export function officialRateTargetDate(now: Date = new Date()): string {
  const p2 = (n: number) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`
  if (!isBusinessDay(today)) return snapToBizDay(today)
  return now.getHours() < SWITCH_HOUR ? prevBizDay(today) : today
}

function notify() { listeners.forEach(l => l()) }
function isFresh() {
  return sharedRates.length > 0 && sharedSource === 'official' && sharedForDate === officialRateTargetDate()
}

function persist() {
  try {
    const payload: FxCachePayload = {
      at: sharedAt, rates: sharedRates, source: sharedSource ?? undefined,
      rateDate: sharedRateDate, forDate: sharedForDate,
    }
    localStorage.setItem(LS_KEY, JSON.stringify(payload))
  } catch { /* quota·사생활 모드 — 메모리 캐시만으로 계속 동작 */ }
}

/** 마지막 성공 환율 복원 — 앱 시작 시 1회. 실패 상태로 시작해도 환산은 가능하게 한다. */
function restore() {
  try {
    const raw = localStorage.getItem(LS_KEY)
    if (!raw) return
    const p = JSON.parse(raw) as FxCachePayload
    if (!Array.isArray(p?.rates) || !p.rates.length || !p.at) return
    sharedRates = p.rates.filter(r => r && typeof r.rate === 'number' && r.rate > 0)
    sharedAt = p.at
    // 구버전 캐시(source 없음)는 해외 API 값이었다 → 참고 환율로 취급
    sharedSource = p.source === 'official' ? 'official' : 'reference'
    sharedRateDate = p.rateDate ?? null
    sharedForDate = p.forDate ?? null
  } catch { /* 손상된 값 무시 */ }
}
restore()

function toFxRates(json: Record<string, number>): FxRate[] {
  return (Object.keys(FX_UNITS) as FxCode[]).map(code => ({
    code, rate: json[code] ?? 0, unit: FX_UNITS[code],
  }))
}

/**
 * 실제 조회는 여기 한 곳에서만. 동시 요청은 같은 프로미스를 공유.
 * 공식 환율 → 실패 시 기존 캐시 유지(stale). 캐시가 전혀 없을 때만 참고 환율.
 */
function loadShared(force = false): Promise<void> {
  if (inflight) return inflight
  if (!force && lastFailAt && Date.now() - lastFailAt < RETRY_MS) {
    return Promise.reject(new Error(lastError ?? '환율 조회 실패 — 잠시 후 재시도'))
  }
  const forDate = officialRateTargetDate()
  inflight = (async () => {
    try {
      const { rates, date } = await fetchOfficialRates(forDate)
      const next = toFxRates(rates)
      if (!next.some(r => r.rate > 0)) throw new Error('공식 환율 응답에 유효한 값이 없습니다')
      sharedRates = next
      sharedAt = Date.now()
      sharedSource = 'official'
      sharedRateDate = date
      sharedForDate = forDate
      lastError = null
      lastFailAt = 0
      persist()
      notify()
      return
    } catch (e1) {
      lastFailAt = Date.now()
      const msg1 = e1 instanceof Error ? e1.message : String(e1)
      // ⚠ 캐시를 지우지 않는다 — 지우면 외화가 합계에서 사라진다.
      if (sharedRates.some(r => r.rate > 0)) {
        lastError = msg1
        notify()
        throw new Error(lastError, { cause: e1 })
      }
      // 한 번도 받은 적이 없다 → 참고 환율로라도 환산(비공식임을 화면에 표시)
      try {
        const json = await fetchExchangeRates()
        const next = toFxRates(json)
        if (!next.some(r => r.rate > 0)) throw new Error('참고 환율 응답에 유효한 값이 없습니다', { cause: e1 })
        sharedRates = next
        sharedAt = Date.now()
        sharedSource = 'reference'
        sharedRateDate = todayStr()
        sharedForDate = null
        lastError = msg1
        persist()
        notify()
      } catch (e2) {
        lastError = [msg1, e2 instanceof Error ? e2.message : String(e2)].join(' / ')
        notify()
        throw new Error(lastError, { cause: e2 })
      }
    }
  })().finally(() => { inflight = null })
  return inflight
}

export function useFx(): {
  rates: FxRate[]
  loading: boolean
  error: string | null
  /** force=true 면 실패 직후 재시도 간격을 무시한다(사용자의 '다시 조회' 버튼) */
  fetchRates: (force?: boolean) => Promise<void>
  /** amount(외화) → 원화 환산 */
  toKRW: (amount: number, code: FxCode) => number
  /** 마지막 **성공** 조회 시각 (epoch ms). null=한 번도 받지 못함 */
  ratesAt: number | null
  /** 적용 중인 환율의 고시일 (YYYY-MM-DD) */
  rateDate: string | null
  /** 지금 적용해야 할 고시가 아님(조회 실패로 이전 고시 사용 중 · 또는 참고 환율) */
  stale: boolean
  /** 환율이 아예 없어 외화가 0원으로 환산되는 상태 — 합계를 믿으면 안 된다 */
  unavailable: boolean
  source: FxSource | null
} {
  const [rates, setRates] = useState<FxRate[]>(sharedRates)
  const [tick, setTick]   = useState(0)   // 모듈 상태(stale·ratesAt) 변화 반영용
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 다른 인스턴스가 캐시를 갱신하면 이 인스턴스도 동기화
  useEffect(() => {
    const l = () => { setRates(sharedRates); setTick(t => t + 1) }
    listeners.add(l)
    if (rates !== sharedRates) setRates(sharedRates)  // 마운트 시 현재 캐시 반영
    return () => { listeners.delete(l) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const fetchRates = useCallback(async (force = false) => {
    // 오늘 적용분 공식 환율을 이미 받았으면 네트워크 호출 없음
    if (isFresh()) { setRates(sharedRates); return }
    setLoading(true)
    setError(null)
    try {
      await loadShared(force)
      setRates(sharedRates)
    } catch (e) {
      setError(e instanceof Error ? e.message : '환율 조회 실패')
    }
    setLoading(false)
  }, [])

  // ⚠️ [CRITICAL] toKRW·반환객체를 메모이즈하지 않으면 매 렌더마다 새 참조가 생성되어
  // 이를 의존하는 useMemo(investGroups 등)·useEffect(자동기재)가 무한 재실행 →
  // "Maximum update depth exceeded" 발생 (자금일보 페이지 무한 로딩 원인).
  //
  // ⚠ 환율이 없으면 0 을 돌려준다. 이건 "외화가 없다"가 아니라 "환산할 수 없다"는 뜻이다.
  //   호출부가 합계를 그대로 보여주면 외화가 사라진 것처럼 보이므로,
  //   아래 unavailable/stale 을 화면에 반드시 표시할 것(FxRateNotice).
  const toKRW = useCallback((amount: number, code: FxCode): number => {
    const fx = rates.find(r => r.code === code)
    if (!fx || !fx.rate) return 0
    return amount * (fx.rate / fx.unit)
  }, [rates])

  const hasRates = rates.some(r => r.rate > 0)
  return useMemo(
    () => ({
      rates, loading, error, fetchRates, toKRW,
      ratesAt: sharedAt || null,
      rateDate: sharedRateDate,
      stale: hasRates && (sharedSource !== 'official' || sharedForDate !== officialRateTargetDate()),
      unavailable: !hasRates,
      source: sharedSource,
    }),
    // tick — 모듈 레벨 상태(lastError·sharedAt)는 React 가 추적하지 못한다.
    // notify() 로 올라온 변화를 반영하려면 이 값이 deps 에 있어야 한다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rates, loading, error, fetchRates, toKRW, tick, hasRates],
  )
}
