/**
 * 외화환산 명세 + 연말 결산 확정 (2026-12-17)
 *
 * 회사 기준(회계 확인):
 *   · 적용 환율 = 결산월(3·6·9·12월) 마지막 영업일 서울외국환중개 매매기준율
 *   · 분기말(3·6·9월): 다음 분기 초 환입 → **조회 전용**. 원장 장부환율은 바꾸지 않는다.
 *   · 연말(12월): 환산액이 다음 연도 장부금액으로 확정 → 여기서 '연말 결산 확정'으로 원장 반영.
 *   · 대상: Treasury 가 관리하는 외화예금(보통예금·MMDA)·외화정기예금. 외화 채권·채무는 회계에서 처리.
 *
 * ⚠ 확정은 window.confirm 이 아니라 화면 안 확인 패널로 받는다(세션24차 크롬 대화상자 차단 사고).
 */
import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import type { FxLot } from '../../lib/fxLots'
import { ACCOUNT_TYPE_LABEL } from '../../lib/fxLots'
import { computeTranslation, recentQuarterEnds, type TranslationConsumption } from '../../lib/fxTranslation'
import { lastBizDayOfMonth, todayStr } from '../../lib/bizDay'
import { fetchOfficialRates } from '../../hooks/useGas'
import { restRpc, restSelect } from '../../lib/supabase'
import { fmtKRW, fmtRate } from '../../lib/format'

const CARD = 'rounded-xl border border-gray-200 bg-white p-4 shadow-sm dark:border-slate-700 dark:bg-slate-900'

interface RevaluationRow {
  id: string; eval_date: string; rate: number; rate_source: string | null
  lot_count: number; amount: number; revalue_pnl: number
  created_by: string | null; created_at: string; reversed_at: string | null; reversed_by: string | null
}

