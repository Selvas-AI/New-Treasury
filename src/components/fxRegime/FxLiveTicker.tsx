/**
 * FX 리짐 전략 헤더의 실시간 환율 띠(통화 탭 바로 아래) — **표시 전용**.
 * TopBar 주가 티커와 같은 마퀴(stock-ticker-track) 패턴. 판정·금액은 09:00 매매기준율 기준이다.
 */
import { useFxLive } from '../../hooks/useFxLive'

function hhmm(iso: string | null, fallbackMs: number): string {
  const d = iso ? new Date(iso) : fallbackMs ? new Date(fallbackMs) : null
  if (!d || isNaN(d.getTime())) return ''
  return d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Seoul' })
}

export function FxLiveTicker({ selected }: { selected?: string }) {
  const { data, fetchedAt } = useFxLive()
  const rates = data?.rates ?? []
  const time = hhmm(data?.tradedAt ?? null, fetchedAt)
  const title =
    `실시간 환율 — ${data?.source || '하나은행 고시회차'}${time ? ` ${time} 기준` : ''}\n` +
    '참고용 표시입니다. 리짐 판정·권고 금액은 서울외국환중개 09:00 매매기준율(하루 고정)로 계산합니다.'

  return (
    <div className="flex w-full flex-col items-end gap-0.5 sm:w-[30rem]" title={title}>
    <div className="flex w-full items-center gap-2">
      <span className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-semibold text-gray-500 dark:bg-slate-800 dark:text-slate-400">
        실시간{time ? ` ${time}` : ''}
      </span>
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-4 bg-gradient-to-r from-white to-transparent dark:from-slate-900" />
        <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-4 bg-gradient-to-l from-white to-transparent dark:from-slate-900" />
        {rates.length === 0 ? (
          <span className="text-xs text-gray-400 dark:text-slate-500">실시간 환율 불러오는 중…</span>
        ) : (
          <div className="stock-ticker-track">
            {[0, 1, 2, 3].map(pass => (
              <span key={pass} className="flex items-center px-3">
                {rates.map((r, idx) => {
                  const up = r.change > 0, dn = r.change < 0
                  const col = up ? 'text-red-500' : dn ? 'text-blue-500' : 'text-gray-400 dark:text-slate-500'
                  const mark = up ? '▲' : dn ? '▼' : '–'
                  const on = r.code === selected
                  return (
                    <span key={`${pass}-${r.code}`} className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                      {idx > 0 && <span className="mx-1.5 text-gray-300 dark:text-slate-600">·</span>}
                      <span className={`text-xs ${on ? 'font-bold text-blue-600 dark:text-sky-300' : 'text-gray-500 dark:text-slate-300'}`}>
                        {r.code}{r.per100 ? '(100)' : ''}
                      </span>
                      <span className="text-xs font-semibold tabular-nums text-gray-800 dark:text-slate-100">
                        {r.price.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </span>
                      <span className={`text-xs font-medium tabular-nums ${col}`}>
                        {mark}{Math.abs(r.change).toFixed(2)} ({Math.abs(r.changeRate).toFixed(2)}%)
                      </span>
                    </span>
                  )
                })}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
      <p className="text-[10px] text-gray-400 dark:text-slate-500">
        출처: {data?.source || '하나은행 고시회차(네이버 금융)'}{time ? ` · ${time}` : ''} · 참고용 — 판정·금액은 09:00 서울외국환중개 매매기준율
      </p>
    </div>
  )
}
