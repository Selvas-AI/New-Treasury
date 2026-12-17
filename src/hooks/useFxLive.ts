/**
 * 실시간 환율(하나은행 고시회차) 폴링 훅 — **표시 전용**.
 *
 * ⚠ 판정·권고 금액은 useFx(서울외국환중개 09:00 매매기준율)만 쓴다.
 *   이 값을 evaluateRegime·주문 payload 에 넣지 말 것 — 장중 값이라 같은 날 판정이 흔들린다.
 *
 * 할당량 보호(세션17차 UrlFetch 폭주 사고):
 *  - 모듈 레벨 공유 캐시 + in-flight 중복 제거 → 여러 인스턴스가 있어도 분당 1건
 *  - 탭이 숨겨져 있으면 폴링하지 않는다
 *  - GAS 서킷브레이커(isGasBlocked) 차단 중이면 호출하지 않는다
 *  - 서버(GAS)도 60초 캐시를 둔다
 */
import { useEffect, useState } from 'react'
import { fetchLiveRates, isGasBlocked, type LiveFxResult } from './useGas'

const POLL_MS = 60_000

let shared: LiveFxResult | null = null
let sharedAt = 0
let inflight: Promise<LiveFxResult | null> | null = null

async function loadShared(): Promise<LiveFxResult | null> {
  if (shared && Date.now() - sharedAt < POLL_MS - 5_000) return shared
  if (isGasBlocked()) return shared
  if (!inflight) {
    inflight = fetchLiveRates()
      .then(r => { shared = r; sharedAt = Date.now(); return r })
      .catch(() => shared)            // 실패하면 직전 값을 유지(표시 전용이라 오류를 띄우지 않는다)
      .finally(() => { inflight = null })
  }
  return inflight
}

export function useFxLive(enabled = true) {
  const [data, setData] = useState<LiveFxResult | null>(shared)
  const [fetchedAt, setFetchedAt] = useState<number>(sharedAt)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    async function run() {
      if (document.hidden) return
      const r = await loadShared()
      if (cancelled || !r) return
      setData(r)
      setFetchedAt(sharedAt)
    }
    void run()
    const timer = window.setInterval(() => void run(), POLL_MS)
    const onVis = () => { if (!document.hidden) void run() }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [enabled])

  return { data, fetchedAt }
}
