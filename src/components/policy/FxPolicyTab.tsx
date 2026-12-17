import { useState, useEffect, useMemo, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../../hooks/useAuth'
import { usePolicyDashboard } from '../../hooks/usePolicyDashboard'
import { useFx } from '../../hooks/useFx'
import { usePolicyParams } from '../../hooks/usePolicyParams'
import { fetchFxStdDev } from '../../hooks/useGas'
import { fmtKRW, fmtNumber } from '../../lib/format'
import { computeFxBandExceed, buildThresholdOrderPayload } from '../../lib/fxBandExceed'
import FxBandExceedCard from '../fx/FxBandExceedCard'
import { useFxLots } from '../../hooks/useFxLots'
import { restInsert } from '../../lib/supabase'
import { generateUUID } from '../../lib/format'
import { NumInput } from '../common/NumInput'
import FxRegimeMonitorCard from './FxRegimeMonitorCard'
import { REGIME_CURRENCIES } from '../../lib/fxRegimeInputs'
import { orderTypeLabel } from '../../lib/fxOrderType'
import FxRegimeStandardTab from './FxRegimeStandardTab'
import { useFxTradeHistory } from '../../hooks/useFxTradeHistory'
import { useToast } from '../../contexts/ToastProvider'
import { addBizDays, bizDaysBetween, todayStr } from '../../lib/bizDay'
import { saleFifoAcqRate, parseAccountPriority } from '../../lib/fxLots'
import type { Company, FxCode, FxTradeRecord } from '../../types'

// 4개 통화 (ECOS 지원 통화만 — CNY 제외)
const FX_CURRENCIES = [
  { code: 'USD' as FxCode, name: '미국 달러',   color: '#2563EB', stdKey: 'fx_std_usd', wgtKey: 'fx_weight_usd', defaultStd: 0.082458, defaultWgt: 0.80 },
  { code: 'EUR' as FxCode, name: '유로',         color: '#7C3AED', stdKey: 'fx_std_eur', wgtKey: 'fx_weight_eur', defaultStd: 0.114437, defaultWgt: 0.18 },
  { code: 'JPY' as FxCode, name: '일본 엔',      color: '#DC2626', stdKey: 'fx_std_jpy', wgtKey: 'fx_weight_jpy', defaultStd: 0.108875, defaultWgt: 0.02 },
  { code: 'GBP' as FxCode, name: '영국 파운드', color: '#059669', stdKey: 'fx_std_gbp', wgtKey: 'fx_weight_gbp', defaultStd: 0.130257, defaultWgt: 0.00 },
]

const Z_TABLE = { 90: 1.282, 95: 1.6503, 99: 2.326 } as const

/**
 * FX 정책 서브탭 — 세션26차 리짐 모델 채택에 따른 재편
 *
 * ③ 한도 계산기와 ④ 매각 집행을 나눈 이유:
 *   계산기는 **참고안을 만드는 도구**이고, 집행은 **실제 돈이 나가는 워크플로우**다.
 *   한 화면에 있으면 계산 결과가 곧 확정인 것처럼 읽힌다 — 실제로 과거엔
 *   `🎯 자동설정` 버튼이 계산 즉시 fx_target_min/max 를 저장했다(Phase 3에서 제거).
 */
type FxSubTab = 'monitor' | 'standard' | 'calc' | 'exec'
const FX_SUBTABS: { key: FxSubTab; label: string; hint: string }[] = [
  { key: 'monitor',  label: '① 🧭 리짐 이행 현황', hint: '실무 화면 결론 요약 — 목표 대비 현재, 권고, 재고, 매각 지시' },
  { key: 'standard', label: '② 🎯 정책 기준',      hint: '의결값 편집 — 밴드·운영 가정·국면 프로토콜' },
  { key: 'calc',     label: '③ 📐 한도 계산기',    hint: '손실허용 한도 모델(σ×Z) — 권고 밴드를 만들어 ②로 보낸다 (저장 아님)' },
  { key: 'exec',     label: '④ 🧾 매각 집행',      hint: '통화별 상한 대비 보유량과 매각 지시(발의→승인→완료)' },
]

type ConfLevel = 90 | 95 | 99

function fmtAmt(v: number, code: FxCode): string {
  if (code === 'JPY') return fmtNumber(Math.round(v), 0) + '엔'
  return fmtNumber(Math.round(v), 0)
}

interface TradeModal { code: FxCode; excessKrw: number; discretionary: boolean }

// 이행 대기 매각 지시 목록 — D-day(영업일 기준)로 기한 임박/초과를 강조
//
// ⚠ 체결 등록·취소 같은 실행 액션은 여기서 직접 하지 않는다 — 외화 원장(세션26차
//   4~5일차 통폐합)의 "매각 지시 관리" 탭이 유일한 실행 화면이다("발의는 여러 곳,
//   집행·추적은 한 곳" 원칙, 세션26차 7일차 FX 메뉴 개편). 이 화면은 발의(제안)와
//   기한 모니터링만 담당하고, "체결 등록" 클릭 시 원장으로 이동한다.
// 지시 하나가 여러 영업일에 걸쳐 나눠 체결될 수 있어(부분 체결), 잔여 수량이
// 남아있는 한('부분체결' 상태) 목록에 계속 남는다. 로트별 소진 상세는 이
// 화면엔 없다 — 상세 감사는 외화 원장(/fx-ledger, 매각 지시 관리 탭)이 정본이다.
function SellOrderList({ orders, company, onDelete, canEdit, canDeleteOrder }: {
  orders: FxTradeRecord[]
  company: Company
  onDelete: (id: string) => Promise<string | null>
  canEdit: boolean
  canDeleteOrder: boolean
}) {
  const navigate = useNavigate()
  const today = todayStr()
  const sorted = [...orders].sort((a, b) => (a.due_date ?? '').localeCompare(b.due_date ?? ''))
  // 삭제는 확정 이력이 없는 '발의' 건만 — '승인' 건은 먼저 취소한 뒤 외화매매거래
  // 이력에서 삭제한다(FIFO 소진이 없는 상태에서만 삭제 허용하는 정책과 일관).
  const [deleting, setDeleting] = useState<FxTradeRecord | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteErr, setDeleteErr] = useState<string | null>(null)

  if (sorted.length === 0) {
    return <p className="text-xs text-gray-400 dark:text-gray-500 py-2">이행 대기 중인 매각 지시가 없습니다.</p>
  }

  return (
    <div className="space-y-1.5">
      {sorted.map(o => {
        const dday = bizDaysBetween(today, o.due_date ?? today)
        const overdue = dday < 0
        const urgent = dday <= 0
        return (
          <div key={o.id}
            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs ${
              overdue ? 'bg-red-50 dark:bg-red-950/20 border-red-200 dark:border-red-800'
                : urgent ? 'bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800'
                : 'bg-gray-50 dark:bg-slate-700/40 border-gray-200 dark:border-slate-600'}`}>
            <div className="flex items-center gap-2 min-w-0">
              <span className={`shrink-0 font-bold px-1.5 py-0.5 rounded ${
                overdue ? 'bg-red-600 text-white' : urgent ? 'bg-amber-500 text-white' : 'bg-gray-300 dark:bg-slate-600 text-gray-700 dark:text-slate-200'}`}>
                {overdue ? `기한초과 D+${Math.abs(dday)}` : dday === 0 ? 'D-day' : `D-${dday}`}
              </span>
              <span className="text-gray-500 dark:text-slate-400 shrink-0">{orderTypeLabel(o.order_type)}</span>
              <span className="font-medium text-gray-800 dark:text-slate-100 truncate">
                {o.currency} {o.amount_fx ? o.amount_fx.toLocaleString() : ''}
                {(o.filled_amount ?? 0) > 0 && (
                  <span className="text-purple-500 dark:text-purple-400 font-normal">
                    {' '}/ 잔여 {Math.max(0, o.amount_fx - (o.filled_amount ?? 0)).toLocaleString()}
                  </span>
                )}
                {' '}— 기한 {o.due_date}
              </span>
            </div>
            <div className="shrink-0 flex gap-1">
              {canDeleteOrder && o.status === '발의' && (
                <button onClick={() => { setDeleting(o); setDeleteErr(null) }}
                  className="text-[11px] px-2 py-1 border border-red-200 dark:border-red-800 text-red-500 dark:text-red-400 rounded hover:bg-red-50 dark:hover:bg-red-950/30">
                  삭제
                </button>
              )}
              {canEdit && (
                <button onClick={() => navigate(`/fx-ledger/${company}?tab=orders&currency=${o.currency}&order=${o.id}`)}
                  className="text-[11px] px-2 py-1 bg-green-600 hover:bg-green-700 text-white rounded font-medium">
                  체결 등록 →
                </button>
              )}
            </div>
          </div>
        )
      })}
      {deleting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={e => { if (e.target === e.currentTarget) setDeleting(null) }}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-sm border border-gray-200 dark:border-slate-700"
            style={{ animation: 'fadeInScale 0.18s ease-out both' }}>
            <div className="px-6 pt-5 pb-3 border-b border-gray-100 dark:border-slate-700">
              <p className="text-base font-semibold text-gray-800 dark:text-slate-100">🗑 매각 지시 삭제</p>
              <p className="text-xs text-gray-400 mt-0.5">복구할 수 없습니다.</p>
            </div>
            <div className="px-6 py-4 text-xs text-gray-600 dark:text-slate-300">
              {deleting.currency} {deleting.amount_fx.toLocaleString()} — 기한 {deleting.due_date}
              {deleteErr && <p className="text-red-600 mt-2">{deleteErr}</p>}
            </div>
            <div className="px-6 pb-5 flex gap-2 justify-end">
              <button onClick={() => setDeleting(null)}
                className="px-4 py-2 text-sm border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 rounded-lg">
                취소
              </button>
              <button onClick={async () => {
                setDeleteBusy(true)
                const err = await onDelete(deleting.id)
                setDeleteBusy(false)
                if (err) setDeleteErr(err)
                else setDeleting(null)
              }} disabled={deleteBusy}
                className="px-5 py-2 text-sm font-medium bg-red-600 hover:bg-red-700 text-white rounded-lg disabled:opacity-50">
                {deleteBusy ? '삭제 중...' : '삭제 실행'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default function FxPolicyTab({ company }: { company: Company }) {
  const { user, canAction } = useAuth()
  const isMaster = user?.role === 'master'
  // 자금정책 편집 권한 — master는 항상 가능, 그 외 역할은 UsersPage에서 개별 부여된
  // action_permissions['policy'].write 로 허용(기존엔 master 고정이라 admin에게도 부여 불가했음)
  const canEditPolicy = canAction('policy', 'write')
  const toast = useToast()
  // 리짐 채택 후 회의체가 가장 먼저 봐야 하는 것은 "이행 현황"이라 기본 서브탭으로 둔다.
  const [fxSubTab, setFxSubTab]   = useState<FxSubTab>('monitor')
  const [regimeCcy, setRegimeCcy] = useState<string>('USD')
  // 한도 계산기 → 정책 기준 탭으로 넘기는 밴드 초안. 저장 전이라 언제든 버릴 수 있다.
  const [bandDraft, setBandDraft] = useState<{ min: number; max: number } | null>(null)
  // ⚠ 자식 effect 의 deps 에 들어가므로 참조가 안정적이어야 한다(매 렌더 새 함수 = 무한 루프).
  const clearBandDraft = useCallback(() => setBandDraft(null), [])
  // SSOT — useFxRegime.ts(/fx-regime)가 이미 재사용 중인 것과 동일한 훅.
  // 세션19차에 자체 재계산 이중화로 외화비중이 6.2%/27.9%로 갈라진 사고가 있었다 —
  // 이 탭도 자체 계산을 쓰지 말고 반드시 이 값을 그대로 쓸 것.
  const policyData = usePolicyDashboard(company)
  const fx         = useFx()
  const params     = usePolicyParams(company)

  // ── 정책 파라미터
  const riskPortion      = params.get('fx_risk_portion')      ?? 0.5
  const targetMin        = params.get('fx_target_min')        ?? 20
  const targetMax        = params.get('fx_target_max')        ?? 25
  // 영업이익/이자수익 — 실적(확정)과 예상(계획)을 구분 입력받아 합산한 값을 위험포션 기준금액으로 사용.
  // 하위호환: 기존 fx_operating_profit/fx_interest_income(단일값)은 예상란 초기값으로 승계.
  const operatingProfitActual   = params.get('fx_operating_profit_actual')   ?? 0
  const operatingProfitForecast = params.get('fx_operating_profit_forecast') ?? params.get('fx_operating_profit') ?? 4_300_000_000
  const operatingProfit = operatingProfitActual + operatingProfitForecast

  const interestIncomeActual   = params.get('fx_interest_income_actual')   ?? 0
  const interestIncomeForecast = params.get('fx_interest_income_forecast') ?? params.get('fx_interest_income') ?? 2_300_000_000
  const interestIncome = interestIncomeActual + interestIncomeForecast
  const maxFxRatio       = params.get('fx_max_fx_ratio')      ?? 0.30
  const confidenceLevel  = Number(params.get('fx_confidence_level') ?? 95) as ConfLevel
  // 의결 확정값 — master가 🔒 확정 버튼으로 승격; null = 미의결
  const decidedLevel     = params.get('fx_confidence_level_decided') != null
    ? Number(params.get('fx_confidence_level_decided')) as ConfLevel
    : null
  const decidedDate         = params.getText('fx_conf_decided_date')    ?? null
  const decidedMeetingLabel = params.getText('fx_conf_decided_meeting') ?? null

  const currencyRows = FX_CURRENCIES.map(c => ({
    ...c,
    std: params.get(c.stdKey) ?? c.defaultStd,
    wgt: params.get(c.wgtKey) ?? c.defaultWgt,
  }))

  // ── 슬라이더·신뢰도·통화비중 로컬 상태 (계산에 사용되므로 계산 코드보다 먼저 선언)
  const [localRiskPct,   setLocalRiskPct]   = useState(riskPortion * 100)
  const [localMaxFxPct,  setLocalMaxFxPct]  = useState(maxFxRatio * 100)
  const [localConfLevel, setLocalConfLevel] = useState<ConfLevel>(confidenceLevel)
  const [localWeights,   setLocalWeights]   = useState<Record<string, number>>(() =>
    Object.fromEntries(FX_CURRENCIES.map(c => [c.code, Math.round((params.get(c.wgtKey) ?? c.defaultWgt) * 100)]))
  )

  // ── 계산
  const z              = Z_TABLE[localConfLevel] ?? 1.6503
  const weightedStdSum = currencyRows.reduce((s, r) => s + r.wgt * r.std, 0)
  const maxRateChange  = weightedStdSum * z

  // ── 가용 자금 합계 — usePolicyDashboard(SSOT) 값을 그대로 사용 (자체 재계산 금지)
  const latestDaily     = policyData.latestDaily
  const operatingCash   = policyData.operatingCashWithFx
  // 분모(totalFund)가 가용분만 쓰므로 표시도 가용 운용자금만 보여준다 — 어긋나면 안 된다.
  const investAllCash   = policyData.investAvail
  const bondAvailCash   = policyData.bondAvail
  const equityAvailCash = policyData.equityAvail
  // 정책밴드 분모 = 가용 자금 합계. 불가용 운용자금(전환사채 등)은 현금성 자산이 아니라 제외한다.
  const totalFund = policyData.fxPolicyDenominator

  // ── 이중 안전장치 (로컬 슬라이더 값으로 실시간 계산 — Supabase 저장 전에도 즉각 반영)
  const maxAllowedLoss  = (operatingProfit + interestIncome) * (localRiskPct / 100)
  const limitA          = maxRateChange > 0 ? maxAllowedLoss / maxRateChange : 0
  const limitB          = totalFund * (localMaxFxPct / 100)
  const effectiveLimit  = Math.min(limitA > 0 ? limitA : limitB, limitB > 0 ? limitB : limitA)
  const aWins           = limitA > 0 && limitB > 0 ? limitA <= limitB : limitA > 0
  const optimalFxRatio  = totalFund > 0 ? (effectiveLimit / totalFund) * 100 : 0

  // ── 통화별 외화 잔액 분리 계산 (운전/운용 split — 막대그래프 시각화 전용)
  // ⚠ 합계·비중의 SSOT는 policyData.fxByCurrency/fxRatio 다. 여기 native 분리는
  // "운전 얼마 + 운용 얼마"를 보여주기 위한 화면 전용 세부값일 뿐, 총액 계산에는
  // 관여하지 않는다 — 총액을 다시 여기서 더하지 말 것.
  const operatingFxNative: Record<FxCode, number> = {
    USD: latestDaily?.fx_usd ?? 0,
    EUR: latestDaily?.fx_eur ?? 0,
    JPY: latestDaily?.fx_jpy ?? 0,
    GBP: latestDaily?.fx_gbp ?? 0,
    CNY: latestDaily?.fx_cny ?? 0,
  }
  const investFxNative = useMemo(() => {
    const result: Partial<Record<FxCode, number>> = {}
    policyData.investments
      .filter(i => i.currency && i.currency !== 'KRW')
      .forEach(i => {
        const code = i.currency as FxCode
        result[code] = (result[code] ?? 0) + (i.amount || 0)
      })
    return result
  }, [policyData.investments])

  const operatingFxKrwByCode = useMemo(() =>
    Object.fromEntries(FX_CURRENCIES.map(c => [c.code, fx.toKRW(operatingFxNative[c.code] ?? 0, c.code)]))
  , [operatingFxNative, fx]) // eslint-disable-line react-hooks/exhaustive-deps
  const investFxKrwByCode = useMemo(() =>
    Object.fromEntries(FX_CURRENCIES.map(c => [c.code, fx.toKRW(investFxNative[c.code] ?? 0, c.code)]))
  , [investFxNative, fx]) // eslint-disable-line react-hooks/exhaustive-deps

  // 통화별 합계·보유 총액·비중 — SSOT(usePolicyDashboard) 그대로 사용
  const fxKrwByCode = useMemo(() =>
    Object.fromEntries(FX_CURRENCIES.map(c => [c.code, policyData.fxByCurrency[c.code]?.krwAmount ?? 0])) as Record<FxCode, number>
  , [policyData.fxByCurrency])
  const fxBalances = useMemo(() =>
    Object.fromEntries(FX_CURRENCIES.map(c => [c.code, policyData.fxByCurrency[c.code]?.nativeAmount ?? 0])) as Record<FxCode, number>
  , [policyData.fxByCurrency])

  const totalIndividualFxKrw = policyData.fxPortfolioHoldings
  const currentFxKrw   = totalIndividualFxKrw
  const currentFxRatio = policyData.fxRatio

  /**
   * ⭐ [준수 기준] 이행 여부는 **의결된 정책 밴드(fx_target_max)** 로만 판정한다.
   *
   * ⚠ 과거엔 ④ 매각 집행 탭이 effectiveLimit(= min(σ×Z 손실허용 한도,
   *   fx_max_fx_ratio 슬라이더 × 총자금))을 '정책 상한'으로 써서,
   *   같은 밴드를 두고 리짐 화면과 **정반대 결론**을 냈다
   *   (2026-11-25 실사례: 리짐 "밴드 이내 271.9/277.0억" vs 여기 "41.0억 초과".
   *    230.9억 = 923.4억 × 25% = 밴드 **하한**을 상한 자리에 쓴 값이었다).
   *
   *   effectiveLimit 은 ③ 한도 계산기가 **밴드를 만들 때 쓰는 참고값**이지
   *   집행 기준이 아니다 — 세션26차에 "한도(밴드)는 리스크 모델이 만들고,
   *   시점과 금액은 리짐이 정한다"로 구조를 정했고 lib/fxBandExceed.ts 에
   *   그 이유를 적어 뒀는데, 이 탭만 교체되지 않은 채 남아 있었다.
   *
   * 금지: 이 탭의 초과 판정에 effectiveLimit 을 다시 쓰지 말 것.
   */
  const bandExceed = useMemo(() => computeFxBandExceed(policyData, params), [policyData, params])
  // 공용 밴드 초과 카드가 통화별 수량 환산에 쓰는 시장환율 (공유 캐시 — 추가 호출 없음)
  const marketRates = useMemo(() => Object.fromEntries(
    fx.rates.map(r => [r.code, r.rate])) as Partial<Record<FxCode, number>>, [fx.rates])
  const bandCeilingKrw = bandExceed.ceilingKRW
  const fxGap          = currentFxKrw - bandCeilingKrw  // 양수 = 초과, 음수 = 여유
  // ③ 한도 계산기 전용 — 계산기 상한 대비 차이. 이행 판정에 쓰지 말 것.
  const calcGap  = currentFxKrw - effectiveLimit
  const calcOver = calcGap > 0
  const isOverLimit    = bandExceed.configured && fxGap > 0

  // ── Target Band
  const bandInRange = targetMin <= 100 && targetMax <= 100
  const clamp       = (v: number) => Math.min(Math.max(v, 0), 100)
  const currentPos  = clamp(currentFxRatio)
  const inBand      = bandInRange && currentFxRatio >= targetMin && currentFxRatio <= targetMax

  // ── 환율 마운트 시 자동 로드 (useFx는 컴포넌트별 독립 인스턴스 — Sidebar 공유 안 됨)
  useEffect(() => { void fx.fetchRates() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── 슬라이더 Supabase 값과 동기화
  useEffect(() => { setLocalRiskPct(riskPortion * 100) }, [riskPortion])
  useEffect(() => { setLocalMaxFxPct(maxFxRatio * 100) }, [maxFxRatio])
  useEffect(() => { setLocalConfLevel(confidenceLevel) }, [confidenceLevel])
  // 통화 비중 — params 로드 완료 후 초기화 (최초 1회)
  useEffect(() => {
    if (params.loading) return
    setLocalWeights(Object.fromEntries(
      FX_CURRENCIES.map(c => [c.code, Math.round((params.get(c.wgtKey) ?? c.defaultWgt) * 100)])
    ))
  }, [params.loading]) // eslint-disable-line react-hooks/exhaustive-deps

  function riskSliderStyle(): React.CSSProperties {
    const pct = ((localRiskPct - 10) / 90) * 100
    return { '--fill': `${pct}%` } as React.CSSProperties
  }
  function maxFxSliderStyle(): React.CSSProperties {
    const pct = ((localMaxFxPct - 5) / 45) * 100
    return { '--fill': `${pct}%` } as React.CSSProperties
  }

  // ── 편집 상태
  const [editingParams, setEditingParams] = useState(false)
  const [editingStd,    setEditingStd]    = useState(false)
  const [draftParams, setDraftParams]     = useState<Record<string, number>>({})
  const [draftStd,    setDraftStd]        = useState<Record<string, number>>({})
  const [saving, setSaving]               = useState(false)
  const [autoCalcState, setAutoCalcState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [autoCalcMsg,   setAutoCalcMsg]   = useState<string | null>(null)
  const [bandPreview, setBandPreview]     = useState<{ min: number; max: number; bandWidth: number } | null>(null)
  const [bandError,   setBandError]       = useState<string | null>(null)

  // ── 의결 확정 흐름
  const [decidingConf, setDecidingConf]   = useState(false)
  const [decideMeeting, setDecideMeeting] = useState('')
  const [decideSaving,  setDecideSaving]  = useState(false)

  async function handleDecideConf() {
    setDecideSaving(true)
    const today = todayStr()
    await params.set('fx_confidence_level_decided', localConfLevel,  null,                                          user?.label ?? '')
    await params.set('fx_conf_decided_date',         null,           today,                                         user?.label ?? '')
    await params.set('fx_conf_decided_meeting',      null,           decideMeeting.trim() || '자금정책위원회',      user?.label ?? '')
    // 동시에 시뮬 값도 동기화 (의결 확정 = 공식 채택)
    await params.set('fx_confidence_level', localConfLevel, null, user?.label ?? '')
    setDecideSaving(false)
    setDecidingConf(false)
    setDecideMeeting('')
  }

  // ── 환전 발의 모달 상태 (company 전달 → 이행 대기 매각 지시 목록도 함께 로드)
  const tradeHist = useFxTradeHistory(company)
  const [tradeModal,   setTradeModal]   = useState<TradeModal | null>(null)
  const [tradeAmt,     setTradeAmt]     = useState('')   // 외화 금액 (문자열)
  const [tradeDate,    setTradeDate]    = useState('')
  const [tradeMemo,    setTradeMemo]    = useState('')
  const [tradeAcqRate, setTradeAcqRate] = useState('')   // 취득 환율
  const [tradeSellRate, setTradeSellRate] = useState('') // 매도(예정) 환율
  const [tradeSaving,  setTradeSaving]  = useState(false)

  useEffect(() => {
    if (editingParams) setDraftParams({
      fx_operating_profit_actual:   operatingProfitActual,
      fx_operating_profit_forecast: operatingProfitForecast,
      fx_interest_income_actual:    interestIncomeActual,
      fx_interest_income_forecast:  interestIncomeForecast,
    })
  }, [editingParams]) // eslint-disable-line

  useEffect(() => {
    if (editingStd) {
      const init: Record<string, number> = {}
      currencyRows.forEach(r => { init[r.stdKey] = r.std; init[r.wgtKey] = r.wgt })
      setDraftStd(init)
    }
  }, [editingStd]) // eslint-disable-line

  async function saveParams() {
    setSaving(true)
    for (const [k, v] of Object.entries(draftParams)) await params.set(k, v, null, user?.label ?? '')
    setSaving(false); setEditingParams(false)
  }
  async function saveStd() {
    setSaving(true)
    for (const [k, v] of Object.entries(draftStd)) await params.set(k, v, null, user?.label ?? '')
    setSaving(false); setEditingStd(false)
  }

  async function handleAutoCalcStdDev() {
    setAutoCalcState('loading'); setAutoCalcMsg(null)
    try {
      const result = await fetchFxStdDev(12)
      const { stddev, period, dataCount } = result
      const entries: [string, number | null][] = [
        ['fx_std_usd', stddev.USD], ['fx_std_eur', stddev.EUR],
        ['fx_std_jpy', stddev.JPY], ['fx_std_gbp', stddev.GBP],
      ]
      for (const [key, val] of entries) {
        if (val !== null) await params.set(key, val, null, user?.label ?? '')
      }
      setAutoCalcState('done')
      setAutoCalcMsg(`✅ ${period.from.slice(0,4)}-${period.from.slice(4,6)} ~ ${period.to.slice(0,4)}-${period.to.slice(4,6)} (${dataCount}일) 갱신됨`)
    } catch (err) {
      setAutoCalcState('error')
      const base = err instanceof Error ? err.message : '오류'
      setAutoCalcMsg(`${base} — ECOS 서버 일시 장애일 수 있습니다. 잠시 후 재시도하거나 아래 "✏️ 수동"으로 직접 입력하세요.`)
    }
  }

  function previewAutoBand() {
    setBandError(null)
    if (effectiveLimit <= 0) { setBandError('적정 외화보유 한도를 계산할 수 없습니다.'); return }
    if (optimalFxRatio > 100) {
      setBandError(`적정 외화보유한도(${fmtKRW(effectiveLimit)})가 전체 자금(${fmtKRW(totalFund)})을 초과합니다. Target Band를 직접 설정하세요.`)
      return
    }
    // 상한 = 실효 외화비중 (effectiveLimit / totalFund)
    const max = Math.round(optimalFxRatio * 10) / 10
    // Band폭 = 최대환율변동폭 × 2, 최소 1%p, 최대 5%p (±변동폭 내에서 허용)
    const dynamicBandWidth = Math.min(Math.max(Math.round(maxRateChange * 2 * 1000) / 10, 1), 5)
    const min = Math.max(0, Math.round((max - dynamicBandWidth) * 10) / 10)
    setBandPreview({ min, max, bandWidth: dynamicBandWidth })
  }

  /**
   * 계산 결과를 **정책 기준 탭의 초안으로 넘긴다**. 저장하지 않는다.
   *
   * ⚠ 세션26차 Phase 3 이전에는 이 자리에서 곧바로 fx_target_min/max 를 저장했다
   *   (window.confirm 한 번이 유일한 관문). 리짐 채택 후 밴드는 리짐 목표비중을
   *   가두는 제약이 되므로, 계산기가 단독으로 확정하면 안 된다.
   *   확정은 정책 기준 탭에서 사유와 함께 저장할 때 이뤄진다.
   */
  function sendBandToPolicy() {
    if (!bandPreview) return
    setBandDraft({ min: bandPreview.min, max: bandPreview.max })
    setBandPreview(null)
    setFxSubTab('standard')
  }

  // 환차손익 계산 (모달 내 실시간)
  // 취득환율을 비워두면 해당 통화의 **FIFO 잔존 장부환율**을 쓴다.
  // ⚠ 과거엔 비워두면 acq_rate=null 로 저장돼 예상 손익이 기록되지 않았다(F-11).
  const tradeLots = useFxLots(company, tradeModal?.code ?? 'USD')
  // ⭐ 비워두면 **이번에 소진될 로트**의 가중평균(fifoAcqRate). 보유 전체 평균(bookRate)은
  //   팔지 않는 정기예금까지 섞여 예상 손익이 부풀려진다(2026-12-11). 수량 미입력 시에만 전체 평균.
  const fifoPriorityText = params.getText('fx_fifo_account_priority')
  const tradeFifoAcq = useMemo(() => saleFifoAcqRate(tradeLots.lots, Number(tradeAmt) || 0, todayStr(),
    parseAccountPriority(fifoPriorityText))?.rate ?? null, [tradeLots.lots, tradeAmt, fifoPriorityText])
  const effectiveAcqRate: number | null =
    Number(String(tradeAcqRate).replace(/,/g, '')) || tradeFifoAcq || tradeLots.bookRate || null
  const tradeFxPnl = useMemo(() => {
    const amt  = Number(tradeAmt)
    const sell = Number(String(tradeSellRate).replace(/,/g, ''))
    if (!amt || !effectiveAcqRate || !sell) return null
    return (sell - effectiveAcqRate) * amt
  }, [tradeAmt, effectiveAcqRate, tradeSellRate])

  // ── 환전 발의 제출
  // discretionary=true → 정책회의 재량 매각 지시(보유비중 초과와 무관, case1)
  // discretionary=false → 보유비중 초과로 인한 매각(case2). 두 경우 모두 등록일+3영업일이
  // 환율과 무관한 실행 기한 — addBizDays로 계산해 기본값으로 채우되(수정 가능),
  // due_date 컬럼에는 이 값을 그대로 저장해 이행 여부를 추적한다.
  function openTradeModal(code: FxCode, excessKrw: number, discretionary = false) {
    // ⚠ 'total'(통화 미지정) 발의는 없앴다 — 수량 입력란을 숨긴 채 USD 0주문을 등록했다(F-11).
    //   밴드 초과 발의는 공용 FxBandExceedCard 가 통화별로 한다. 이 모달은 재량 매각 전용이다.
    const rate = fx.toKRW(1, code)
    const defaultAmt = !discretionary && rate > 0 ? Math.ceil(excessKrw / rate).toString() : ''
    setTradeModal({ code, excessKrw, discretionary })
    setTradeAmt(defaultAmt)
    setTradeDate(addBizDays(todayStr(), 3))
    setTradeAcqRate('')   // 비워두면 FIFO 장부환율을 쓴다(아래 effectiveAcqRate)
    setTradeSellRate(rate > 0 ? fmtNumber(rate, 2) : '')
    setTradeMemo(
      discretionary
        ? '정책회의 재량 매각 지시 — 환차익실현 등 정책 판단에 따른 매각.'
        : `의결 밴드 상한(${targetMax}%) 초과 — ${code} 몫 ${fmtKRW(excessKrw)} 원화 전환 발의.`
    )
  }

  async function submitTradeProposal() {
    if (!tradeModal) return
    const amtFx    = Number(tradeAmt) || 0
    if (amtFx <= 0) { toast.error('매도 금액을 입력하세요.'); return }
    const sellRate = Number(String(tradeSellRate).replace(/,/g, '')) || 0
    if (sellRate <= 0) { toast.error('매도(예정) 환율을 입력하세요.'); return }
    setTradeSaving(true)
    const acqRate  = effectiveAcqRate
    const pnl      = tradeFxPnl
    const currency = tradeModal.code
    try {
      const body = [
        `${tradeModal.discretionary ? '🟡 재량 매각 지시' : '💱 외화 매도 발의'} (${user?.label ?? ''})`,
        `법인: ${company}`,
        `통화: ${currency}`,
        `외화 금액: ${tradeAmt} ${currency}`,
        acqRate  ? `취득 환율: ${fmtNumber(acqRate, 2)}원${tradeAcqRate === '' ? ' (이번 소진 로트 FIFO 가중평균)' : ''}` : '',
        `매도(예정) 환율: ${fmtNumber(sellRate, 2)}원`,
        pnl != null ? `예상 환차${pnl >= 0 ? '익' : '손'}: ${fmtKRW(Math.abs(pnl))}` : '',
        !tradeModal.discretionary ? `원화 환산 초과분: ${fmtKRW(tradeModal.excessKrw)}` : '',
        `이행 기한(3영업일): ${addBizDays(todayStr(), 3)}`,
        `희망 집행일: ${tradeDate}`,
        `사유: ${tradeMemo}`,
      ].filter(Boolean).join('\n')
      await restInsert('issue_comments', {
        id: generateUUID(),
        issue_key: `policy_fx_trade_${company}`,
        body,
        created_by: user?.label ?? '',
      })
      // ⭐ payload 는 공용 빌더로만 만든다(CLAUDE.md SSOT — 화면에서 propose 인자 직접 조립 금지).
      const { error: proposeErr } = await tradeHist.propose(buildThresholdOrderPayload({
        company, currency, amountFx: amtFx, rate: sellRate,
        acqRate, excessKRW: tradeModal.excessKrw,
        createdBy: user?.label ?? user?.code ?? 'unknown',
        origin: '자금정책 › 매각 집행',
        orderType: tradeModal.discretionary ? 'discretionary' : 'threshold',
        tradeDate, memo: tradeMemo,
      }))
      if (proposeErr) { toast.error(`매각 지시 등록 실패: ${proposeErr.message ?? proposeErr}`); return }
      await tradeHist.load()
      setTradeModal(null)
    } finally {
      setTradeSaving(false)
    }
  }

  // ── 통화별 상한/현재 비교 행
  // 통화별 상한 = **의결 밴드 상한** × 정책 비중(fx_weight_*). 합계는 밴드 상한과 일치한다.
  const compareRows = currencyRows.map(r => {
    const krwVal    = fxKrwByCode[r.code] ?? 0
    const ceilKrw   = bandCeilingKrw * r.wgt   // 이 통화 몫의 상한
    const excess    = krwVal - ceilKrw          // 양수 = 초과, 음수 = 여유
    return { ...r, krwVal, ceilKrw, excess }
  })

  const card = 'bg-white dark:bg-slate-800 rounded-xl border border-gray-200 dark:border-slate-700 p-5'

  return (
    <div className="space-y-5">

      {/* ══ 0. FX 정책 서브탭 (세션26차 — 리짐 모델 채택) ═══════════
          ① 이행 현황: 실무 화면 결론을 회의체 언어로 요약 (읽기)
          ② 정책 기준: 밴드·운영가정·프로토콜 — 여기가 유일한 편집 지점
          ③ 한도·집행: 기존 σ×Z 한도 모델 + 매각 지시 워크플로우
          리짐 화면(/fx-regime)은 실무 일상용으로 분리 유지한다. */}
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-slate-700">
        {FX_SUBTABS.map(t => (
          <button key={t.key} onClick={() => setFxSubTab(t.key)} title={t.hint}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium transition ${
              fxSubTab === t.key
                ? 'border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                : 'border-transparent text-gray-500 hover:text-gray-800 dark:text-slate-400 dark:hover:text-slate-200'
            }`}>{t.label}</button>
        ))}
        {fxSubTab !== 'exec' && (
          <div className="ml-auto flex gap-1 pb-1">
            {REGIME_CURRENCIES.map(c => (
              <button key={c} onClick={() => setRegimeCcy(c)}
                className={`rounded px-2.5 py-1 text-xs font-medium transition ${
                  regimeCcy === c
                    ? 'bg-blue-600 text-white'
                    : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-slate-700 dark:text-slate-300'
                }`}>{c}</button>
            ))}
          </div>
        )}
      </div>

      {fxSubTab === 'monitor' && (
        <FxRegimeMonitorCard company={company} currency={regimeCcy} />
      )}

      {fxSubTab === 'standard' && (
        <FxRegimeStandardTab
          company={company}
          currency={regimeCcy}
          canEdit={canEditPolicy}
          userCode={user?.label ?? user?.code ?? 'unknown'}
          incomingBand={bandDraft}
          onConsumeBand={clearBandDraft}
        />
      )}

      {fxSubTab === 'calc' && <>

      {/* ══ 1. 요약 배너 ══════════════════════════════════════════ */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          {
            label: '실효 외화보유 상한',
            value: fmtKRW(effectiveLimit),
            sub: `전체 자금의 ${optimalFxRatio.toFixed(1)}%`,
            cls: 'text-blue-700 dark:text-blue-300',
          },
          {
            label: '현재 외화 보유 총액',
            value: fmtKRW(currentFxKrw),
            sub: `총자금 대비 ${currentFxRatio.toFixed(1)}%`,
            cls: 'text-gray-800 dark:text-slate-100',
          },
          {
            // ⚠ 이 탭은 **계산기**다. 첫 칸이 계산기 상한(effectiveLimit)이므로 차이도 같은
            //   기준으로 낸다. 2026-11-25 에 ④ 탭 판정을 의결 밴드로 바꾸면서 이 칸이
            //   fxGap(밴드 기준)을 그대로 쓰게 돼, 한 줄 카드가 서로 다른 상한을 섞어 보였다(F-11).
            //   이행 판정(fxGap·isOverLimit)은 ④ 매각 집행 탭 전용이다.
            label: calcOver ? '⚠ 계산기 상한 대비 초과' : '✓ 계산기 상한 대비 여유',
            value: (calcOver ? '+' : '') + fmtKRW(Math.abs(calcGap)),
            sub: '참고값 — 집행 기준은 ② 의결 밴드',
            cls: calcOver ? 'text-amber-600 dark:text-amber-400' : 'text-gray-600 dark:text-slate-300',
          },
          {
            label: decidedLevel !== null && localConfLevel !== decidedLevel
              ? `최대 환율 변동폭 (${localConfLevel}% 🧪시뮬)`
              : decidedLevel !== null
                ? `최대 환율 변동폭 (${localConfLevel}% 🔒의결)`
                : `최대 환율 변동폭 (${localConfLevel}% ⬜미의결)`,
            value: `${(maxRateChange * 100).toFixed(2)}%`,
            sub: `z=${z} · 가중 σ ${(weightedStdSum * 100).toFixed(2)}%`,
            cls: decidedLevel !== null && localConfLevel !== decidedLevel
              ? 'text-amber-600 dark:text-amber-400'
              : 'text-gray-800 dark:text-slate-100',
          },
        ].map(item => (
          <div key={item.label} className={`${card} !p-4 space-y-0.5`}>
            <p className="text-xs text-gray-400 dark:text-gray-500 leading-tight">{item.label}</p>
            <p className={`text-lg font-bold tabular-nums ${item.cls}`}>{item.value}</p>
            <p className="text-xs text-gray-400">{item.sub}</p>
          </div>
        ))}
      </div>

      </>}

      {fxSubTab === 'exec' && <>

      {/* 밴드 미설정이면 이행 판정 자체가 불가능하다 — 조용히 '한도 내'로 보이면 안 된다 */}
      {!bandExceed.configured && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 px-4 py-3">
          <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
            ⚠ 정책 밴드(fx_target_max)가 설정되지 않아 초과 여부를 판정할 수 없습니다
          </p>
          <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
            ② 정책 기준 탭에서 밴드를 의결 저장하세요. ③ 한도 계산기의 실효한도는 밴드를 만들 때 쓰는 참고값이며 집행 기준이 아닙니다.
          </p>
        </div>
      )}

      {/* 정책 밴드 초과 — 공용 카드(FX 리짐 전략·외화거래명세와 같은 컴포넌트).
          ⚠ 과거엔 이 탭만 자체 배너·자체 모달·자체 payload 를 썼고, '전체 발의'는 수량
            입력란을 숨긴 채 **USD 0주문**을 등록했다(2026-11-25 전수조사 F-11).
            바구니 초과분을 보유 구성비로 나눠 통화별로 발의하는 규칙을 세 화면이 공유한다. */}
      {bandExceed.configured && (
        <FxBandExceedCard
          data={bandExceed}
          marketRates={marketRates}
          canPropose={canEditPolicy}
          onPropose={async ({ currency, amountFx, rate, excessKRW }) => {
            const { error } = await tradeHist.propose(buildThresholdOrderPayload({
              company, currency, amountFx, rate,
              acqRate: null, excessKRW,
              createdBy: user?.label ?? user?.code ?? 'unknown',
              origin: '자금정책 › 매각 집행',
            }))
            if (error) return error.message ?? String(error)
            await tradeHist.load()
            return null
          }}
        />
      )}

      {/* ══ 매각 지시 이행 관리 (세션20차 정책 이행 통제 Phase 3) ══════════
          두 가지 케이스 모두 "등록일+3영업일, 환율 무관 실행"이 원칙:
          1) 재량 매각 — 보유비중 미달이어도 정책회의 판단(환차익실현 등)으로 매각 지시
          2) 한도초과 매각 — 위 "매도 발의" 버튼(보유비중 초과 시)으로 등록 */}
      <div className={card}>
        <div className="flex items-center justify-between mb-3">
          <div>
            <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">🔴 외화 매각 지시 이행 관리</h3>
            <p className="text-xs text-gray-400 mt-0.5">등록일로부터 3영업일 내, 환율과 무관하게 매각을 실행해야 합니다.</p>
          </div>
          {canEditPolicy && (
            <button onClick={() => openTradeModal('USD', 0, true)}
              className="shrink-0 text-xs font-medium px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg whitespace-nowrap">
              🟡 재량 매각 지시 등록
            </button>
          )}
        </div>
        <SellOrderList
          orders={tradeHist.data.filter(t => t.direction === 'sell'
            && (t.status === '발의' || t.status === '승인' || t.status === '부분체결') && t.due_date)}
          company={company}
          onDelete={async id => {
            try {
              await tradeHist.remove(id)
              return null
            } catch (e) {
              return String(e)
            }
          }}
          canEdit={canEditPolicy}
          canDeleteOrder={canAction('fx_trade', 'delete')}
        />
      </div>

      </>}

      {fxSubTab === 'calc' && <>

      {/* ══ 2. FX Target Band 모니터링 ══════════════════════════ */}
      <div className={card}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">FX Target Band 모니터링</h3>
          <div className="flex items-center gap-2">
            {canEditPolicy && (
              <button onClick={previewAutoBand} disabled={effectiveLimit <= 0}
                className="text-xs px-2.5 py-1 rounded-lg border border-blue-300 dark:border-blue-700
                           text-blue-700 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30
                           disabled:opacity-40 transition-colors">
                📐 권고 밴드 계산
              </button>
            )}
            <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${
              inBand ? 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'
                     : 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300'
            }`}>
              {inBand ? '✅ Target 내' : '⚠️ Target 이탈'}
            </span>
          </div>
        </div>

        {(targetMin > 100 || targetMax > 100) && (
          <div className="mb-4 px-4 py-3 bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-800 rounded-xl text-xs">
            <p className="font-semibold text-red-700 dark:text-red-300">⚠️ Target Band 값이 비정상입니다 ({targetMin}~{targetMax}%)</p>
            <p className="text-red-600 dark:text-red-400 mt-0.5">✏️ 파라미터 편집에서 올바른 값으로 수정해 주세요.</p>
          </div>
        )}
        {bandError && (
          <div className="mb-4 px-4 py-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 rounded-xl text-xs">
            <p className="font-semibold text-amber-700 dark:text-amber-300">📐 권고 밴드 계산 불가</p>
            <p className="text-amber-600 dark:text-amber-400 mt-0.5">{bandError}</p>
          </div>
        )}
        {bandPreview && (
          <div className="mb-4 px-4 py-3 bg-blue-50 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 rounded-xl">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <p className="text-xs font-semibold text-blue-800 dark:text-blue-300">📐 권고 밴드 (계산 결과)</p>
                <p className="text-xs text-blue-600 dark:text-blue-400 mt-0.5">
                  실효한도 비중 {optimalFxRatio.toFixed(1)}% → <strong>상한 {bandPreview.max}%</strong> / 하한 {bandPreview.min}%
                  <span className="ml-1 text-blue-400">(Band폭 {bandPreview.bandWidth}%p = 최대변동폭×2)</span>
                </p>
                <p className="text-xs text-amber-600 dark:text-amber-400 mt-0.5">
                  ⚠️ 참고안입니다 — 이 버튼은 <strong>저장하지 않습니다</strong>.
                  정책 기준 탭으로 값을 넘기면 거기서 사유와 함께 의결 저장합니다.
                </p>
              </div>
              <div className="flex gap-2 shrink-0">
                <button onClick={() => setBandPreview(null)}
                  className="text-xs px-3 py-1.5 border border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400 rounded-lg">버리기</button>
                <button onClick={sendBandToPolicy}
                  className="text-xs px-3 py-1.5 bg-blue-600 text-white rounded-lg font-medium">📥 정책 기준으로 불러오기</button>
              </div>
            </div>
          </div>
        )}

        <div className="relative mt-8 mb-8">
          <div className="relative h-6 bg-gray-100 dark:bg-slate-700 rounded-full overflow-visible">
            {bandInRange && (
              <div className="absolute top-0 h-full bg-green-200 dark:bg-green-900/40 rounded-full"
                style={{ left: `${clamp(targetMin)}%`, width: `${clamp(targetMax) - clamp(targetMin)}%` }} />
            )}
            <div className={`absolute top-0 h-full w-0.5 ${inBand ? 'bg-blue-600' : 'bg-red-500'}`}
              style={{ left: `${currentPos}%` }} />
            {[25, 50, 75].map(t => (
              <div key={t} className="absolute top-0 h-full w-px bg-gray-300 dark:bg-gray-600 opacity-50"
                style={{ left: `${t}%` }} />
            ))}
          </div>
          <div className={`absolute -top-7 text-xs font-bold px-1.5 py-0.5 rounded whitespace-nowrap -translate-x-1/2
            ${inBand ? 'bg-blue-600 text-white' : 'bg-red-500 text-white'}`}
            style={{ left: `${currentPos}%` }}>
            현재 {currentFxRatio.toFixed(1)}%
          </div>
          {bandInRange && (
            <>
              <div className="absolute -bottom-5 text-xs text-green-700 dark:text-green-400 font-medium -translate-x-1/2"
                style={{ left: `${clamp(targetMin)}%` }}>{targetMin}%</div>
              <div className="absolute -bottom-5 text-xs text-green-700 dark:text-green-400 font-medium -translate-x-1/2"
                style={{ left: `${clamp(targetMax)}%` }}>{targetMax}%</div>
            </>
          )}
          <div className="flex justify-between text-xs text-gray-300 dark:text-gray-600 mt-1">
            <span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span>
          </div>
        </div>
        <div className="grid grid-cols-3 gap-3 mt-3">
          <div className="text-center">
            <p className="text-xs text-gray-400 dark:text-gray-500">Target Band</p>
            <p className="text-lg font-bold text-green-600 dark:text-green-400">{targetMin}~{targetMax}%</p>
          </div>
          <div className="text-center">
            <p className="text-xs text-gray-400 dark:text-gray-500">현재 외화비중</p>
            <p className={`text-lg font-bold ${inBand ? 'text-blue-600' : 'text-red-500'}`}>{currentFxRatio.toFixed(1)}%</p>
          </div>
          <div className="text-center">
            <p className="text-xs text-gray-400 dark:text-gray-500">현재 외화잔액</p>
            <p className="text-lg font-bold text-gray-700 dark:text-gray-200">{fmtKRW(currentFxKrw)}</p>
          </div>
        </div>
      </div>

      {/* ══ 3. 파라미터 설정 (2컬럼) ══════════════════════════════ */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

        {/* 3-L: 손실 허용 기준 */}
        <div className={card}>
          <div className="flex items-center justify-between mb-3">
            <div>
              <p className="text-xs text-gray-400">경영 판단 — 연 1회 이상 검토</p>
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">손실 허용 기준</h3>
            </div>
            {canEditPolicy && (
              <button onClick={() => setEditingParams(!editingParams)}
                className="text-xs px-2.5 py-1 border border-blue-200 dark:border-blue-700 text-blue-600 dark:text-blue-400 rounded-lg">
                {editingParams ? '취소' : '✏️ 편집'}
              </button>
            )}
          </div>

          {editingParams && (
            <div className="mb-4 p-4 bg-blue-50 dark:bg-blue-950/30 rounded-xl border border-blue-200 dark:border-blue-800 space-y-3">
              <p className="text-xs text-blue-700 dark:text-blue-300">※ 자금정책위원회 의결에 따라 조정 — 실적+예상 합계가 위험포션 기준금액이 됩니다</p>
              <div className="grid grid-cols-2 gap-3">
                {[
                  { key: 'fx_operating_profit_actual',   label: '영업이익 (실적, 원)' },
                  { key: 'fx_operating_profit_forecast', label: '영업이익 (예상, 원)' },
                  { key: 'fx_interest_income_actual',    label: '이자수익 (실적, 원)' },
                  { key: 'fx_interest_income_forecast',  label: '이자수익 (예상, 원)' },
                ].map(({ key, label }) => (
                  <div key={key}>
                    <label className="text-xs text-gray-500 dark:text-slate-300">{label}</label>
                    <NumInput value={draftParams[key] ?? 0}
                      onChange={raw => setDraftParams(p => ({ ...p, [key]: Number(raw) || 0 }))}
                      className="mt-0.5 w-full text-sm text-right border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-1.5
                                 bg-white dark:bg-slate-700 text-gray-900 dark:text-white" />
                  </div>
                ))}
              </div>
              <div className="px-3 py-2 bg-blue-100/60 dark:bg-blue-900/30 rounded-lg text-xs text-blue-600 dark:text-blue-400">
                💡 파라미터 저장 후 <strong>📐 권고 밴드 계산</strong> → <strong>📥 정책 기준으로 불러오기</strong> 순서로 진행합니다. 확정 저장은 정책 기준 탭에서 합니다.
              </div>
              <button onClick={saveParams} disabled={saving}
                className="w-full py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg disabled:opacity-50">
                {saving ? '저장 중...' : '저장'}
              </button>
            </div>
          )}

          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-2">
              <div className="bg-gray-50 dark:bg-slate-700/50 rounded-xl p-3">
                <p className="text-xs text-gray-400">영업이익 (실적+예상)</p>
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">{fmtKRW(operatingProfit)}</p>
                <p className="text-[10px] text-gray-400 mt-0.5">실적 {fmtKRW(operatingProfitActual)} · 예상 {fmtKRW(operatingProfitForecast)}</p>
              </div>
              <div className="bg-gray-50 dark:bg-slate-700/50 rounded-xl p-3">
                <p className="text-xs text-gray-400">이자수익 (실적+예상)</p>
                <p className="text-sm font-medium text-gray-700 dark:text-gray-200">{fmtKRW(interestIncome)}</p>
                <p className="text-[10px] text-gray-400 mt-0.5">실적 {fmtKRW(interestIncomeActual)} · 예상 {fmtKRW(interestIncomeForecast)}</p>
              </div>
            </div>

            {/* 위험포션 슬라이더 — 로컬 state로 즉각 반응 */}
            <div className="space-y-2">
              <div className="flex justify-between text-xs">
                <span className="text-gray-500 dark:text-slate-300">위험포션 (Risk Appetite)</span>
                <span className="font-bold text-blue-600 dark:text-blue-400">{localRiskPct.toFixed(0)}%</span>
              </div>
              {canEditPolicy ? (
                <input type="range" className="range-fill" min="10" max="100" step="5"
                  value={localRiskPct}
                  style={riskSliderStyle()}
                  onChange={e => {
                    const v = Number(e.target.value)
                    setLocalRiskPct(v)
                    e.currentTarget.style.setProperty('--fill', `${((v - 10) / 90) * 100}%`)
                  }}
                  onMouseUp={async e => {
                    await params.set('fx_risk_portion', Number((e.target as HTMLInputElement).value) / 100, null, user?.label ?? '')
                  }} />
              ) : (
                <div className="h-2 bg-gray-100 dark:bg-slate-700 rounded-full">
                  <div className="h-2 bg-blue-500 rounded-full" style={{ width: `${((riskPortion * 100 - 10) / 90) * 100}%` }} />
                </div>
              )}
              <div className="flex justify-between text-xs text-gray-400">
                <span>보수적 10%</span><span>공격적 100%</span>
              </div>
            </div>

            <div className="bg-amber-50 dark:bg-amber-950/30 border-l-4 border-amber-400 rounded-r-xl p-3 text-xs text-amber-700 dark:text-amber-300">
              영업이익 {fmtKRW(operatingProfit)} + 이자수익 {fmtKRW(interestIncome)} = <strong>{fmtKRW(operatingProfit + interestIncome)}</strong>의{' '}
              <strong>{localRiskPct.toFixed(0)}%</strong>인{' '}
              <strong>{fmtKRW((operatingProfit + interestIncome) * localRiskPct / 100)}</strong>까지 환손실 허용
            </div>
          </div>
        </div>

        {/* 3-R: 자금 규모 안전장치 + DualLimitVisualizer */}
        <div className={card}>
          <div className="flex items-start justify-between mb-3">
            <div>
              <p className="text-xs text-gray-400">보유 자금 규모대비 상한</p>
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">자금 규모 기반 상한</h3>
            </div>
            <span className="text-xs px-2 py-0.5 bg-blue-100 dark:bg-blue-900/50 text-blue-700 dark:text-blue-300 rounded-full font-medium whitespace-nowrap">이중 안전장치</span>
          </div>

          {/* 총자금 표시 (읽기 전용) */}
          <div className="bg-gray-50 dark:bg-slate-700/50 rounded-xl p-3 mb-3">
            <p className="text-xs text-gray-400">가용 자금 합계 (정책밴드 분모 · 자동계산)</p>
            <p className="text-base font-bold text-gray-800 dark:text-slate-100 tabular-nums">{fmtKRW(totalFund)}</p>
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
              <p className="text-xs text-gray-400">운전 <span className="text-gray-600 dark:text-slate-300">{fmtKRW(operatingCash)}</span></p>
              <p className="text-xs text-gray-400">+ 운용(가용) <span className="text-gray-600 dark:text-slate-300">{fmtKRW(investAllCash)}</span></p>
              <p className="text-xs text-gray-400">+ 국채(가용) <span className="text-gray-600 dark:text-slate-300">{fmtKRW(bondAvailCash)}</span></p>
              {equityAvailCash > 0 && (
                <p className="text-xs text-gray-400">+ 지분(가용) <span className="text-gray-600 dark:text-slate-300">{fmtKRW(equityAvailCash)}</span></p>
              )}
            </div>
          </div>

          {/* 최대 외화 보유 비율 슬라이더 — 로컬 state */}
          <div className="space-y-2 mb-4">
            <div className="flex justify-between text-xs">
              <span className="text-gray-500 dark:text-slate-300">최대 외화 보유 허용 비율</span>
              <span className="font-bold text-blue-600 dark:text-blue-400">{localMaxFxPct.toFixed(0)}%</span>
            </div>
            {canEditPolicy ? (
              <input type="range" className="range-fill" min="5" max="50" step="5"
                value={localMaxFxPct}
                style={maxFxSliderStyle()}
                onChange={e => {
                  const v = Number(e.target.value)
                  setLocalMaxFxPct(v)
                  e.currentTarget.style.setProperty('--fill', `${((v - 5) / 45) * 100}%`)
                }}
                onMouseUp={async e => {
                  await params.set('fx_max_fx_ratio', Number((e.target as HTMLInputElement).value) / 100, null, user?.label ?? '')
                }} />
            ) : (
              <div className="h-2 bg-gray-100 dark:bg-slate-700 rounded-full">
                <div className="h-2 bg-blue-500 rounded-full" style={{ width: `${((maxFxRatio * 100 - 5) / 45) * 100}%` }} />
              </div>
            )}
            <div className="flex justify-between text-xs text-gray-400">
              <span>낮음 5%</span><span>높음 50%</span>
            </div>
          </div>

          {/* Dual Limit Visualizer */}
          <div className="border-t border-gray-100 dark:border-slate-700 pt-3">
            <p className="text-xs font-semibold text-gray-500 dark:text-slate-300 mb-3">🔄 이중 한도 비교 — 더 작은 값이 실효 한도</p>
            <div className="flex items-center gap-2">
              <div className={`flex-1 rounded-xl border-2 p-3 text-center transition-colors ${
                aWins
                  ? 'border-blue-400 dark:border-blue-600 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-200 dark:border-slate-600 bg-gray-50 dark:bg-slate-700/50'
              }`}>
                <p className={`text-xs font-medium mb-1 ${aWins ? 'text-blue-600 dark:text-blue-400' : 'text-gray-400'}`}>리스크 기반 한도 A</p>
                <p className={`text-sm font-bold tabular-nums ${aWins ? 'text-blue-700 dark:text-blue-300' : 'text-gray-600 dark:text-slate-300'}`}>
                  {fmtKRW(limitA)}
                </p>
              </div>
              <span className="text-xs text-gray-400 font-medium shrink-0">vs</span>
              <div className={`flex-1 rounded-xl border-2 p-3 text-center transition-colors ${
                !aWins
                  ? 'border-blue-400 dark:border-blue-600 bg-blue-50 dark:bg-blue-900/20'
                  : 'border-gray-200 dark:border-slate-600 bg-gray-50 dark:bg-slate-700/50'
              }`}>
                <p className={`text-xs font-medium mb-1 ${!aWins ? 'text-blue-600 dark:text-blue-400' : 'text-gray-400'}`}>자금규모 한도 B</p>
                <p className={`text-sm font-bold tabular-nums ${!aWins ? 'text-blue-700 dark:text-blue-300' : 'text-gray-600 dark:text-slate-300'}`}>
                  {fmtKRW(limitB)}
                </p>
              </div>
              <span className="text-xs text-gray-400 font-medium shrink-0">→</span>
              <div className="flex-1 rounded-xl border-2 border-green-400 dark:border-green-600 bg-green-50 dark:bg-green-900/20 p-3 text-center">
                <p className="text-xs font-bold text-green-600 dark:text-green-400 mb-1">✓ 실효 한도</p>
                <p className="text-sm font-bold text-green-700 dark:text-green-300 tabular-nums">{fmtKRW(effectiveLimit)}</p>
              </div>
            </div>

            {/* 한도 A 산출 근거 (항상 표시) */}
            <div className="mt-3 rounded-xl bg-blue-50 dark:bg-blue-900/20 border border-blue-100 dark:border-blue-800 px-3 py-2.5">
              <p className="text-[10px] font-semibold text-blue-500 dark:text-blue-400 mb-1.5 uppercase tracking-wide">📐 한도 A 산출 근거</p>
              <div className="flex items-center gap-1.5 flex-wrap text-xs">
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-gray-700 dark:text-slate-200">{fmtKRW(maxAllowedLoss)}</span>
                  <span className="text-[10px] text-gray-400">허용손실</span>
                </div>
                <span className="text-gray-400 text-base">=</span>
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-gray-700 dark:text-slate-200">{fmtKRW(operatingProfit + interestIncome)}</span>
                  <span className="text-[10px] text-gray-400">(영업+이자)</span>
                </div>
                <span className="text-gray-400">×</span>
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-gray-700 dark:text-slate-200">{localRiskPct.toFixed(0)}%</span>
                  <span className="text-[10px] text-gray-400">위험포션</span>
                </div>
                <span className="text-gray-300 dark:text-slate-600 mx-1">|</span>
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-blue-600 dark:text-blue-400">{fmtKRW(limitA)}</span>
                  <span className="text-[10px] text-blue-400">한도 A</span>
                </div>
                <span className="text-gray-400 text-base">=</span>
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-gray-700 dark:text-slate-200">{fmtKRW(maxAllowedLoss)}</span>
                  <span className="text-[10px] text-gray-400">허용손실</span>
                </div>
                <span className="text-gray-400">÷</span>
                <div className="flex flex-col items-center">
                  <span className="tabular-nums font-medium text-gray-700 dark:text-slate-200">{(maxRateChange * 100).toFixed(2)}%</span>
                  <span className="text-[10px] text-gray-400">최대변동폭</span>
                </div>
              </div>
            </div>

            <div className="mt-2 bg-green-50 dark:bg-green-900/20 border-l-4 border-green-400 rounded-r-xl p-3 text-xs text-green-700 dark:text-green-300">
              {aWins
                ? `리스크 기반 한도 A가 더 작아 실효 한도로 적용됩니다. (한도B와 ${fmtKRW(Math.abs(limitA - limitB))} 차이)`
                : `자금 규모 상한 B가 더 작아 실효 한도로 적용됩니다. (한도A와 ${fmtKRW(Math.abs(limitA - limitB))} 차이)`
              }
            </div>
          </div>
        </div>
      </div>

      {/* ══ 4. 통화별 현황 (2컬럼) ════════════════════════════════ */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">

        {/* 4-L: 현재 보유 현황 (바차트) */}
        <div className={card}>
          <div className="flex items-center justify-between mb-3">
            <div>
              <p className="text-xs text-gray-400">실시간 연동 — 운전자금 + 운용자금 통화별 잔액</p>
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">현재 통화별 보유 현황</h3>
            </div>
          </div>

          <div className="space-y-3">
            {FX_CURRENCIES.map(c => {
              const krwVal    = fxKrwByCode[c.code] ?? 0
              const opNative  = operatingFxNative[c.code] ?? 0
              const invNative = investFxNative[c.code] ?? 0
              const opKrw     = operatingFxKrwByCode[c.code] ?? 0
              const invKrw    = investFxKrwByCode[c.code] ?? 0
              const hasInv    = invNative > 0
              const pct       = totalIndividualFxKrw > 0 ? (krwVal / totalIndividualFxKrw) * 100 : 0
              const opPct     = krwVal > 0 ? (opKrw / krwVal) * 100 : 0
              return (
                <div key={c.code} className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-gray-500 dark:text-slate-400 w-8 shrink-0">{c.code}</span>
                    {/* 분할 바: 운전(진한색) + 운용(연한색) */}
                    <div className="flex-1 h-2 bg-gray-100 dark:bg-slate-700 rounded-full overflow-hidden flex">
                      <div className="h-2 transition-all" style={{ width: `${(pct * opPct / 100).toFixed(1)}%`, background: c.color }} />
                      {hasInv && (
                        <div className="h-2 transition-all opacity-40" style={{ width: `${(pct * (100 - opPct) / 100).toFixed(1)}%`, background: c.color }} />
                      )}
                    </div>
                    <span className="text-xs font-medium text-gray-600 dark:text-slate-300 w-10 text-right tabular-nums">{pct.toFixed(1)}%</span>
                    <div className="w-28 text-right">
                      {krwVal > 0 ? (
                        <>
                          <p className="text-xs font-medium text-gray-700 dark:text-gray-200 tabular-nums">{fmtKRW(krwVal)}</p>
                          <p className="text-[10px] text-gray-400 tabular-nums">{fmtAmt(opNative + invNative, c.code)}</p>
                        </>
                      ) : (
                        <p className="text-xs text-gray-300 dark:text-slate-600">미입력</p>
                      )}
                    </div>
                  </div>
                  {/* 운전/운용 구분 표시 (운용 외화가 있을 때만) */}
                  {hasInv && (
                    <div className="flex gap-3 pl-10 text-[10px]">
                      <span className="flex items-center gap-1 text-gray-400">
                        <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: c.color }} />
                        운전 {fmtKRW(opKrw)}
                        {opNative > 0 && <span className="text-gray-300">({fmtAmt(opNative, c.code)})</span>}
                      </span>
                      <span className="flex items-center gap-1 text-gray-400">
                        <span className="inline-block w-1.5 h-1.5 rounded-full opacity-40" style={{ background: c.color }} />
                        운용 {fmtKRW(invKrw)}
                        {invNative > 0 && <span className="text-gray-300">({fmtAmt(invNative, c.code)})</span>}
                      </span>
                    </div>
                  )}
                </div>
              )
            })}
            <div className="pt-2 border-t border-gray-100 dark:border-slate-700">
              <div className="flex justify-between text-xs mb-1">
                <span className="text-gray-400">합계 (원화환산)</span>
                <span className="font-bold text-gray-700 dark:text-gray-200 tabular-nums">
                  {totalIndividualFxKrw > 0 ? fmtKRW(totalIndividualFxKrw) : fx.loading ? '환율 조회 중…' : '잔액 미입력'}
                </span>
              </div>
              {totalIndividualFxKrw > 0 && (() => {
                const totalOpKrw  = Object.values(operatingFxKrwByCode).reduce((s, v) => s + v, 0)
                const totalInvKrw = Object.values(investFxKrwByCode).reduce((s, v) => s + v, 0)
                return totalInvKrw > 0 ? (
                  <div className="flex gap-3 text-[10px] text-gray-400">
                    <span>운전 {fmtKRW(totalOpKrw)}</span>
                    <span className="opacity-50">+</span>
                    <span>운용 {fmtKRW(totalInvKrw)}</span>
                  </div>
                ) : null
              })()}
            </div>
          </div>

          <div className="mt-4 border-t border-gray-100 dark:border-slate-700 pt-3">
            <p className="text-xs font-semibold text-gray-500 dark:text-slate-300 mb-2">목표 통화 구성 비중 설정</p>
            <div className="space-y-2">
              {FX_CURRENCIES.map(c => {
                const row    = currencyRows.find(r => r.code === c.code)!
                const actual = totalIndividualFxKrw > 0
                  ? (fxKrwByCode[c.code] / totalIndividualFxKrw * 100).toFixed(1)
                  : null
                return (
                  <div key={c.code} className="flex items-center gap-2">
                    <span className="text-xs font-bold w-8 text-gray-500 dark:text-slate-400">{c.code}</span>
                    <span className="flex-1 text-xs text-gray-400">{actual ? `현재 ${actual}%` : '잔액 미입력'}</span>
                    <div className="flex items-center gap-1">
                      <input type="number" min="0" max="100" step="1"
                        value={localWeights[c.code] ?? Math.round(row.wgt * 100)}
                        disabled={!canEditPolicy}
                        onChange={e => setLocalWeights(p => ({ ...p, [c.code]: Number(e.target.value) }))}
                        onBlur={async e => {
                          const v = Number(e.target.value) / 100
                          await params.set(c.wgtKey, v, null, user?.label ?? '')
                        }}
                        className="w-14 text-xs text-right border border-gray-200 dark:border-slate-600 rounded px-2 py-1
                                   bg-white dark:bg-slate-700 text-gray-800 dark:text-white disabled:bg-gray-50 dark:disabled:bg-slate-700/50" />
                      <span className="text-xs text-gray-400">%</span>
                    </div>
                  </div>
                )
              })}
              {(() => {
                const wSum = Object.values(localWeights).reduce((s, v) => s + v, 0)
                return (
                  <p className={`text-xs pt-1 ${wSum === 100 ? 'text-green-600 dark:text-green-400' : 'text-amber-500 font-medium'}`}>
                    {wSum === 100 ? '✓ 합계: 100%' : `⚠ 합계: ${wSum}% — 100%가 되도록 조정하세요`}
                  </p>
                )
              })()}
            </div>
          </div>
        </div>

        {/* 4-R: 환율 변동폭 설정 */}
        <div className={card}>
          <div className="flex items-center justify-between mb-3">
            <div>
              <p className="text-xs text-gray-400">분기 업데이트 — 한국은행 ECOS API</p>
              <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">환율 변동폭 설정</h3>
            </div>
            {canEditPolicy && (
              <div className="flex items-center gap-2">
                <button onClick={handleAutoCalcStdDev} disabled={autoCalcState === 'loading'}
                  title="한국은행 ECOS API에서 4개 통화 1년치 데이터를 조회합니다. 정상적으로도 2~3분 이상 걸릴 수 있습니다."
                  className="text-xs px-2.5 py-1 rounded-lg border border-emerald-300 dark:border-emerald-700
                             text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 disabled:opacity-50">
                  {autoCalcState === 'loading' ? '⏳ 조회 중…' : '🔄 ECOS 자동'}
                </button>
                {autoCalcState === 'loading' && (
                  <span className="text-[10px] text-gray-400">최대 3~4분 소요될 수 있어요 (ECOS API 응답 지연)</span>
                )}
                <button onClick={() => setEditingStd(!editingStd)}
                  className="text-xs px-2.5 py-1 border border-blue-200 dark:border-blue-700 text-blue-600 dark:text-blue-400 rounded-lg">
                  {editingStd ? '취소' : '✏️ 수동'}
                </button>
              </div>
            )}
          </div>

          {/* 신뢰도 선택 */}
          <div className="mb-3">
            {/* 의결 상태 배지 */}
            <div className="flex items-center justify-between mb-2 flex-wrap gap-1">
              <p className="text-xs text-gray-500 dark:text-slate-300">보수성 수준 선택 — 클릭 시 즉시 시뮬레이션</p>
              {decidedLevel !== null ? (
                <span className="inline-flex items-center gap-1 text-[11px] px-2.5 py-0.5 rounded-full bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300 font-medium border border-blue-200 dark:border-blue-700">
                  🔒 의결 {decidedLevel}%
                  {decidedDate && <span className="text-blue-400 font-normal">· {decidedDate}</span>}
                  {decidedMeetingLabel && <span className="text-blue-400 font-normal hidden sm:inline">· {decidedMeetingLabel}</span>}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[11px] px-2.5 py-0.5 rounded-full bg-gray-100 text-gray-500 dark:bg-slate-700 dark:text-slate-400 border border-gray-200 dark:border-slate-600">
                  ⬜ 미의결 — 정책회의 의결 필요
                </span>
              )}
            </div>

            {/* 시뮬레이션 중 배너 (sim ≠ decided) */}
            {decidedLevel !== null && localConfLevel !== decidedLevel && (
              <div className="mb-2 flex items-center gap-2 px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-700 text-xs text-amber-700 dark:text-amber-300">
                <span className="shrink-0">🧪 시뮬레이션 중</span>
                <span className="text-amber-600 dark:text-amber-400">
                  현재 선택 <strong>{localConfLevel}%</strong>는 의결 기준 <strong>{decidedLevel}%</strong>과 다릅니다.
                  {(() => {
                    const simVol     = weightedStdSum * Z_TABLE[localConfLevel]
                    const decidedVol = weightedStdSum * Z_TABLE[decidedLevel]
                    const diff       = (simVol - decidedVol) * 100
                    return diff !== 0
                      ? <span className="ml-1">최대변동폭 <span className={diff > 0 ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}>{diff > 0 ? '+' : ''}{diff.toFixed(2)}%p</span></span>
                      : null
                  })()}
                </span>
                <span className="ml-auto shrink-0 text-amber-500 dark:text-amber-400">저장 안 됨</span>
              </div>
            )}

            <div className="flex gap-2 mb-2">
              {([90, 95, 99] as ConfLevel[]).map(lv => {
                const lvZ        = Z_TABLE[lv]
                const lvMaxVol   = weightedStdSum * lvZ
                const lvLimitA   = lvMaxVol > 0 ? maxAllowedLoss / lvMaxVol : 0
                const isActive   = localConfLevel === lv
                const isDecided  = decidedLevel === lv
                return (
                  <button key={lv}
                    onClick={async () => {
                      setLocalConfLevel(lv)
                      // 편집 권한자만 sim값 저장; 나머지는 로컬 시뮬레이션만
                      if (canEditPolicy) await params.set('fx_confidence_level', lv, null, user?.label ?? '')
                    }}
                    className={`flex-1 py-2 px-1 rounded-lg border-2 text-center transition-all cursor-pointer
                      ${isDecided && isActive
                        ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30 shadow-sm'
                        : isDecided
                          ? 'border-blue-400 bg-blue-50/50 dark:bg-blue-900/20 dark:border-blue-700'
                          : isActive
                            ? 'border-blue-400 bg-blue-50 dark:bg-blue-900/20 dark:border-blue-600 shadow-sm'
                            : 'border-gray-200 dark:border-slate-600 bg-gray-50 dark:bg-slate-700/50 hover:border-blue-300'
                      }`}>
                    <div className="flex items-center justify-center gap-1">
                      <p className={`text-sm font-bold ${isActive ? 'text-blue-600 dark:text-blue-400' : 'text-gray-600 dark:text-slate-300'}`}>{lv}%</p>
                      {isDecided && <span className="text-[10px]">🔒</span>}
                    </div>
                    <p className="text-xs text-gray-400">{lv === 90 ? '일반' : lv === 95 ? '표준' : '엄격'} z={lvZ}</p>
                    <p className={`text-xs tabular-nums mt-0.5 font-medium ${isActive ? 'text-blue-500 dark:text-blue-400' : 'text-gray-400'}`}>
                      {fmtKRW(lvLimitA)}
                    </p>
                  </button>
                )
              })}
            </div>

            {/* master: 의결 확정 UI */}
            {isMaster && (
              <div className="mb-2">
                {!decidingConf ? (
                  <button
                    onClick={() => { setDecidingConf(true); setDecideMeeting('') }}
                    className="w-full text-xs py-1.5 rounded-lg border border-blue-300 dark:border-blue-700 text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-950/30 transition-colors font-medium">
                    🔒 현재 선택({localConfLevel}%)을 의결 기준으로 확정
                  </button>
                ) : (
                  <div className="rounded-lg border border-blue-300 dark:border-blue-700 bg-blue-50 dark:bg-blue-950/30 p-3 space-y-2">
                    <p className="text-xs font-semibold text-blue-700 dark:text-blue-300">🔒 의결 기준 확정 — {localConfLevel}%</p>
                    <div>
                      <label className="text-[11px] text-blue-600 dark:text-blue-400">회의명 (선택)</label>
                      <input
                        type="text"
                        value={decideMeeting}
                        onChange={e => setDecideMeeting(e.target.value)}
                        placeholder="예: 2026년 2차 자금정책회의"
                        className="mt-0.5 w-full text-xs border border-blue-200 dark:border-blue-700 rounded-lg px-2.5 py-1.5 bg-white dark:bg-slate-800 text-gray-800 dark:text-white focus:outline-none focus:ring-1 focus:ring-blue-400" />
                    </div>
                    <div className="flex gap-2">
                      <button onClick={() => setDecidingConf(false)}
                        className="flex-1 text-xs py-1.5 rounded-lg border border-blue-200 dark:border-blue-700 text-blue-500 hover:bg-white dark:hover:bg-slate-800">취소</button>
                      <button onClick={handleDecideConf} disabled={decideSaving}
                        className="flex-1 text-xs py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 font-medium">
                        {decideSaving ? '저장 중…' : '확정 저장'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 신뢰도별 한도 A 영향 미리보기 */}
            <div className="rounded-lg bg-gray-50 dark:bg-slate-700/50 border border-gray-100 dark:border-slate-700 px-3 py-2 text-xs">
              <p className="text-gray-400 dark:text-gray-500 mb-1.5">신뢰도별 리스크 기반 한도 A 변화</p>
              {([90, 95, 99] as ConfLevel[]).map(lv => {
                const lvZ      = Z_TABLE[lv]
                const lvMaxVol = weightedStdSum * lvZ
                const lvLimitA = lvMaxVol > 0 ? maxAllowedLoss / lvMaxVol : 0
                const barPct   = Math.min((lvLimitA / Math.max(maxAllowedLoss / (weightedStdSum * Z_TABLE[90]), 1)) * 100, 100)
                const isDecided = decidedLevel === lv
                return (
                  <div key={lv} className={`flex items-center gap-2 mb-1 ${localConfLevel === lv ? 'opacity-100' : 'opacity-55'}`}>
                    <span className={`w-8 font-medium flex items-center gap-0.5 ${localConfLevel === lv ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500'}`}>
                      {lv}%{isDecided && <span className="text-[9px]">🔒</span>}
                    </span>
                    <div className="flex-1 h-1.5 bg-gray-200 dark:bg-slate-600 rounded-full overflow-hidden">
                      <div className={`h-full rounded-full transition-all ${localConfLevel === lv ? 'bg-blue-500' : 'bg-gray-300 dark:bg-slate-500'}`}
                        style={{ width: `${barPct}%` }} />
                    </div>
                    <span className={`w-20 text-right tabular-nums ${localConfLevel === lv ? 'text-blue-600 dark:text-blue-400 font-medium' : 'text-gray-400'}`}>
                      {fmtKRW(lvLimitA)}
                    </span>
                    <span className="w-14 text-gray-400 text-[10px]">÷{(lvMaxVol * 100).toFixed(2)}%</span>
                  </div>
                )
              })}
              <p className="text-[10px] text-gray-400 mt-1.5 border-t border-gray-200 dark:border-slate-600 pt-1.5">
                허용손실 {fmtKRW(maxAllowedLoss)} ÷ (가중σ×z) = 한도A — 신뢰도 높을수록 한도 좁아짐
              </p>
            </div>
          </div>

          {autoCalcMsg && (
            <div className={`mb-3 px-3 py-2 rounded-xl text-xs ${
              autoCalcState === 'done'
                ? 'bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                : 'bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800'
            }`}>
              {autoCalcMsg}
            </div>
          )}

          {editingStd && (
            <div className="mb-3 p-3 bg-blue-50 dark:bg-blue-950/30 rounded-xl border border-blue-200 dark:border-blue-800 space-y-2">
              <p className="text-xs text-blue-700 dark:text-blue-300">※ 연간(√252) 수익률 표준편차</p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                {FX_CURRENCIES.map(c => {
                  const row = currencyRows.find(r => r.code === c.code)!
                  return (
                    <div key={c.code}>
                      <p className="text-xs font-medium text-gray-600 dark:text-slate-200">{c.code}</p>
                      <div className="flex gap-1">
                        <input type="number" step="0.000001" placeholder="표준편차"
                          value={draftStd[c.stdKey] ?? row.std}
                          onChange={e => setDraftStd(p => ({ ...p, [c.stdKey]: Number(e.target.value) }))}
                          className="w-0 flex-1 text-xs border border-gray-300 dark:border-slate-600 rounded px-1.5 py-1
                                     bg-white dark:bg-slate-700 text-gray-900 dark:text-white" />
                      </div>
                    </div>
                  )
                })}
              </div>
              <button onClick={saveStd} disabled={saving}
                className="w-full py-1.5 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-lg disabled:opacity-50">
                {saving ? '저장 중...' : '저장'}
              </button>
            </div>
          )}

          {/* 통화별 변동폭 그리드 */}
          <div className="grid grid-cols-2 gap-2 mb-3">
            {FX_CURRENCIES.map(c => {
              const row = currencyRows.find(r => r.code === c.code)!
              return (
                <div key={c.code} className={`p-3 rounded-lg border ${
                  row.wgt > 0
                    ? 'bg-blue-50 dark:bg-blue-900/20 border-blue-200 dark:border-blue-800'
                    : 'bg-gray-50 dark:bg-slate-700/50 border-gray-200 dark:border-slate-600'
                }`}>
                  <p className="text-xs text-gray-400 mb-1">{c.code} σ</p>
                  <p className="text-sm font-bold tabular-nums" style={{ color: c.color }}>
                    {(row.std * 100).toFixed(2)}%
                  </p>
                  <p className="text-xs text-gray-400 mt-0.5">
                    가중: {(row.wgt * row.std * 100).toFixed(3)}%
                  </p>
                </div>
              )
            })}
          </div>

          {/* 결과 */}
          <div className="bg-gray-50 dark:bg-slate-700/50 rounded-xl p-4 text-center">
            <p className="text-xs text-gray-400 mb-1">적용 최대 환율 변동폭 ({localConfLevel}% 신뢰도, z={z})</p>
            <p className="text-3xl font-extrabold text-gray-800 dark:text-slate-100 tabular-nums">{(maxRateChange * 100).toFixed(2)}%</p>
            <p className="text-xs text-gray-400 mt-1">{(weightedStdSum * 100).toFixed(3)}% × {z} = {(maxRateChange * 100).toFixed(3)}%</p>
          </div>
          <div className="mt-3 bg-blue-50 dark:bg-blue-900/20 border-l-4 border-blue-400 rounded-r-xl p-3 text-xs text-blue-700 dark:text-blue-300">
            향후 1년간 보유 외화의 원화 환산 가치가 최악의 경우 <strong>{(maxRateChange * 100).toFixed(2)}%</strong> 하락할 수 있다는 통계적 추정입니다.
          </div>
        </div>
      </div>

      </>}

      {fxSubTab === 'exec' && <>

      {/* ══ 5. 통화별 상한 vs 현재 보유량 테이블 ════════════════════ */}
      <div className={card}>
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            통화별 밴드 상한 vs 현재 보유량
          </h3>
          <p className="text-xs text-gray-400 dark:text-gray-500">
            기준 = 의결 밴드 상한 {targetMax}% ({fmtKRW(bandCeilingKrw)}) × 통화 비중
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs">
                <th className="text-left pb-2 pr-3 text-gray-400 font-medium">통화</th>
                <th className="text-right pb-2 pr-3 text-gray-400 font-medium">정책 비중</th>
                <th className="text-right pb-2 pr-3 font-medium bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-400 rounded-t-lg px-2">
                  밴드 상한 (KRW)
                </th>
                <th className="text-right pb-2 pr-3 font-medium bg-slate-50 dark:bg-slate-700/40 text-gray-700 dark:text-slate-200 rounded-t-lg px-2">
                  현재 보유 (KRW)
                </th>
                <th className="text-right pb-2 pr-3 text-gray-400 font-medium">보유 외화</th>
                <th className="text-right pb-2 pr-3 text-gray-400 font-medium">초과 / 여유</th>
                <th className="text-center pb-2 text-gray-400 font-medium">참고</th>
              </tr>
            </thead>
            <tbody>
              {compareRows.filter(r => r.wgt > 0).map(r => {
                const isOver  = r.excess > r.ceilKrw * 0.05   // 5% 이상 초과
                const fxNative = fxBalances[r.code] ?? 0
                return (
                  <tr key={r.code} className="border-b border-gray-50 dark:border-slate-700/50">
                    <td className="py-2.5 pr-3">
                      <span className="flex items-center gap-1.5 font-medium text-gray-700 dark:text-gray-200">
                        <span className="inline-block w-2 h-2 rounded-full shrink-0" style={{ background: r.color }} />
                        {r.code}
                      </span>
                    </td>
                    <td className="py-2.5 pr-3 text-right tabular-nums text-gray-500">{(r.wgt * 100).toFixed(0)}%</td>
                    {/* 정책 상한 — 파란 배경 */}
                    <td className="py-2.5 pr-3 text-right tabular-nums bg-blue-50 dark:bg-blue-900/20 px-2">
                      <span className="font-medium text-blue-700 dark:text-blue-300">{fmtKRW(r.ceilKrw)}</span>
                    </td>
                    {/* 현재 보유 — 초과 시 주황/빨간, 아니면 초록/회색 */}
                    <td className={`py-2.5 pr-3 text-right tabular-nums px-2 ${
                      isOver
                        ? 'bg-red-50 dark:bg-red-900/20'
                        : 'bg-slate-50 dark:bg-slate-700/40'
                    }`}>
                      <span className={`font-medium ${
                        isOver ? 'text-red-600 dark:text-red-400' : 'text-green-700 dark:text-green-300'
                      }`}>{fmtKRW(r.krwVal)}</span>
                    </td>
                    <td className="py-2.5 pr-3 text-right tabular-nums text-xs text-gray-500 dark:text-slate-400">
                      {fxNative > 0 ? fmtAmt(fxNative, r.code) : '—'}
                    </td>
                    <td className={`py-2.5 pr-3 text-right tabular-nums text-xs font-medium ${
                      isOver ? 'text-red-500 dark:text-red-400' : 'text-green-600 dark:text-green-400'
                    }`}>
                      {isOver ? '+' : ''}{fmtKRW(r.excess)}
                    </td>
                    <td className="py-2.5 text-center">
                      {/* ⚠ 여기서는 발의하지 않는다. 이 표는 정책 비중(fx_weight_*) 기준 참고값이라
                          바구니 전체가 밴드 이내여도 한 통화가 '비중 초과'로 보일 수 있다.
                          이행 의무는 바구니 기준이고, 발의는 위 공용 카드에서 한다. */}
                      <span className={`text-xs px-2 py-0.5 rounded-full ${isOver
                        ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
                        : 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'}`}>
                        {isOver ? '비중 초과' : '✓ 비중 내'}
                      </span>
                    </td>
                  </tr>
                )
              })}
              {/* 합계 행 */}
              <tr className="border-t border-gray-200 dark:border-slate-600">
                <td colSpan={2} className="pt-3 text-xs text-gray-500 dark:text-slate-400 font-medium">합계</td>
                <td className="pt-3 text-right tabular-nums font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/20 px-2">
                  {fmtKRW(bandCeilingKrw)}
                </td>
                <td className={`pt-3 text-right tabular-nums font-bold px-2 ${
                  isOverLimit
                    ? 'bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400'
                    : 'bg-slate-50 dark:bg-slate-700/40 text-green-700 dark:text-green-300'
                }`}>
                  {fmtKRW(currentFxKrw)}
                </td>
                <td />
                <td className={`pt-3 text-right tabular-nums font-bold text-xs ${
                  isOverLimit ? 'text-red-500' : 'text-green-600'
                }`}>
                  {isOverLimit ? '+' : ''}{fmtKRW(fxGap)}
                </td>
                <td className="pt-3 text-center">
                  {/* 바구니 합계가 이행 기준이다. 초과면 위 공용 카드에서 통화별로 발의한다. */}
                  <span className={`text-xs px-2 py-0.5 rounded-full ${isOverLimit
                    ? 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300'
                    : 'bg-green-100 text-green-700 dark:bg-green-900/40 dark:text-green-300'}`}>
                    {isOverLimit ? '⚠ 밴드 초과 — 위 카드에서 발의' : '✓ 한도 내'}
                  </span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* 한도 내 상태 안내 */}
        {!isOverLimit && (
          <div className="mt-4 px-4 py-3 bg-green-50 dark:bg-green-950/30 border border-green-200 dark:border-green-800 rounded-xl text-xs text-green-700 dark:text-green-300">
            ✓ 현재 외화 보유량이 의결 밴드 상한({fmtKRW(bandCeilingKrw)} · {targetMax}%) 이내입니다. 추가 조치 불필요.
          </div>
        )}
      </div>

      {/* ══ 환전 발의 모달 ════════════════════════════════════════ */}
      {tradeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.45)' }}
          onClick={e => { if (e.target === e.currentTarget) setTradeModal(null) }}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-md border border-gray-200 dark:border-slate-700"
            style={{ animation: 'fadeInScale 0.18s ease-out both' }}>
            <div className="px-6 pt-5 pb-3 border-b border-gray-100 dark:border-slate-700 flex items-start justify-between">
              <div>
                <p className="text-base font-semibold text-gray-800 dark:text-slate-100">
                  {tradeModal.discretionary ? '🟡 재량 매각 지시' : '💱 외화 매도 발의'} — {tradeModal.code}
                </p>
                <p className="text-xs text-gray-400 mt-0.5">
                  {tradeModal.discretionary ? '정책회의 판단에 따른 매각 — 등록일+3영업일 내 환율 무관 실행' : '외화 누적 → 상한 초과분 원화 전환 발의'}
                </p>
              </div>
              <button onClick={() => setTradeModal(null)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none">×</button>
            </div>

            <div className="px-6 py-4 space-y-4">
              {/* 재량 매각: 통화 선택 */}
              {tradeModal.discretionary && (
                <div>
                  <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">매각 통화</label>
                  <select value={tradeModal.code}
                    onChange={e => {
                      const code = e.target.value as FxCode
                      const rate = fx.toKRW(1, code)
                      setTradeModal(m => m ? { ...m, code } : m)
                      setTradeSellRate(rate > 0 ? fmtNumber(rate, 2) : '')
                    }}
                    className="w-full text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2
                               bg-white dark:bg-slate-700 text-gray-900 dark:text-white">
                    {FX_CURRENCIES.map(c => <option key={c.code} value={c.code}>{c.code} — {c.name}</option>)}
                  </select>
                </div>
              )}

              {/* 초과 금액 안내 (한도초과 매각 전용) */}
              {!tradeModal.discretionary && (
                <div className="px-3 py-2.5 bg-orange-50 dark:bg-orange-950/30 border border-orange-200 dark:border-orange-800 rounded-xl text-xs">
                  <p className="font-medium text-orange-700 dark:text-orange-300">초과 보유 금액</p>
                  <p className="text-orange-600 dark:text-orange-400 tabular-nums font-bold text-sm mt-0.5">
                    {fmtKRW(tradeModal.excessKrw)}
                    {(
                      <span className="font-normal text-xs ml-2">
                        (상한 대비 {tradeModal.code} {fmtAmt(tradeModal.excessKrw / fx.toKRW(1, tradeModal.code), tradeModal.code)} 초과)
                      </span>
                    )}
                  </p>
                </div>
              )}

              {/* 매도 금액 (외화) */}
              {(
                <div>
                  <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">
                    매도 금액 ({tradeModal.code})
                  </label>
                  <div className="flex gap-2">
                    <input type="number" value={tradeAmt}
                      onChange={e => setTradeAmt(e.target.value)}
                      className="flex-1 text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2
                                 bg-white dark:bg-slate-700 text-gray-900 dark:text-white tabular-nums"
                      placeholder={`${tradeModal.code} 금액`} />
                    {!tradeModal.discretionary && (
                      <button onClick={() => {
                        const rate = fx.toKRW(1, tradeModal.code as FxCode)
                        setTradeAmt(rate > 0 ? Math.ceil(tradeModal.excessKrw / rate).toString() : '')
                      }}
                        className="text-xs px-3 py-2 border border-gray-300 dark:border-slate-600 rounded-lg text-gray-600 dark:text-slate-300 whitespace-nowrap">
                        초과분 전액
                      </button>
                    )}
                  </div>
                  {tradeAmt && (
                    <p className="text-xs text-gray-400 mt-1 tabular-nums">
                      ≈ {fmtKRW(Number(tradeAmt) * fx.toKRW(1, tradeModal.code as FxCode))} ({fmtNumber(fx.toKRW(1, tradeModal.code as FxCode), 2)}원/{tradeModal.code})
                    </p>
                  )}
                </div>
              )}

              {/* 취득환율 / 매도(예정)환율 */}
              {(
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">
                      취득 환율 <span className="text-gray-400">(원/{tradeModal.code})</span>
                    </label>
                    <input type="number" step="0.01" value={tradeAcqRate}
                      onChange={e => setTradeAcqRate(e.target.value)}
                      className="w-full text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2
                                 bg-white dark:bg-slate-700 text-gray-900 dark:text-white tabular-nums"
                      placeholder="예: 1320.00" />
                  </div>
                  <div>
                    <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">
                      매도(예정) 환율 <span className="text-gray-400">(원/{tradeModal.code})</span>
                    </label>
                    <input type="number" step="0.01" value={tradeSellRate}
                      onChange={e => setTradeSellRate(e.target.value)}
                      className="w-full text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2
                                 bg-white dark:bg-slate-700 text-gray-900 dark:text-white tabular-nums"
                      placeholder="현재 시장 환율" />
                  </div>
                </div>
              )}

              {/* 환차손익 자동계산 */}
              {tradeFxPnl != null && (
                <div className={`px-3 py-2.5 rounded-xl border text-xs ${
                  tradeFxPnl >= 0
                    ? 'bg-green-50 dark:bg-green-950/30 border-green-200 dark:border-green-800'
                    : 'bg-red-50   dark:bg-red-950/30   border-red-200   dark:border-red-800'
                }`}>
                  <p className={`font-medium mb-0.5 ${tradeFxPnl >= 0 ? 'text-green-700 dark:text-green-300' : 'text-red-700 dark:text-red-300'}`}>
                    📐 예상 환차{tradeFxPnl >= 0 ? '익' : '손'}
                  </p>
                  <p className={`tabular-nums font-bold text-sm ${tradeFxPnl >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
                    {tradeFxPnl >= 0 ? '▲' : '▼'} {fmtKRW(Math.abs(tradeFxPnl))}
                  </p>
                  <p className="text-gray-400 dark:text-slate-500 mt-0.5">
                    ({fmtNumber(Number(tradeSellRate) - Number(tradeAcqRate), 2)}원/{tradeModal.code}) × {fmtNumber(Number(tradeAmt), 0)} {tradeModal.code}
                  </p>
                </div>
              )}

              {/* 희망 집행일 */}
              <div>
                <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">희망 집행 시기</label>
                <input type="date" value={tradeDate} onChange={e => setTradeDate(e.target.value)}
                  className="w-full text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2
                             bg-white dark:bg-slate-700 text-gray-900 dark:text-white" />
              </div>

              {/* 발의 사유 */}
              <div>
                <label className="text-xs font-medium text-gray-600 dark:text-slate-300 block mb-1">발의 사유</label>
                <textarea rows={3} value={tradeMemo} onChange={e => setTradeMemo(e.target.value)}
                  className="w-full text-sm border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2 resize-none
                             bg-white dark:bg-slate-700 text-gray-900 dark:text-white" />
              </div>

              {/* 저장 방식 안내 */}
              <div className="px-3 py-2 border-l-2 border-blue-400 rounded-r-lg bg-blue-50 dark:bg-blue-950/30 text-xs text-blue-700 dark:text-blue-300">
                제출 시 후속조치 스레드 기록 + <b>외화매매거래 이력</b>에 자동 등록됩니다.<br/>
                관리자 승인 후 실제 체결 환율로 완료 처리합니다.
              </div>
            </div>

            <div className="px-6 pb-5 flex gap-2 justify-end">
              <button onClick={() => setTradeModal(null)}
                className="px-4 py-2 text-sm border border-gray-300 dark:border-slate-600 text-gray-600 dark:text-slate-300 rounded-lg">
                취소
              </button>
              <button onClick={submitTradeProposal} disabled={tradeSaving}
                className="px-5 py-2 text-sm font-medium bg-orange-600 hover:bg-orange-700 text-white rounded-lg disabled:opacity-50">
                {tradeSaving ? '제출 중...' : '매도 발의 제출'}
              </button>
            </div>
          </div>
        </div>
      )}

      </>}

    </div>
  )
}