export function FxTranslationCard({
  company, currency, lots, consumptionsByLotId, canRevalue, userCode, onChanged,
}: {
  company: string
  currency: string
  lots: FxLot[]
  consumptionsByLotId: Record<string, TranslationConsumption[] | undefined>
  /** 연말 확정·원복 권한 (master/admin/결재권자) */
  canRevalue: boolean
  userCode: string
  onChanged: () => void
}) {
  const today = todayStr()
  const periods = useMemo(() => recentQuarterEnds(today, 6), [today])
  const defaultIdx = Math.max(0, periods.findIndex(p => lastBizDayOfMonth(p.year, p.month) <= today))
  const [idx, setIdx] = useState(defaultIdx)
  const period = periods[idx] ?? periods[0]
  const asOf = lastBizDayOfMonth(period.year, period.month)
  const isYearEnd = period.month === 12
  const arrived = asOf <= today

  // 결산 환율 — 서울외국환중개 고시값. 고시 전이거나 조회 실패면 직접 입력할 수 있다.
  const [officialRate, setOfficialRate] = useState<number | null>(null)
  const [rateNote, setRateNote] = useState<string>('')
  const [manualRate, setManualRate] = useState<string>('')
  useEffect(() => {
    let cancelled = false
    setOfficialRate(null); setManualRate(''); setRateNote('')
    if (!arrived) { setRateNote('결산 기준일이 아직 오지 않았습니다 — 고시 전입니다.'); return }
    setRateNote('서울외국환중개 고시 환율 조회 중…')
    void fetchOfficialRates(asOf).then(({ rates, date }) => {
      if (cancelled) return
      const r = rates[currency] ?? 0
      if (date !== asOf) { setRateNote(`${asOf} 고시가 없습니다(받은 값은 ${date} 고시) — 확인 후 직접 입력하세요.`); return }
      if (r > 0) { setOfficialRate(r); setRateNote(`서울외국환중개 ${asOf} 고시 매매기준율`) }
      else setRateNote(`${currency} 고시 환율이 없습니다 — 직접 입력하세요.`)
    }).catch(e => { if (!cancelled) setRateNote(`고시 환율 조회 실패: ${e instanceof Error ? e.message : String(e)} — 직접 입력할 수 있습니다.`) })
    return () => { cancelled = true }
  }, [asOf, currency, arrived])

  const manual = Number(manualRate.replace(/,/g, ''))
  const rate = manual > 0 ? manual : (officialRate ?? 0)
  const usingManual = manual > 0 && manual !== officialRate

  const result = useMemo(
    () => (rate > 0 ? computeTranslation(lots, consumptionsByLotId, asOf, rate) : null),
    [lots, consumptionsByLotId, asOf, rate])

  // 결산 재평가 이력
  const [revals, setRevals] = useState<RevaluationRow[]>([])
  const [revalError, setRevalError] = useState<string | null>(null)
  const loadRevals = useCallback(async () => {
    const { data, error } = await restSelect<RevaluationRow>('fx_lot_revaluations', {
      match: { company, currency }, order: 'eval_date.desc', limit: 50,
    })
    if (error) { setRevals([]); setRevalError(error.message); return }
    setRevalError(null); setRevals(data ?? [])
  }, [company, currency])
  useEffect(() => { void loadRevals() }, [loadRevals])

  const activeForDate = revals.find(r => r.eval_date === asOf && !r.reversed_at)
  const [openLots, setOpenLots] = useState<Record<string, boolean>>({})
  const [confirming, setConfirming] = useState(false)
  const [reverseTarget, setReverseTarget] = useState<RevaluationRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const runRevalue = async () => {
    if (!result || rate <= 0) return
    setBusy(true); setMsg(null)
    const { data, error } = await restRpc<{ lots: number; amount: number; revalue_pnl: number }>(
      'revalue_fx_lots_year_end', {
        p_company: company, p_currency: currency, p_eval_date: asOf, p_rate: rate,
        p_rate_source: usingManual ? `직접 입력 ${rate}` : `smbs.biz ${asOf} 매매기준율`,
        p_by: userCode,
      })
    setBusy(false); setConfirming(false)
    if (error) { setMsg({ ok: false, text: error.message }); return }
    // jsonb 반환 RPC 는 배열이 아니라 객체 하나가 온다(restRpc 타입은 배열)
    const r = (Array.isArray(data) ? data[0] : data) as { lots?: number; revalue_pnl?: number } | null
    setMsg({ ok: true, text: `연말 결산 확정 완료 — 로트 ${r?.lots ?? 0}건, 외화환산손익 ${fmtKRW(r?.revalue_pnl ?? 0)}` })
    await loadRevals(); onChanged()
  }
  const runReverse = async () => {
    if (!reverseTarget) return
    setBusy(true); setMsg(null)
    const { error } = await restRpc('reverse_fx_revaluation', { p_revaluation_id: reverseTarget.id, p_reversed_by: userCode })
    setBusy(false); setReverseTarget(null)
    if (error) { setMsg({ ok: false, text: error.message }); return }
    setMsg({ ok: true, text: '결산 재평가를 원복했습니다.' })
    await loadRevals(); onChanged()
  }

  const pnlCls = (v: number) => (v >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-500 dark:text-red-400')
  const signed = (v: number) => (Math.abs(v) < 0.5 ? '—' : `${v >= 0 ? '▲' : '▼'} ${fmtKRW(Math.abs(v))}`)

  return (
    <div className={CARD}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-semibold">외화환산 명세 <span className="text-xs font-normal text-gray-400">· 계좌별 · {currency}</span></div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            결산월 마지막 영업일 서울외국환중개 매매기준율 기준. 분기말(3·6·9월)은 다음 분기 초 환입되므로 <b>조회만</b> 하고,
            연말(12월)만 다음 해 기초 장부환율로 <b>확정</b>합니다. 대상: 외화예금·외화정기예금(외화 채권·채무는 회계 처리).
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {periods.map((p, i) => (
            <button key={`${p.year}-${p.month}`} type="button" onClick={() => setIdx(i)}
              className={`rounded px-2 py-1 text-xs ${i === idx ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 dark:bg-slate-800 dark:text-slate-300'}`}>
              {p.year}.{String(p.month).padStart(2, '0')}{p.month === 12 ? ' 연말' : ''}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <span>기준일 <b>{asOf}</b></span>
        <span>결산 환율 <b className="tabular-nums">{rate > 0 ? `${fmtRate(rate)}원` : '—'}</b></span>
        <span className="text-gray-500 dark:text-slate-400">{usingManual ? '직접 입력값 사용 중' : rateNote}</span>
        {arrived && (
          <label className="flex items-center gap-1 text-gray-500">
            직접 입력
            <input value={manualRate} onChange={e => setManualRate(e.target.value)} inputMode="decimal"
              placeholder={officialRate ? String(officialRate) : '환율'}
              className="w-24 rounded border border-gray-300 px-1.5 py-0.5 text-right tabular-nums dark:border-slate-600 dark:bg-slate-800" />
          </label>
        )}
      </div>

      {result && result.accounts.length > 0 ? (
        <table className="mt-3 w-full text-xs tabular-nums">
          <thead className="text-gray-500 dark:text-slate-400">
            <tr className="border-b border-gray-200 dark:border-slate-700">
              <th className="py-1.5 text-left font-medium">계좌</th>
              <th className="py-1.5 text-right font-medium">잔액({currency})</th>
              <th className="py-1.5 text-right font-medium">장부금액</th>
              <th className="py-1.5 text-right font-medium">평가금액</th>
              <th className="py-1.5 text-right font-medium">외화환산손익</th>
            </tr>
          </thead>
          <tbody className="text-gray-700 dark:text-slate-300">
            {result.accounts.map(a => (
              <Fragment key={a.accountType}>
                <tr className="cursor-pointer border-b border-gray-100 hover:bg-gray-50 dark:border-slate-800 dark:hover:bg-slate-800/50"
                  onClick={() => setOpenLots(o => ({ ...o, [a.accountType]: !o[a.accountType] }))}>
                  <td className="py-1.5 font-medium">{openLots[a.accountType] ? '▾' : '▸'} {ACCOUNT_TYPE_LABEL[a.accountType]} <span className="text-gray-400">({a.lots.length})</span></td>
                  <td className="py-1.5 text-right">{a.amountFx.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                  <td className="py-1.5 text-right">{fmtKRW(a.bookKRW)}</td>
                  <td className="py-1.5 text-right">{fmtKRW(a.evalKRW)}</td>
                  <td className={`py-1.5 text-right ${pnlCls(a.pnlKRW)}`}>{signed(a.pnlKRW)}</td>
                </tr>
                {openLots[a.accountType] && a.lots.map(l => (
                  <tr key={l.lotId} className="border-b border-gray-50 text-[11px] text-gray-500 dark:border-slate-800/60 dark:text-slate-400">
                    <td className="py-1 pl-5">취득 {l.acquiredDate} · 장부 {fmtRate(l.bookRate)}</td>
                    <td className="py-1 text-right">{l.amountFx.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                    <td className="py-1 text-right">{fmtKRW(l.bookKRW)}</td>
                    <td className="py-1 text-right">{fmtKRW(l.evalKRW)}</td>
                    <td className={`py-1 text-right ${pnlCls(l.pnlKRW)}`}>{signed(l.pnlKRW)}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
            <tr className="font-semibold">
              <td className="py-1.5">합계</td>
              <td className="py-1.5 text-right">{result.amountFx.toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
              <td className="py-1.5 text-right">{fmtKRW(result.bookKRW)}</td>
              <td className="py-1.5 text-right">{fmtKRW(result.evalKRW)}</td>
              <td className={`py-1.5 text-right ${pnlCls(result.pnlKRW)}`}>{signed(result.pnlKRW)}</td>
            </tr>
          </tbody>
        </table>
      ) : (
        <div className="mt-3 text-xs text-gray-400">{rate > 0 ? '기준일 잔액이 없습니다.' : '결산 환율이 있어야 명세를 계산합니다.'}</div>
      )}

      {/* 연말 확정 */}
      {isYearEnd && (
        <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50/60 p-3 text-xs dark:border-emerald-900/50 dark:bg-emerald-950/20">
          {activeForDate ? (
            <span className="text-emerald-800 dark:text-emerald-300">
              ✓ {asOf} 결산 확정됨 — 환율 {fmtRate(activeForDate.rate)} · 로트 {activeForDate.lot_count}건 ·
              외화환산손익 {fmtKRW(activeForDate.revalue_pnl)} ({activeForDate.created_by ?? ''}). 아래 이력에서 원복할 수 있습니다.
            </span>
          ) : !canRevalue ? (
            <span className="text-gray-600 dark:text-slate-300">연말 결산 확정은 결재 권한자(master·admin·결재권자)만 할 수 있습니다.</span>
          ) : !arrived ? (
            <span className="text-gray-600 dark:text-slate-300">결산 기준일({asOf}) 이후에 확정할 수 있습니다.</span>
          ) : !confirming ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-gray-700 dark:text-slate-300">
                결산일 거래를 모두 기록한 뒤, 새해 첫 처분 전에 확정하세요. 확정하면 위 잔액이 계좌별로 결산 환율 로트로 다시 잡혀
                다음 해 기초 장부환율이 됩니다.
              </span>
              <button type="button" disabled={!result || result.accounts.length === 0 || revalError != null}
                onClick={() => setConfirming(true)}
                className="ml-auto rounded bg-emerald-600 px-3 py-1 font-semibold text-white disabled:opacity-40">
                연말 결산 확정…
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="font-semibold text-emerald-900 dark:text-emerald-200">아래 내용으로 원장 장부환율을 확정합니다</div>
              <ul className="list-disc pl-5 text-gray-700 dark:text-slate-300">
                <li>기준일 {asOf} · 결산 환율 {fmtRate(rate)}원 {usingManual ? '(직접 입력)' : '(서울외국환중개 고시)'}</li>
                <li>대상 {result?.accounts.reduce((s, a) => s + a.lots.length, 0)}개 로트 · {result?.amountFx.toLocaleString(undefined, { maximumFractionDigits: 2 })} {currency}</li>
                <li>외화환산손익 {signed(result?.pnlKRW ?? 0)} — 처분손익·분기 손실 한도와 섞이지 않습니다</li>
                <li>계좌·계좌 안 FIFO 순서·정기예금 만기·금리·이자 기산일은 그대로 유지됩니다</li>
                <li>결산일 이후 날짜의 처분이 있으면 서버가 거부합니다</li>
              </ul>
              <div className="flex gap-2">
                <button type="button" disabled={busy} onClick={() => void runRevalue()}
                  className="rounded bg-emerald-600 px-3 py-1 font-semibold text-white disabled:opacity-40">
                  {busy ? '처리 중…' : '확정 실행'}
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirming(false)}
                  className="rounded border border-gray-300 px-3 py-1 dark:border-slate-600">취소</button>
              </div>
            </div>
          )}
        </div>
      )}

      {msg && <div className={`mt-2 text-xs ${msg.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>{msg.text}</div>}

      {/* 결산 재평가 이력 */}
      <div className="mt-3">
        <div className="text-xs font-semibold text-gray-600 dark:text-slate-300">결산 재평가 이력</div>
        {revalError ? (
          <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
            {revalError.includes('does not exist') || revalError.includes('schema cache')
              ? 'docs/db/fx_year_end_revaluation.sql 적용 전입니다 — 명세 조회는 되지만 연말 확정은 실행 후 가능합니다.'
              : revalError}
          </div>
        ) : revals.length === 0 ? (
          <div className="mt-1 text-[11px] text-gray-400">아직 결산 재평가 이력이 없습니다.</div>
        ) : (
          <table className="mt-1 w-full text-[11px] tabular-nums text-gray-600 dark:text-slate-300">
            <tbody>
              {revals.map(r => (
                <tr key={r.id} className="border-b border-gray-100 dark:border-slate-800">
                  <td className="py-1">{r.eval_date}</td>
                  <td className="py-1 text-right">@{fmtRate(r.rate)}</td>
                  <td className="py-1 text-right">{r.lot_count}건 · {Number(r.amount).toLocaleString(undefined, { maximumFractionDigits: 2 })}</td>
                  <td className={`py-1 text-right ${pnlCls(r.revalue_pnl)}`}>{signed(r.revalue_pnl)}</td>
                  <td className="py-1 pl-2">{r.reversed_at ? <span className="text-gray-400">원복됨({r.reversed_by ?? ''})</span> : (r.created_by ?? '')}</td>
                  <td className="py-1 text-right">
                    {!r.reversed_at && canRevalue && (
                      reverseTarget?.id === r.id ? (
                        <span className="flex justify-end gap-1">
                          <button type="button" disabled={busy} onClick={() => void runReverse()}
                            className="rounded bg-red-600 px-2 py-0.5 text-white disabled:opacity-40">원복 실행</button>
                          <button type="button" onClick={() => setReverseTarget(null)}
                            className="rounded border border-gray-300 px-2 py-0.5 dark:border-slate-600">취소</button>
                        </span>
                      ) : (
                        <button type="button" onClick={() => setReverseTarget(r)}
                          className="rounded border border-gray-300 px-2 py-0.5 hover:bg-gray-50 dark:border-slate-600 dark:hover:bg-slate-800"
                          title="재평가로 생긴 로트가 하나도 소진되지 않았을 때만 원복됩니다">원복</button>
                      )
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
