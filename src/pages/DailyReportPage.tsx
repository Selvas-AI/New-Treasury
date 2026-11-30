/**
 * DailyReportPage — 자금일보
 *
 * 라우트: /daily-report/:company?/:date?
 * 개발 단계: S1 (골격) — S2~S6 순차 추가 예정
 *
 * 데이터 반영 정책 (C안):
 *   draft/submitted → daily.confirmed=false (임시 반영, 대시보드 표시)
 *   approved        → daily.confirmed=true  (공식 확정)
 */
import { useEffect, useState, useMemo, useRef, useCallback, Fragment } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useAuth } from '../hooks/useAuth'
import { supabase } from '../lib/supabase'
import { prevBizDay, snapToBizDay, nextBizDay, todayStr, isBusinessDay } from '../lib/bizDay'

import { useDailyReport, useApprovalConfig } from '../hooks/useDailyReport'
import { useDailyReportSummary, type ItemSums } from '../hooks/useDailyReportSummary'
import { useDailyReportItems } from '../hooks/useDailyReportItems'
import ReportSummaryTable from '../components/daily-report/ReportSummaryTable'
import ItemsSection, { type PrefillPayload } from '../components/daily-report/ItemsSection'
import { ACCOUNT_LABELS } from '../lib/accountLabels'
import CmsVerificationModal from '../components/daily-report/CmsVerificationModal'
import UserPicker from '../components/common/UserPicker'
import { useDailyReportAttachments } from '../hooks/useDailyReportAttachments'
import { useCompanies } from '../hooks/useCompanies'
import { usePageCompany } from '../hooks/usePageCompany'
import { usePolicyDecisionsByCompany } from '../hooks/usePolicyDecisions'
import { usePolicyParams } from '../hooks/usePolicyParams'
import { readBasketSnapshot, pendingDays } from '../lib/fxRegimeSnapshot'
import { orderTypeLabel } from '../lib/fxOrderType'
import { useFxTradeHistory } from '../hooks/useFxTradeHistory'
import { useFxLedgerReconciliation } from '../hooks/useFxLedgerReconciliation'
import { useFxLedgerDayActivity } from '../hooks/useFxLedgerDayActivity'
import { useFxSaleFills } from '../hooks/useFxSaleFills'
import { saleLinkFlows, saleProceedsKRW, SALE_KRW_ACCOUNTS, SALE_KRW_ACCOUNT_LABEL, isSaleKrwAccount, FX_SALE_LINK_FROM, type SaleKrwAccount } from '../lib/fxSaleLink'
import { outflowTxnLabel } from '../lib/fxTxnType'
import { bizDaysBetween } from '../lib/bizDay'
import FxRateNotice from '../components/common/FxRateNotice'
import { fmtKRW, fmtNumber } from '../lib/format'
import { notifyApprovalTurn } from '../lib/approvalNotify'
import { useToast } from '../contexts/ToastProvider'
import { useReportItemLedger } from '../hooks/useReportItemLedger'
import { isLedgerCategory, REPORT_ITEM_FX_ACCOUNT_LABEL } from '../lib/fxReportItemLedger'
import {
  groupByStage, evaluateApproveGate, autoApproveStepsOnSubmit,
  isFinalApproval, pendingInStage, describeFlow,
  validApprovedSteps, validApprovalOf, evaluateWithdrawGate, RESET_ACTIONS,
} from '../lib/approvalFlow'
import type { Company, DailyRecord, FxCode } from '../types'


// ── 인쇄용 카테고리 레이블 ────────────────────────────────────
const CATEGORY_LABEL: Record<string, string> = {
  ar_collection:    '매출채권 회수',
  other_receivable: '미수금 회수',
  govt_fund:        '국책자금 회수',
  advance_in:       '선수금 입금',
  invest_return:    '투자금 회수',
  loan_drawdown:    '차입금 실행',
  interest_income:  '이자수익',
  invest_eval_in:   '투자자산평가',
  other_in:         '기타',
  ap_payment:       '미지급금 지급',
  trade_ap_payment: '외상매입금 지급',
  advance_out:      '선급금 지급',
  invest_execute:   '투자 집행',
  loan_repayment:   '차입금 상환',
  interest_expense: '이자비용',
  enote_payment:    '전자어음결제',
  invest_eval_out:  '투자자산평가',
  other_out:        '기타',
}

/**
 * 평가손익 자동기재의 방향·카테고리 — 지분·국채 두 effect 의 **유일한 정본**.
 *
 * ⚠ 이 규칙이 두 곳에 복제돼 있던 것이 2026-09-16 사고의 원인이다. 지분 effect 에만
 *   "기존 항목의 direction 도 재검증" 로직이 들어가고 국채 effect 에는 빠져서,
 *   평가이익(in)으로 만들어진 국채 항목이 나중에 평가손실로 뒤집혀도 금액만 갱신되고
 *   **방향은 in 으로 굳었다** → 마감잔액이 줄었는데 입금액에 표시됨.
 * 금지: 이 분기를 effect 안에서 다시 쓰지 말 것.
 */
function evalFlow(diff: number): { direction: 'in' | 'out'; category: 'invest_eval_in' | 'invest_eval_out' } {
  return diff > 0
    ? { direction: 'in',  category: 'invest_eval_in'  }
    : { direction: 'out', category: 'invest_eval_out' }
}

// ── 인쇄 전용 컬러 헤더 (네이비 바) ─────────────────────────
const PRINT_NAVY = '#1e3a5f'
function PrintColorHeader({
  company, reportDate, selectedDate, statusLabel, compact,
}: { company: string; reportDate: string; selectedDate: string; statusLabel: string; compact?: boolean }) {
  const statusColor =
    statusLabel.includes('승인') ? '#22c55e' :
    statusLabel.includes('반려') ? '#ef4444' :
    statusLabel.includes('결재') ? '#f59e0b' : '#6b7280'
  return (
    <div style={{
      background: PRINT_NAVY, color: '#fff',
      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      padding: compact ? '3px 10px' : '5px 10px',
      marginBottom: compact ? 6 : 0,
    }}>
      <div>
        <div style={{ fontSize: compact ? '9pt' : '13pt', fontWeight: 700, letterSpacing: compact ? 2 : 4 }}>
          {compact ? '자금일보 — 입출금 상세' : '자 금 일 보'}
        </div>
        <div style={{ fontSize: '7pt', opacity: 0.75, marginTop: 1 }}>{company}</div>
      </div>
      <div style={{ textAlign: 'right', fontSize: '7.5pt', opacity: 0.85, lineHeight: 1.7 }}>
        보고대상일: {reportDate} &nbsp;|&nbsp; 작성일: {selectedDate}<br />
        <span style={{
          background: statusColor, color: '#fff', borderRadius: 2,
          padding: '1px 5px', fontSize: '7pt', opacity: 1,
        }}>
          {statusLabel.replace('● ', '')}
        </span>
      </div>
    </div>
  )
}


// 상태 배지
const STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  draft:     { label: '● 작성 중',  cls: 'text-gray-500 bg-gray-100 dark:bg-slate-700' },
  submitted: { label: '● 결재 중',  cls: 'text-amber-600 bg-amber-50 dark:bg-amber-900/30' },
  approved:  { label: '● 승인 완료', cls: 'text-green-600 bg-green-50 dark:bg-green-900/30' },
  rejected:  { label: '● 반려',     cls: 'text-red-600 bg-red-50 dark:bg-red-900/30' },
}

// ── 영업일 달력 피커 ──────────────────────────────────────────
function BusinessDatePicker({
  value, max, availableDates, onChange,
}: {
  value: string; max: string; availableDates: Set<string>; onChange: (d: string) => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  // 보여줄 연·월 (value 바뀌면 동기화)
  const [ym, setYm] = useState(() => value.slice(0, 7))
  useEffect(() => { setYm(value.slice(0, 7)) }, [value])

  // 외부 클릭 닫기
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  const [yearStr, monthStr] = ym.split('-')
  const year = Number(yearStr), month = Number(monthStr)

  // 월 이동
  const toLocalDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const goPrevMonth = () => {
    const d = new Date(year, month - 2, 1)
    setYm(toLocalDate(d).slice(0, 7))
  }
  const goNextMonth = () => {
    const d = new Date(year, month, 1)
    setYm(toLocalDate(d).slice(0, 7))
  }

  // 달력 날짜 배열 (일~토 순, 빈 칸 포함)
  const firstDow = new Date(year, month - 1, 1).getDay()  // 0=일 … 6=토
  const daysInMonth = new Date(year, month, 0).getDate()
  const cells: Array<{ date: string; curr: boolean } | null> = []
  for (let i = 0; i < firstDow; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${yearStr}-${monthStr}-${String(d).padStart(2, '0')}`
    cells.push({ date, curr: true })
  }

  const handleSelect = (date: string) => {
    onChange(date)
    setOpen(false)
  }

  const DOW_LABELS = ['일','월','화','수','목','금','토']

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(o => !o)}
        className="text-sm font-medium text-gray-700 dark:text-gray-200 bg-transparent border border-gray-200 dark:border-slate-600 rounded px-2 py-1 hover:border-blue-400 transition-colors flex items-center gap-1"
      >
        {value}
        <span className="text-gray-400 text-xs">▾</span>
      </button>

      {open && (
        <div className="absolute top-full mt-1 left-1/2 -translate-x-1/2 z-50 bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl shadow-2xl p-3 w-60">
          {/* 월 헤더 */}
          <div className="flex items-center justify-between mb-2">
            <button onClick={goPrevMonth} className="w-6 h-6 flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-500 text-sm">‹</button>
            <span className="text-xs font-semibold text-gray-700 dark:text-gray-200">{year}년 {month}월</span>
            <button onClick={goNextMonth} className="w-6 h-6 flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-500 text-sm">›</button>
          </div>

          {/* 요일 헤더 */}
          <div className="grid grid-cols-7 mb-1">
            {DOW_LABELS.map((l, i) => (
              <div key={l} className={`text-center text-[10px] font-medium py-0.5 ${i === 0 ? 'text-red-400' : i === 6 ? 'text-blue-400' : 'text-gray-400'}`}>{l}</div>
            ))}
          </div>

          {/* 날짜 셀 */}
          <div className="grid grid-cols-7 gap-y-0.5">
            {cells.map((cell, i) => {
              if (!cell) return <div key={`e-${i}`} />
              const { date } = cell
              const dayNum      = new Date(date + 'T00:00:00').getDay()  // 0=일 … 6=토
              const isWeekend   = dayNum === 0 || dayNum === 6
              const isHoliday   = !isWeekend && !isBusinessDay(date)  // 공휴일 (주말 아님)
              const isNonBizDay = isWeekend || isHoliday
              const isFuture    = date > max
              const isSelected  = date === value
              const isToday     = date === max
              // 작성일 셀: 보고 대상일(직전영업일) 운전자금 데이터 존재 여부
              const hasData   = !isNonBizDay && availableDates.has(prevBizDay(date))
              const disabled  = isNonBizDay || isFuture

              return (
                <button
                  key={date}
                  disabled={disabled}
                  onClick={() => handleSelect(date)}
                  title={isNonBizDay ? (isWeekend ? '주말 (비영업일)' : '공휴일') : hasData ? '보고 대상일 데이터 있음' : undefined}
                  className={[
                    'relative flex flex-col items-center justify-center h-7 rounded text-[11px] transition-colors',
                    isSelected
                      ? 'bg-blue-600 text-white font-semibold'
                      : isToday
                        ? 'ring-1 ring-blue-400 text-blue-600 dark:text-blue-400'
                        : '',
                    disabled
                      ? isWeekend
                        ? 'text-red-300 dark:text-red-800 cursor-not-allowed'
                        : 'text-amber-300 dark:text-amber-800 cursor-not-allowed'
                      : 'hover:bg-blue-50 dark:hover:bg-blue-900/30 text-gray-700 dark:text-gray-200 cursor-pointer',
                  ].join(' ')}
                >
                  {new Date(date + 'T00:00:00').getDate()}
                  {hasData && !isSelected && (
                    <span className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-green-400" />
                  )}
                </button>
              )
            })}
          </div>

          {/* 범례 */}
          <div className="mt-2 pt-2 border-t border-gray-100 dark:border-slate-700 flex items-center gap-3 text-[9px] text-gray-400">
            <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-green-400 inline-block" />보고 대상일 데이터</span>
            <span className="text-red-400">토·일 = 비영업일</span>
          </div>
        </div>
      )}
    </div>
  )
}

// ── 정책 이행 통제(세션20차 Phase 1) ─────────────────────────────────────
// 자금일보 작성은 실무진이 매일 반드시 거치는 화면이라, 여기에 미이행 의결사항을
// 노출해 "정책회의에서 결정됐는데 실무진이 모르고 지나가는" 상황을 구조적으로 차단한다.
function PendingDecisionsBanner({ company }: { company: string }) {
  const decisions = usePolicyDecisionsByCompany(company || null)
  const inProgress = decisions.data.filter(d => d.status !== 'completed')
  if (inProgress.length === 0) return null

  return (
    <div className="no-print mx-6 mt-3 px-4 py-2.5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg shrink-0">
      <p className="text-xs font-semibold text-blue-700 dark:text-blue-300 mb-1.5">
        📋 이행해야 할 정책 의결사항 {inProgress.length}건
      </p>
      <ul className="space-y-1">
        {inProgress.map(d => (
          <li key={d.id} className="text-xs text-blue-700 dark:text-blue-300 flex items-start gap-1.5">
            <span className="shrink-0">·</span>
            <span>
              <span className="font-medium">{d.title}</span>
              {d.due_date && <span className="text-blue-500 dark:text-blue-400"> (기한 {d.due_date})</span>}
              {d.owner && <span className="text-blue-400 dark:text-blue-500"> — 담당 {d.owner}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * 리짐 권고 미이행 배너 (세션26차 Phase 4)
 *
 * ⚠ 여기서 국면 엔진을 돌리지 않는다 — 실무 화면(/fx-regime)이 판정할 때 남긴
 *   스냅샷(policy_params 의 fx_regime_snap_*)만 읽는다. 자금일보는 매일 여는
 *   화면이라 환율 이력 전체 조회를 얹으면 안 된다.
 */
function PendingRegimeBanner({ company }: { company: string }) {
  const params = usePolicyParams(company || null)
  const today = todayStr()
  // ⭐ 바구니 스냅샷 1건 — 통화별로 띄우면 같은 의무를 통화 수만큼 센다(F-05).
  //   오래된 판정(10영업일 초과)은 미이행으로 단정하지 않는다.
  const snap = readBasketSnapshot(params, today, bizDaysBetween)
  if (!snap || !snap.fresh || snap.suggestKRW <= 0) return null
  const days = pendingDays(snap, today, bizDaysBetween)
  if (days == null || days < 1) return null

  return (
    <div className="no-print mx-6 mt-3 px-4 py-2.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg shrink-0">
      <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">
        🧭 환율 국면 권고 미이행 — 외화 바구니{snap.lead ? `(대표 ${snap.lead})` : ''} 권고 매도 {fmtKRW(snap.suggestKRW)}
      </p>
      <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
        {days}영업일 경과 ({snap.since} 발생, 판정일 {snap.asOf})
        {snap.targetPct != null && snap.currentPct != null && <> · 목표 {snap.targetPct}% / 현재 {snap.currentPct}%</>}
        {' '}· 통화별 배분은 FX 리짐 전략 화면에서 확인·등록합니다.
      </p>
    </div>
  )
}

// ── 정책 이행 통제(세션20차 Phase 3) — 외화 매각 지시 이행 기한 배너 ─────────
// 재량 매각(정책회의 판단)/한도초과 매각 모두 "등록일+3영업일, 환율 무관 실행"이
// 원칙이므로, 기한이 임박·초과한 매각 지시를 자금일보 작성 화면에도 노출한다.
function PendingSellOrdersBanner({ company }: { company: string }) {
  const trades = useFxTradeHistory(company || null)
  const today = todayStr()
  const pending = trades.data
    .filter(t => t.direction === 'sell' && (t.status === '발의' || t.status === '승인') && t.due_date)
    .filter(t => bizDaysBetween(today, t.due_date!) <= 1)   // 내일까지 포함해 미리 경고
    .sort((a, b) => (a.due_date ?? '').localeCompare(b.due_date ?? ''))
  if (pending.length === 0) return null

  return (
    <div className="no-print mx-6 mt-3 px-4 py-2.5 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg shrink-0">
      <p className="text-xs font-semibold text-red-700 dark:text-red-300 mb-1.5">
        🔴 이행 기한 임박 · 초과 외화 매각 지시 {pending.length}건 — 환율과 무관하게 즉시 실행 필요
      </p>
      <ul className="space-y-1">
        {pending.map(t => {
          const dday = bizDaysBetween(today, t.due_date!)
          const typeLabel = orderTypeLabel(t.order_type)
          return (
            <li key={t.id} className="text-xs text-red-700 dark:text-red-300 flex items-start gap-1.5">
              <span className="shrink-0">·</span>
              <span>
                <span className="font-medium">{t.currency} {typeLabel}</span>
                <span className="text-red-500 dark:text-red-400"> — 기한 {t.due_date}</span>
                <span className="text-red-500 dark:text-red-400"> ({dday < 0 ? `D+${Math.abs(dday)} 초과` : dday === 0 ? 'D-day' : 'D-1'})</span>
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ── 외화 원장 자동 반영 대기 배너(세션26차 5일차) ──────────────────────────
// 자금일보 잔액 델타 중 아직 외화 원장(fx_lots)에 반영되지 않은 것이 있으면 안내한다.
// 실제 반영(적용 환율 입력)은 /fx-ledger 원장 탭에서만 한다 — 여기서는 존재만 알린다.
const LEDGER_CURRENCIES: FxCode[] = ['USD', 'EUR', 'JPY', 'GBP', 'CNY']
/**
 * 이 보고대상일에 **외화 원장에 기록된 거래**를 보여준다 (세션26차 13일차).
 *
 * ⭐ 왜 경고가 아니라 참고 정보인가: 실무는 거래를 실시간으로 원장에 넣고 자금현황은
 *   익일 아침에 기재한다. 두 장부는 **원천적으로 실시간 일치가 불가능**하다.
 *   그 차이를 매번 경고로 띄우면 노이즈일 뿐이라, 대신 **작성 시점에 근거를 보여준다** —
 *   "어제 USD 가 왜 100만 줄었나"를 다른 화면에 가서 찾지 않아도 된다.
 *
 * ⚠ 계좌 대체는 제외한다(같은 통화 내 이동이라 잔액이 변하지 않는다).
 * ⚠ 외화 매각은 SaleLinkPanel 이 체결을 읽어 입출금에 자동 연동한다(2026-11-30).
 *   과거 문구("상계되므로 항목 불필요")는 틀렸다 — 검증은 외화를 현재 시세로 환산해
 *   체결환율과의 차이만큼 남았고, 자금현황 행별 입출금도 비어 있었다.
 */
function LedgerDayActivityPanel({ company, txnDate }: { company: Company; txnDate: string }) {
  const { flows, loading } = useFxLedgerDayActivity(company, txnDate)
  const [open, setOpen] = useState(true)
  if (loading || flows.length === 0) return null

  return (
    <div className="no-print mx-6 mt-3 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 dark:border-sky-800 dark:bg-sky-950/20">
      <button type="button" onClick={() => setOpen(o => !o)}
        className="flex w-full items-center gap-2 text-left">
        <span className="text-xs font-semibold text-sky-800 dark:text-sky-300">
          📚 {txnDate} 외화 원장 거래 {flows.length}건
        </span>
        <span className="ml-auto text-[11px] text-sky-600 dark:text-sky-400">{open ? '접기 ▾' : '펼치기 ▸'}</span>
      </button>
      {open && (
        <>
          <p className="mt-1 text-[11px] text-sky-700 dark:text-sky-400">
            이 날 원장에 기록된 실제 거래입니다 — 아래 잔액 증감의 근거로 참고하세요.
            {txnDate >= FX_SALE_LINK_FROM
              ? '외화 매각은 아래 「외화 매각 자동 연동」으로 입출금에 반영됩니다 — 따로 입력하지 마세요.'
              : '이 날짜는 매각 자동 연동(배포일 이후) 이전이라, 매각분 입출금은 기존처럼 항목으로 입력돼 있어야 합니다.'}
          </p>
          <table className="mt-2 w-full text-[11px] tabular-nums">
            <thead>
              <tr className="text-left text-sky-600/70 dark:text-sky-500">
                <th className="font-medium">구분</th>
                <th className="font-medium">통화</th>
                <th className="text-right font-medium">금액</th>
                <th className="text-right font-medium">적용환율</th>
                <th className="font-medium">경로</th>
              </tr>
            </thead>
            <tbody className="text-gray-700 dark:text-slate-300">
              {flows.map((f, i) => (
                <tr key={i}>
                  <td className="py-0.5">
                    <span className={`rounded px-1.5 py-0.5 ${f.direction === 'in'
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                      : 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300'}`}>
                      {f.direction === 'in' ? '유입' : '유출'}
                    </span>
                  </td>
                  <td>{f.currency}</td>
                  <td className="text-right">{fmtNumber(f.amount, f.currency === 'JPY' ? 0 : 2)}</td>
                  <td className="text-right">{fmtNumber(f.rate, 2)}</td>
                  <td className="text-gray-500 dark:text-slate-400">
                    {f.direction === 'out' ? outflowTxnLabel(f.txnType) : (f.sourceType === 'interest' ? '이자 수취' : '외화 수취')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  )
}

/**
 * 외화 매각 자동 연동 (2026-11-30 · lib/fxSaleLink).
 * 보고대상일 체결을 원화 입금 + 외화 출금 두 다리로 보여준다. 읽기 전용 — 수정·삭제는
 * 외화거래명세 › 외화매도이력(체결 취소)에서 한다. 입금 계좌만 여기서 바꿀 수 있다.
 */
function SaleLinkPanel({ fills, reportDate, editable, onChangeAccount }: {
  fills: { id: string; currency: string; amount_fx: number; completed_rate: number; krw_account?: string | null }[]
  reportDate: string
  editable: boolean
  onChangeAccount: (fillId: string, account: SaleKrwAccount) => Promise<void>
}) {
  const navigate = useNavigate()
  if (fills.length === 0) return null
  return (
    <section className="rounded-xl border border-indigo-200 bg-indigo-50/60 px-5 py-3 dark:border-indigo-800 dark:bg-indigo-950/20">
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold text-indigo-800 dark:text-indigo-300">🔗 외화 매각 자동 연동 · {reportDate} 체결 {fills.length}건</h2>
        <button type="button" onClick={() => navigate('/fx-ledger?tab=orders')}
          className="ml-auto text-[11px] text-indigo-600 hover:underline dark:text-indigo-400">외화매도이력 →</button>
      </div>
      <p className="mt-1 text-[11px] text-indigo-700 dark:text-indigo-400">
        매각 지시 체결이 입출금 합계·검증에 자동으로 들어갑니다. <b>자금일보 항목으로 따로 입력하지 마세요</b>(이중 계상).
        은행 수수료로 실제 입금액이 다르면 그 차액만 항목으로 입력합니다.
      </p>
      <table className="mt-2 w-full text-xs tabular-nums">
        <thead>
          <tr className="text-left text-indigo-600/70 dark:text-indigo-500">
            <th className="font-medium">통화</th>
            <th className="text-right font-medium">외화 출금</th>
            <th className="text-right font-medium">체결환율</th>
            <th className="text-right font-medium">원화 입금</th>
            <th className="pl-4 font-medium">입금 계좌</th>
          </tr>
        </thead>
        <tbody className="text-gray-700 dark:text-slate-300">
          {fills.map(f => {
            const acct: SaleKrwAccount = isSaleKrwAccount(f.krw_account) ? f.krw_account : 'krw_demand'
            return (
              <tr key={f.id}>
                <td className="py-1">{f.currency}</td>
                <td className="text-right text-red-600 dark:text-red-400">−{fmtNumber(Number(f.amount_fx), f.currency === 'JPY' ? 0 : 2)}</td>
                <td className="text-right">{fmtNumber(Number(f.completed_rate), 2)}</td>
                <td className="text-right text-emerald-700 dark:text-emerald-400">+{saleProceedsKRW(f).toLocaleString()}</td>
                <td className="pl-4">
                  {editable ? (
                    <select value={acct} onChange={e => void onChangeAccount(f.id, e.target.value as SaleKrwAccount)}
                      className="rounded border border-indigo-200 bg-white px-1.5 py-0.5 text-xs dark:border-indigo-700 dark:bg-slate-800">
                      {SALE_KRW_ACCOUNTS.map(a => <option key={a} value={a}>{SALE_KRW_ACCOUNT_LABEL[a]}</option>)}
                    </select>
                  ) : SALE_KRW_ACCOUNT_LABEL[acct]}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}

function PendingLedgerReconcileBanner({ company }: { company: Company }) {
  const navigate = useNavigate()
  const perCurrency = LEDGER_CURRENCIES.map(code => ({
    code, ...useFxLedgerReconciliation(company, code), // eslint-disable-line react-hooks/rules-of-hooks
  }))
  const loading = perCurrency.some(c => c.loading)
  const totalCount = perCurrency.reduce((s, c) => s + c.items.length, 0)
  if (loading || totalCount === 0) return null

  return (
    <div className="no-print mx-6 mt-3 px-4 py-2.5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg shrink-0">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-semibold text-blue-800 dark:text-blue-300">
          📚 외화거래명세 미반영 증감 {totalCount}건 — 자금일보 잔액 변동이 아직 원장에 기록되지 않았습니다
        </p>
        <button onClick={() => navigate('/fx-ledger?tab=ledger')}
          className="text-xs px-2.5 py-1 border border-blue-300 dark:border-blue-700 text-blue-700 dark:text-blue-300 rounded hover:bg-blue-100 dark:hover:bg-blue-900/30 whitespace-nowrap">
          외화거래명세에서 반영 →
        </button>
      </div>
      <ul className="mt-1.5 space-y-1">
        {perCurrency.filter(c => c.items.length > 0).map(c => (
          <li key={c.code} className="text-xs text-blue-700 dark:text-blue-300">
            · {c.code} {c.items.length}건 · 합계 {fmtNumber(c.items.reduce((s, i) => s + i.amount, 0), c.code === 'JPY' ? 0 : 2)} {c.code}
            (최근 {c.items[0].date})
          </li>
        ))}
      </ul>
    </div>
  )
}

export default function DailyReportPage() {
  const { date: paramDate } = useParams<{ date?: string }>()
  const navigate = useNavigate()
  const { user, setCurrentCompany, canEdit, hasCompany } = useAuth()
  const { names: allCompanyNames } = useCompanies()
  const companyNames = allCompanyNames.filter(c => hasCompany(c))  // 권한 부여 법인만
  // 회사 컨텍스트 해석·동기화 (D2 SSOT). URL 에 :date 가 있어 basePath 자동 nav 는
  // 쓰지 않고, 법인 전환은 아래 handleCompanyChange 가 날짜까지 포함해 navigate 한다.
  const { company: resolvedCompany, paramCompany } = usePageCompany()

  // ── 날짜 모델 (docs/pages/DailyReportPage.md §0 참조) ──────────
  // 전제: daily[D] = 담당자가 D일 아침 입력 = 전일(D-1영업일) 마감잔액
  // selectedDate = 작성일 (담당자가 일보를 작성하는 날, 기본값 = 오늘) → 리포트/조회 키
  // reportDate   = 보고 대상일 = prevBizDay(selectedDate) → 라벨 표기 + 지분/국채 거래일
  //   · 마감잔액 = daily[selectedDate]            (오늘 입력 = 보고대상일 마감)
  //   · 기초잔액 = daily[prevBizDay(selectedDate)] (직전영업일 입력 = 보고대상일 기초)
  //   · 라벨은 기초·마감 모두 reportDate
  // 예) 작성일 6/10(수) → reportDate 6/9(화): 마감=daily[6/10], 기초=daily[6/9], 라벨=6/9
  const [selectedDate, setSelectedDate] = useState(
    paramDate ? snapToBizDay(paramDate) : snapToBizDay(todayStr())
  )
  const reportDate = useMemo(() => prevBizDay(selectedDate), [selectedDate])
  const maxWriteDate = snapToBizDay(todayStr())  // 작성일 상한 = 오늘(또는 직전영업일)

  // daily 입력된 영업일 목록 (캘린더 dot 표시용)
  const [availableDates, setAvailableDates] = useState<Set<string>>(new Set())
  useEffect(() => {
    supabase
      .from('daily')
      .select('date')
      .eq('company', resolvedCompany)
      .then(({ data }) => setAvailableDates(new Set((data ?? []).map(r => r.date as string))))
  }, [resolvedCompany])

  const dr      = useDailyReport()
  const ac      = useApprovalConfig(resolvedCompany)
  const summary = useDailyReportSummary()
  const itemHook = useDailyReportItems()

  // ── 외화 항목 ↔ 외화거래명세(원장) 항목 단위 반영 (2026-11-25) ─────────────
  //   같은 외화 거래를 자금일보와 외화거래명세에 두 번 입력하던 것을 없앤다.
  //   항목에 환율이 있으면 그 항목 그대로 원장에 반영하고, 고치거나 지우면 원장도 따라간다.
  //   ⚠ 사용자 입력 경로(onAdd/onUpdate/onRemove)만 동기화한다 — 평가손익 자동기재는
  //     원장 대상이 아니라(lib/fxReportItemLedger) 아래 래퍼를 거치지 않는다.
  const toast = useToast()
  const fxItemIds = useMemo(
    () => itemHook.items.filter(i => isLedgerCategory(i)).map(i => i.id),
    [itemHook.items])
  const ledger = useReportItemLedger(fxItemIds)
  const ledgerBy = user?.label ?? user?.code ?? 'unknown'

  // ── 외화 매각 체결 → 입출금 자동 연동 (2026-11-30 · lib/fxSaleLink) ────────────
  //   항목을 만들지 않고 보고대상일 체결을 읽어 집계·검증에만 더한다(원장 이중 소진 차단).
  const sale = useFxSaleFills(resolvedCompany, reportDate)
  const saleFlows = useMemo(() => saleLinkFlows(sale.fills), [sale.fills])

  /** 원장 반영 결과를 알린다 — 실패해도 자금일보 항목 저장은 유지된다 */
  const reportLedgerResult = useCallback((err: string | null, okMsg: string | null) => {
    if (err) toast.error(`외화거래명세 반영: ${err}`, 7000)
    else if (okMsg) toast.success(okMsg)
  }, [toast])

  const addItemWithLedger = useCallback(async (input: Parameters<typeof itemHook.addItem>[1]) => {
    // ensureReport 는 아래에 선언된 함수 선언문이라 호이스팅된다(호출 시점에는 정의돼 있다)
    const rid = dr.report?.id ?? await ensureReport()
    if (!rid) return null
    const id = await itemHook.addItem(rid, input)
    if (id && isLedgerCategory(input) && input.fx_rate != null && input.fx_rate > 0) {
      const err = await ledger.sync(id, reportDate, ledgerBy)
      const acct = input.fx_account_type ? ` · ${REPORT_ITEM_FX_ACCOUNT_LABEL[input.fx_account_type]}` : ''
      reportLedgerResult(err, `외화거래명세에 반영했습니다 (${input.currency}${acct} · 거래일 ${reportDate})`)
    }
    return id
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dr.report?.id, itemHook, ledger, reportDate, ledgerBy, reportLedgerResult])

  const updateItemWithLedger = useCallback(async (id: string, patch: Parameters<typeof itemHook.updateItem>[1]) => {
    const before = itemHook.items.find(i => i.id === id)
    const ok = await itemHook.updateItem(id, patch)
    if (!ok || !before) return
    const after = { ...before, ...patch }
    // 반영 대상이었거나 반영 대상이 된 항목만 — 금액·환율·통화·카테고리가 바뀌면 원장도 다시 맞춘다
    if (isLedgerCategory(before) || isLedgerCategory(after)) {
      // fx_account_type — 계좌구분을 바꾸면 이전 계좌 반영을 되돌리고 새 계좌로 다시 반영한다
      const touched = ['amount', 'fx_rate', 'fx_account_type', 'currency', 'category', 'direction'].some(k => k in patch)
      if (!touched && !ledger.reflected.has(id)) return
      const err = await ledger.sync(id, reportDate, ledgerBy)
      reportLedgerResult(err, after.fx_rate ? '외화거래명세도 함께 수정했습니다' : null)
    }
  }, [itemHook, ledger, reportDate, ledgerBy, reportLedgerResult])

  const removeItemWithLedger = useCallback(async (id: string) => {
    // ⚠ 원장 반영을 먼저 되돌린다. 되돌리지 못하면(이미 처분된 유입 등) 항목을 지우지 않는다 —
    //   항목만 사라지고 원장에 유입이 남으면 두 장부가 조용히 갈라진다.
    // ⚠ "반영됨" 화면 상태만 믿지 않는다 — 외화 항목이면 항상 서버에 되돌리기를 요청한다
    //   (반영된 게 없으면 서버가 아무것도 하지 않는다). 2026-11-27: 화면 상태가 늦게 갱신돼
    //   되돌리기를 건너뛰고 외화거래명세에 내역이 남은 실사례.
    //   서버도 항목 삭제 시 같은 되돌리기를 한다(docs/db/fx_report_item_delete_sync.sql).
    const target = itemHook.items.find(i => i.id === id)
    if (ledger.reflected.has(id) || (target && isLedgerCategory(target))) {
      const err = await ledger.sync(id, reportDate, ledgerBy, true)
      if (err) { reportLedgerResult(err, null); return }
    }
    await itemHook.removeItem(id)
  }, [itemHook, ledger, reportDate, ledgerBy, reportLedgerResult])

  // 법인/날짜 변경 시 일보 조회
  // 리포트·daily 조회는 작성일(selectedDate) 기준:
  //   · 마감잔액 = daily[selectedDate]            (오늘 입력 = 보고대상일 마감)
  //   · 기초잔액 = daily[prevBizDay(selectedDate)] (직전영업일 입력)  ← 훅 내부 처리
  useEffect(() => {
    void dr.fetchReport(resolvedCompany, selectedDate)
    void ac.fetch()
    void summary.fetch(resolvedCompany, selectedDate)
  }, [resolvedCompany, selectedDate]) // eslint-disable-line react-hooks/exhaustive-deps

  // 일보 report_id 확정 시 아이템 로드
  useEffect(() => {
    if (dr.report?.id) {
      void itemHook.fetchItems(dr.report.id)
    } else {
      itemHook.setExternalItems([])
    }
  }, [dr.report?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // URL 동기화
  useEffect(() => {
    if (paramCompany !== resolvedCompany || paramDate !== selectedDate) {
      navigate(`/daily-report/${resolvedCompany}/${selectedDate}`, { replace: true })
    }
  }, [resolvedCompany, selectedDate]) // eslint-disable-line react-hooks/exhaustive-deps

  // 법인 탭 전환
  function handleCompanyChange(c: Company) {
    setCurrentCompany(c)
    navigate(`/daily-report/${c}/${selectedDate}`, { replace: true })
  }

  // ── 이슈1: Δ 클릭 → 입출금 항목 prefill ────────────────────
  const [prefillIn,  setPrefillIn]  = useState<PrefillPayload | null>(null)
  const [prefillOut, setPrefillOut] = useState<PrefillPayload | null>(null)

  function handleDeltaClick(payload: PrefillPayload) {
    if (payload.direction === 'in') setPrefillIn(payload)
    else setPrefillOut(payload)
  }

  // ── itemHook.items 기반 실시간 itemSums (summary.itemSums는 stale) ──
  const liveItemSums = useMemo((): ItemSums => {
    const krwAmt = (i: { amount: number; amount_krw: number | null; currency: string }) =>
      i.amount_krw ?? summary.toKRW(i.amount, i.currency)

    const byAccount:    Record<string, { inKrw: number; outKrw: number; inRaw: number; outRaw: number }> = {}
    const byEquityName: Record<string, { inKrw: number; outKrw: number }> = {}
    const byBondLabel:  Record<string, { inKrw: number; outKrw: number }> = {}
    // 운용자금·차입금 행별 귀속: linked_id 로 원천 레코드를 찾아 해당 그룹 라벨에 더한다.
    // (과거에는 product==='정기예금' 행에만 전액을 하드코딩으로 붙여, 중금채·MMF 등
    //  다른 행은 입출금 칸이 구조적으로 항상 0 이었다)
    const byInvestLabel: Record<string, { inKrw: number; outKrw: number }> = {}
    const byLoanLabel:   Record<string, { inKrw: number; outKrw: number }> = {}
    const byEquityFlow:  Record<string, { inKrw: number; outKrw: number }> = {}
    const bump = (
      bucket: Record<string, { inKrw: number; outKrw: number }>,
      label: string | undefined, dir: 'in' | 'out', krw: number,
    ) => {
      if (!label) return
      if (!bucket[label]) bucket[label] = { inKrw: 0, outKrw: 0 }
      if (dir === 'in') bucket[label].inKrw  += krw
      else              bucket[label].outKrw += krw
    }

    for (const item of itemHook.items) {
      const acct = item.account_type
      if (acct) {
        if (!byAccount[acct]) byAccount[acct] = { inKrw: 0, outKrw: 0, inRaw: 0, outRaw: 0 }
        if (item.direction === 'in') { byAccount[acct].inKrw  += krwAmt(item); byAccount[acct].inRaw  += item.amount }
        else                         { byAccount[acct].outKrw += krwAmt(item); byAccount[acct].outRaw += item.amount }
      }
      // 운용자금 잔액 관점: 신규집행=입금↑, 회수/해지=출금↓ (현금 방향과 반대)
      if (item.linked_type === 'investment' && item.linked_id) {
        const label = summary.investLabelById[item.linked_id]
        if (item.category === 'invest_execute') bump(byInvestLabel, label, 'in',  krwAmt(item))
        if (item.category === 'invest_return')  bump(byInvestLabel, label, 'out', krwAmt(item))
      }
      // 지분 매입·매도도 같은 잔액 관점 — 과거엔 지분 매입이 '정기예금' 행 입금액으로 잘못 표시됐다
      if (item.linked_type === 'equity' && item.linked_id) {
        const name = summary.equityNameById[item.linked_id]
        if (item.category === 'invest_execute') bump(byEquityFlow, name, 'in',  krwAmt(item))
        if (item.category === 'invest_return')  bump(byEquityFlow, name, 'out', krwAmt(item))
      }
      // 차입금 잔액 관점: 실행=입금↑, 상환=출금↓
      if (item.linked_type === 'loan' && item.linked_id) {
        const label = summary.loanLabelById[item.linked_id]
        if (item.category === 'loan_drawdown')  bump(byLoanLabel, label, 'in',  krwAmt(item))
        if (item.category === 'loan_repayment') bump(byLoanLabel, label, 'out', krwAmt(item))
      }
      const isEval = item.category === 'invest_eval_in' || item.category === 'invest_eval_out'
      if (isEval) {
        const raw = item.memo?.startsWith('@auto:') ? item.memo.slice(6) : (item.memo ?? '기타')
        if (raw.startsWith('bond:')) {
          const label = raw.slice(5)
          if (!byBondLabel[label]) byBondLabel[label] = { inKrw: 0, outKrw: 0 }
          if (item.direction === 'in') byBondLabel[label].inKrw  += krwAmt(item)
          else                         byBondLabel[label].outKrw += krwAmt(item)
        } else {
          if (!byEquityName[raw]) byEquityName[raw] = { inKrw: 0, outKrw: 0 }
          if (item.direction === 'in') byEquityName[raw].inKrw  += krwAmt(item)
          else                         byEquityName[raw].outKrw += krwAmt(item)
        }
      }
    }

    // 외화 매각 연동 행 — 원화 입금은 지정 계좌, 외화 출금은 해당 통화 행
    let saleIn = 0, saleOut = 0
    for (const f of saleFlows) {
      const krw = f.amountKrw ?? summary.toKRW(f.amount, f.currency)
      if (!byAccount[f.account]) byAccount[f.account] = { inKrw: 0, outKrw: 0, inRaw: 0, outRaw: 0 }
      if (f.direction === 'in') { byAccount[f.account].inKrw += krw; byAccount[f.account].inRaw += f.amount; saleIn += krw }
      else                      { byAccount[f.account].outKrw += krw; byAccount[f.account].outRaw += f.amount; saleOut += krw }
    }

    return {
      // invest_eval은 현금 이동 없으므로 운전자금 opIn/opOut에서 제외
      opIn:      saleIn  + itemHook.items.filter(i => i.direction === 'in'  && i.category !== 'invest_eval_in' ).reduce((s, i) => s + krwAmt(i), 0),
      opOut:     saleOut + itemHook.items.filter(i => i.direction === 'out' && i.category !== 'invest_eval_out').reduce((s, i) => s + krwAmt(i), 0),
      // ⚠ 지분(linked_type='equity')은 운용자금이 아니라 지분·장기투자 섹션 소속이므로 제외한다
      investIn:  itemHook.items.filter(i => i.direction === 'out' && i.category === 'invest_execute' && i.linked_type !== 'equity').reduce((s, i) => s + krwAmt(i), 0),
      investOut: itemHook.items.filter(i => i.direction === 'in'  && i.category === 'invest_return'  && i.linked_type !== 'equity').reduce((s, i) => s + krwAmt(i), 0),
      loanIn:    itemHook.items.filter(i => i.direction === 'in'  && i.category === 'loan_drawdown' ).reduce((s, i) => s + krwAmt(i), 0),
      loanOut:   itemHook.items.filter(i => i.direction === 'out' && i.category === 'loan_repayment').reduce((s, i) => s + krwAmt(i), 0),
      evalIn:    itemHook.items.filter(i => i.category === 'invest_eval_in' ).reduce((s, i) => s + krwAmt(i), 0),
      evalOut:   itemHook.items.filter(i => i.category === 'invest_eval_out').reduce((s, i) => s + krwAmt(i), 0),
      byAccount,
      byEquityName,
      byBondLabel,
      byInvestLabel,
      byLoanLabel,
      byEquityFlow,
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemHook.items, saleFlows, summary.toKRW, summary.investLabelById, summary.loanLabelById, summary.equityNameById])

  // 활성 계좌 목록 (daily 데이터에서 추출)
  const activeAccounts = useMemo(() => {
    const base = ['krw_demand', 'krw_govt', 'krw_mmda']
    const codes = ['usd', 'eur', 'jpy', 'gbp', 'cny']
    for (const code of codes) {
      const key = `fx_${code}` as keyof DailyRecord
      const p   = (summary.prevDaily?.[key] as number) ?? 0
      const c   = (summary.currDaily?.[key] as number) ?? 0
      if (p > 0 || c > 0) base.push(`fx_${code}`)
    }
    return base
  }, [summary.prevDaily, summary.currDaily])

  // ── 지분 평가손익 자동 기재 ──────────────────────────────────
  // 조건: 전일/당일 수량 동일 + 평가금액 변동 → invest_eval_in/out 자동 생성
  // memo = '@auto:{종목명}' → 이 prefix로 자동항목 추적
  // 재발 방지 설계:
  //   1) autoRunningRef — 비동기 IIFE 동시 실행 차단 (다중 렌더링 시 race 방지)
  //   2) seedKey에 resolvedCompany 포함 — 법인 전환 시 재실행 허용
  //   3) DB 직접 조회 — itemHook.items stale 상태 무관하게 정확한 중복 확인
  //   4) 동일 memo 중복 행 발견 시 최신 1건만 남기고 나머지 즉시 삭제
  const autoSeedRef    = useRef('')
  const autoRunningRef = useRef(false)

  // ⚠️ 자동기재 effect가 memoized 배열 참조 변화에 매 렌더 재실행되어 무한 루프
  // (Maximum update depth)를 일으키지 않도록, 배열은 ref로 최신값만 보관하고
  // effect deps는 안정적인 primitive(report id·법인·날짜·loading)로만 구성한다.
  const equityGroupsLatest = useRef(summary.equityGroups)
  // eslint-disable-next-line react-hooks/refs
  equityGroupsLatest.current = summary.equityGroups   // latest-value 패턴: 렌더마다 갱신, effect 재실행 없음
  const investGroupsLatest = useRef(summary.investGroups)
  // eslint-disable-next-line react-hooks/refs
  investGroupsLatest.current = summary.investGroups

  useEffect(() => {
    if (summary.loading) return
    if (!canEdit()) return  // 조회-쓰기 분리: viewer 는 자동기재(DB write) 미수행
    // ⚠ 승인 완료 일보에는 자동기재하지 않는다 — 과거엔 열기만 해도 승인된 일보의 자동항목이
    //   바뀔 수 있었다. 서버도 막는다(daily_report_approval_withdraw.sql, 2026-11-26).
    if (dr.report?.status === 'approved') return
    const groups = equityGroupsLatest.current
    if (groups.length === 0) return

    const candidates = groups.filter(g =>
      g.currShares === g.prevShares && Math.abs(g.totalValue - g.prevValue) >= 1
    )
    // 후보도 없고 기존 일보도 없으면 정리 대상 자체가 없음 → skip
    // (후보가 없어도 일보가 있으면 stale 자동항목 정리를 위해 진행)
    if (!candidates.length && !dr.report?.id) return
    if (autoRunningRef.current) return  // 이미 실행 중 → skip

    autoRunningRef.current = true

    void (async () => {
      try {
        // report가 없으면 자동 생성 (후보가 있을 때만 — 정리만 필요하면 일보 없음=대상 없음)
        let reportId = dr.report?.id
        if (!reportId) {
          if (!candidates.length) return
          const created = await dr.saveReport(resolvedCompany, selectedDate, {})
          reportId = created?.id ?? undefined
          if (!reportId) return
          await itemHook.fetchItems(reportId)
        }

        const seedKey = `${reportId}:${resolvedCompany}:${selectedDate}`
        if (autoSeedRef.current === seedKey) return  // 이미 처리됨
        autoSeedRef.current = seedKey

        // DB에서 @auto: 항목 전체 조회 (created_at 포함해 중복 정리용)
        const { data: dbItems } = await supabase
          .from('daily_report_items')
          .select('id, memo, amount, direction, created_at')
          .eq('report_id', reportId)
          .like('memo', '@auto:%')
          .order('created_at', { ascending: false })

        // 동일 memo 중복 행 정리: 최신 1건만 유지, 나머지 삭제
        const byMemo = new Map<string, Array<{ id: string; memo: string; amount: number; direction: string }>>()
        for (const item of dbItems ?? []) {
          const key = item.memo as string
          if (!byMemo.has(key)) byMemo.set(key, [])
          byMemo.get(key)!.push(item as { id: string; memo: string; amount: number; direction: string })
        }
        const dupIds: string[] = []
        const cleanMap = new Map<string, { id: string; memo: string; amount: number; direction: string }>()
        for (const [memo, rows] of byMemo) {
          // rows는 created_at 내림차순 → index 0이 최신
          cleanMap.set(memo, rows[0])
          for (const dup of rows.slice(1)) dupIds.push(dup.id)
        }
        if (dupIds.length > 0) {
          // removeItem(REST) 가 DB 삭제 + 로컬 state 제거를 함께 처리 (중복 supabase 삭제 제거)
          for (const id of dupIds) await itemHook.removeItem(id)
        }

        // 🆕 현재 유효 후보가 아닌 지분 자동항목 제거 — 평가변동이 0으로 돌아갔거나
        //    수량이 변동된 종목의 과거 @auto 항목이 유령으로 남는 것을 차단.
        //    (국채 @auto:bond:%는 별도 effect가 관리하므로 건드리지 않음)
        const validKeys = new Set(candidates.map(g => `@auto:${g.name}`))
        for (const [memo, row] of Array.from(cleanMap)) {
          if (memo.startsWith('@auto:bond:')) continue
          if (!validKeys.has(memo)) {
            await itemHook.removeItem(row.id)
            cleanMap.delete(memo)
          }
        }

        // insert / update
        for (const g of candidates) {
          const diff    = g.totalValue - g.prevValue
          const autoKey = `@auto:${g.name}`
          const existing = cleanMap.get(autoKey)

          const { direction: correctDir, category: correctCat } = evalFlow(diff)

          if (existing) {
            // direction / category 도 함께 검증 — 이전 오류로 잘못 저장된 경우 수정
            const needsUpdate =
              Math.abs(existing.amount - Math.abs(diff)) >= 1 ||
              existing.direction !== correctDir
            if (needsUpdate) {
              await itemHook.updateItem(existing.id, {
                direction:  correctDir,
                category:   correctCat,
                amount:     Math.abs(diff),
                amount_krw: Math.abs(diff),
              })
            }
          } else {
            await itemHook.addItem(reportId, {
              direction:  correctDir,
              category:   correctCat,
              amount:     Math.abs(diff),
              currency:   'KRW',
              amount_krw: Math.abs(diff),
              memo:       autoKey,
            })
          }
        }
      } finally {
        autoRunningRef.current = false
      }
    })()
  }, [dr.report?.id, dr.report?.status, resolvedCompany, selectedDate, summary.loading]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── 국채 평가손익 자동 기재 ──────────────────────────────────
  // 조건: 기초(prev) / 마감(curr) bondQty 동일 + 평가금액 변동
  // memo = '@auto:bond:{채권명}'
  const autoSeedBondRef    = useRef('')
  const autoRunningBondRef = useRef(false)

  useEffect(() => {
    if (summary.loading) return
    if (!canEdit()) return  // 조회-쓰기 분리: viewer 는 자동기재(DB write) 미수행
    if (dr.report?.status === 'approved') return   // 승인 완료 일보는 자동기재 금지(위와 같은 이유)

    const bondCandidates = investGroupsLatest.current.filter(g =>
      g.isBondGroup === true &&
      g.prevKrw !== undefined &&
      g.bondQtyMatch === true &&
      Math.abs(g.totalKrw - (g.prevKrw ?? g.totalKrw)) >= 1
    )
    // 후보도 없고 기존 일보도 없으면 정리 대상 자체가 없음 → skip
    if (!bondCandidates.length && !dr.report?.id) return
    if (autoRunningBondRef.current) return

    autoRunningBondRef.current = true

    void (async () => {
      try {
        let reportId = dr.report?.id
        if (!reportId) {
          if (!bondCandidates.length) return
          const created = await dr.saveReport(resolvedCompany, selectedDate, {})
          reportId = created?.id ?? undefined
          if (!reportId) return
          await itemHook.fetchItems(reportId)
        }

        const seedKey = `bond:${reportId}:${resolvedCompany}:${selectedDate}`
        if (autoSeedBondRef.current === seedKey) return
        autoSeedBondRef.current = seedKey

        const { data: dbItems } = await supabase
          .from('daily_report_items')
          .select('id, memo, amount, direction, created_at')
          .eq('report_id', reportId)
          .like('memo', '@auto:bond:%')
          .order('created_at', { ascending: false })

        const existing = new Map<string, { id: string; amount: number; direction: string }>()
        for (const row of dbItems ?? []) {
          if (!existing.has(row.memo as string))
            existing.set(row.memo as string, {
              id: row.id as string,
              amount: row.amount as number,
              direction: row.direction as string,
            })
        }

        // 🆕 현재 유효 후보가 아닌 국채 자동항목 제거 (평가변동 0 복귀·수량변동 등)
        const validBondKeys = new Set(bondCandidates.map(g => `@auto:bond:${g.label}`))
        for (const [memo, ex] of Array.from(existing)) {
          if (!validBondKeys.has(memo)) {
            await itemHook.removeItem(ex.id)
            existing.delete(memo)
          }
        }

        for (const g of bondCandidates) {
          const diff    = g.totalKrw - (g.prevKrw ?? g.totalKrw)
          const autoKey = `@auto:bond:${g.label}`
          const ex      = existing.get(autoKey)
          const flow    = evalFlow(diff)

          if (ex) {
            // ⚠ direction 도 함께 검증한다. 금액만 갱신하면 평가이익(in)으로 만들어진
            //   항목이 평가손실로 뒤집혀도 입금액에 남는다(2026-09-16 실사고 — 국고
            //   02625-5503(25-2) 평가 −30,479,828 이 입금액으로 표시).
            const needsUpdate =
              Math.abs(ex.amount - Math.abs(diff)) >= 1 ||
              ex.direction !== flow.direction
            if (needsUpdate) {
              await itemHook.updateItem(ex.id, {
                direction:  flow.direction,
                category:   flow.category,
                amount:     Math.abs(diff),
                amount_krw: Math.abs(diff),
              })
            }
          } else {
            await itemHook.addItem(reportId, {
              direction:  flow.direction,
              category:   flow.category,
              amount:     Math.abs(diff),
              currency:   'KRW',
              amount_krw: Math.abs(diff),
              memo:       autoKey,
            })
          }
        }
      } finally {
        autoRunningBondRef.current = false
      }
    })()
  }, [dr.report?.id, dr.report?.status, resolvedCompany, selectedDate, summary.loading]) // eslint-disable-line react-hooks/exhaustive-deps

  const status = dr.report?.status ?? 'draft'
  // 마지막 반려 또는 승인 취소 — 재상신 후에도 "무엇 때문에 되돌아갔는지" 를 보여줘야 한다
  const lastReject = [...dr.approvals].reverse().find(a => RESET_ACTIONS.has(a.action)) ?? null
  const lastIsWithdraw = lastReject?.action === 'withdraw'
  const badge  = status === 'rejected' && lastIsWithdraw
    ? { label: '● 승인 취소', cls: 'text-orange-700 bg-orange-50 dark:bg-orange-900/30' }
    : (STATUS_LABEL[status] ?? STATUS_LABEL.draft)
  const isReadOnly = status === 'approved'
  const canSubmit  = status === 'draft' || status === 'rejected'
  // ⭐ 결재 진행 판정은 전부 lib/approvalFlow 를 거친다(SSOT).
  //   버튼 노출·자동 승인·메일 수신자 세 곳이 같은 규칙을 봐야 한다 — 메일은 SQL 이라
  //   함수를 공유 못 하므로 docs/db/approval_parallel_stage.sql 에 같은 규칙을 적어 뒀다.
  //   한쪽만 고치면 "버튼은 안 보이는데 메일은 오는" 상태가 된다.
  // ⚠ 반려 이후의 승인만 유효하다 — 재상신하면 전원 다시 승인한다(B안, 2026-11-05).
  //   로그는 지우지 않고 판정만 바꾼다. 같은 규칙이 메일 RPC 에도 있다
  //   (docs/db/approval_resubmit_reset.sql) — 한쪽만 고치면 재상신 후
  //   이미 승인했던 사람에게 결재 요청이 가지 않는다.
  const approvedSteps = validApprovedSteps(dr.approvals)
  const resetByReject = lastReject != null && dr.approvals.some(
    a => a.action === 'approve' && a.created_at < lastReject.created_at,
  )
  const stageGroups   = groupByStage(ac.config)
  const gate = evaluateApproveGate({
    config: ac.config,
    approvedSteps,
    status,
    userCode: user?.code,
    isMaster: user?.role === 'master',
    canApproveFlag: user?.can_approve !== false,
  })
  const myApproveStep        = gate.mine?.step
  const curStage             = gate.stage
  const canApprove           = gate.canApprove
  const approveBlockedReason = gate.reason
  // 승인 취소 — 최종 차수 결재자·관리자(서버 RPC 가 같은 조건을 다시 확인한다)
  const withdrawGate = evaluateWithdrawGate({
    config: ac.config,
    status,
    userCode: user?.code,
    isMaster: user?.role === 'master',
    canApproveFlag: user?.can_approve !== false,
  })

  // 상신과 동시에 자동 승인할 슬롯 — 상신자 본인이 결재자인 슬롯.
  // 같은 사람이 상신 직후 자기 단계를 한 번 더 눌러야 하는 무의미한 절차를 없앤다.
  // ⚠ 병렬 차수에서는 본인 슬롯만 처리한다 — 동료 검토를 건너뛰지 않는다.
  //   결재선에 있다는 것만으로는 부족하고 승인 권한(can_approve)도 있어야 한다
  //   (수동 승인과 같은 기준). 권한이 없으면 '결재 중'으로 남고
  //   그 이유는 approveBlockedReason 이 표시한다.
  const autoApproveSteps = autoApproveStepsOnSubmit({
    config: ac.config,
    userCode: user?.code,
    isMaster: user?.role === 'master',
    canApproveFlag: user?.can_approve !== false,
  })
  const autoApproveLabel = autoApproveSteps.length ? `${autoApproveSteps.join('·')}단계` : null

  // ── 모달 상태 ────────────────────────────────────────────────
  const [approveModal, setApproveModal] = useState<{ comment: string } | null>(null)
  const [rejectModal,  setRejectModal]  = useState<{ comment: string } | null>(null)
  const [withdrawModal, setWithdrawModal] = useState<{ comment: string; error: string | null } | null>(null)
  const [configModal,  setConfigModal]  = useState(false)
  const [cfgForm, setCfgForm] = useState({ step: '', stage: '', role_label: '', approver_code: '' })
  // step 은 결재자 슬롯 고유번호다 — 기존 번호를 재입력하면 그 결재자가 교체된다.
  // 같은 차수에 나란히 추가하려면 '빈 번호'여야 한다(2026-11-05 리포트).
  const cfgNextFreeStep = (() => {
    const used = new Set(ac.config.map(c => c.step))
    let n = 1; while (used.has(n)) n++; return n
  })()
  const cfgCollision = cfgForm.step.trim()
    ? (ac.config.find(c => c.step === parseInt(cfgForm.step)) ?? null)
    : null
  const [actionBusy, setActionBusy] = useState(false)

  // ── CMS 증빙 첨부 상태 ───────────────────────────────────────
  const attachHook = useDailyReportAttachments()
  const [attachments,    setAttachments]    = useState<Awaited<ReturnType<typeof attachHook.listByReport>>>([])
  const [cmsVerifyPdfs,  setCmsVerifyPdfs]  = useState<{ fileName: string; url: string }[] | null>(null)
  const [cmsInitialIdx,  setCmsInitialIdx]  = useState(0)
  const [cmsVerifyKey,   setCmsVerifyKey]   = useState(0)  // 재팝업 강제 재마운트용
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 리포트 ID가 생기면 첨부파일 목록 로드
  useEffect(() => {
    if (!dr.report?.id) { setAttachments([]); return }
    void attachHook.listByReport(dr.report.id).then(setAttachments)
  }, [dr.report?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  async function handleCmsUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file || !resolvedCompany) return
    let reportId: string | null | undefined = dr.report?.id
    if (!reportId) {
      reportId = await ensureReport()
      if (!reportId) return
    }
    const att = await attachHook.upload(file, reportId as string, resolvedCompany, reportDate, user?.code ?? 'unknown')
    if (att) setAttachments(prev => [att, ...prev])
    e.target.value = ''
  }

  async function handleCmsVerifyOpen(storagePath: string) {
    // 업로드된 모든 증빙 PDF의 signed URL을 한 번에 확보 → 모달에서 탭 전환하며 대사
    const sources = await Promise.all(
      attachments.map(async a => ({ fileName: a.file_name, url: await attachHook.getSignedUrl(a.storage_path) })),
    )
    const valid = sources.filter((s): s is { fileName: string; url: string } => !!s.url)
    if (valid.length === 0) return
    const idx = Math.max(0, attachments.findIndex(a => a.storage_path === storagePath))
    setCmsVerifyPdfs(valid)
    setCmsInitialIdx(idx)
    setCmsVerifyKey(k => k + 1)  // 재팝업 시에도 강제 재마운트
  }

  async function handleCmsDelete(att: (typeof attachments)[0]) {
    if (!confirm(`"${att.file_name}" 파일을 삭제하시겠습니까?`)) return
    await attachHook.remove(att)
    setAttachments(prev => prev.filter(a => a.id !== att.id))
  }

  // ── 검증 로직 (useMemo — 상신 버튼 조건 공유) ────────────────
  // 환율 기준 통일: 항목 amount_krw(저장 시점 환율) vs daily.fx_krw(InputPage 저장 시점 환율)의
  // 기준 불일치로 FX 환율 변동분만큼 차이 발생 → 현재 시세로 모두 재계산하여 통일.
  const validation = useMemo(() => {
    // FX 항목: 현재 시세로 재계산 (저장된 amount_krw 대신 현재 환율 적용)
    const krwAmt = (i: { amount: number; currency: string; amount_krw: number | null }) => {
      if (i.currency && i.currency !== 'KRW') return summary.toKRW(i.amount, i.currency)
      return i.amount_krw ?? i.amount
    }
    // 외화 매각 연동 — 원화 다리는 확정 매각대금, 외화 다리는 잔액 증감과 같은 현재 시세
    const saleKrw = (dir: 'in' | 'out') => saleFlows.filter(f => f.direction === dir)
      .reduce((s, f) => s + (f.amountKrw ?? summary.toKRW(f.amount, f.currency)), 0)
    const inTotal  = saleKrw('in')  + itemHook.items.filter(i => i.direction === 'in'  && i.category !== 'invest_eval_in' ).reduce((s, i) => s + krwAmt(i), 0)
    const outTotal = saleKrw('out') + itemHook.items.filter(i => i.direction === 'out' && i.category !== 'invest_eval_out').reduce((s, i) => s + krwAmt(i), 0)
    // 잔액 증감: daily.fx_krw(저장값) 대신 raw FX 필드 × 현재 시세로 재계산
    const calcAtCurrentRate = (d: DailyRecord | null): number => {
      if (!d) return 0
      const FX_FIELDS: [string, string][] = [['fx_usd','USD'],['fx_eur','EUR'],['fx_jpy','JPY'],['fx_gbp','GBP'],['fx_cny','CNY']]
      const fxKrw = FX_FIELDS.reduce((s, [f, c]) => s + summary.toKRW((d as unknown as Record<string,number>)[f] ?? 0, c), 0)
      return (d.krw_demand ?? 0) + (d.krw_govt ?? 0) + (d.krw_mmda ?? 0) + fxKrw
    }
    const prevKRW = calcAtCurrentRate(summary.prevDaily)
    const currKRW = calcAtCurrentRate(summary.currDaily)
    const delta   = currKRW - prevKRW
    const diff    = inTotal - outTotal - delta
    const hasData = inTotal > 0 || outTotal > 0
    const isValid = hasData && Math.abs(diff) < 1
    return { inTotal, outTotal, prevKRW, currKRW, delta, diff, hasData, isValid }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemHook.items, saleFlows, summary.prevDaily, summary.currDaily, summary.toKRW])

  // ── 액션 핸들러 ──────────────────────────────────────────────
  async function handleSubmit() {
    if (!validation.isValid || !user) return
    setActionBusy(true)
    // report 없으면 먼저 생성 — 생성된 id 를 그대로 넘긴다.
    // (훅 콜백의 클로저는 방금 만든 report 를 아직 모른다 → 넘기지 않으면 최초 상신이 실패)
    let reportId = dr.report?.id
    if (!reportId) reportId = (await dr.saveReport(resolvedCompany, selectedDate, {}))?.id
    if (!reportId) { setActionBusy(false); return }
    const submitted = await dr.submitReport(user.code, user.label ?? user.code, reportId)
    // 상신자 == 결재자면 그 단계(들)를 자동 승인한다 — 같은 사람이 상신 직후
    // 자기 단계를 한 번 더 눌러야 하는 무의미한 단계를 없앤다.
    // ⚠ 결재선에 있다는 것만으로는 부족하고 승인 권한(can_approve)도 있어야 한다
    //   — 수동 승인(canApprove)과 같은 기준을 쓴다. 권한이 없으면 자동 승인도 하지
    //   않고 '결재 중'으로 남으며, 그 이유는 approveBlockedReason 이 표시한다.
    if (submitted && autoApproveSteps.length) {
      // ⚠ 확정 판정은 "마지막 단계인가"가 아니라 "이걸로 전부 채워지는가"다 —
      //   병렬 최종 차수에 결재자가 둘이면 먼저 누른 사람이 확정시켜 버린다.
      const done = new Set(approvedSteps)
      for (const st of autoApproveSteps) {
        const isFinal = isFinalApproval(ac.config, done, st)
        const ok = await dr.approveReport(
          st, user.code, user.label ?? user.code,
          '상신자 = 결재자 본인 — 상신과 동시에 자동 승인', isFinal, reportId,
        )
        if (!ok) break   // 실패하면 뒤 단계까지 승인된 것처럼 남기지 않는다
        done.add(st)
      }
    }
    // 자동 승인까지 끝난 뒤 호출한다 — '지금 차례'가 확정된 상태여야
    // 서버가 올바른 다음 결재자를 고른다.
    if (submitted) notifyApprovalTurn(reportId)
    setActionBusy(false)
  }

  async function handleApprove() {
    if (!user) return
    setActionBusy(true)
    // 승인 슬롯: 본인 슬롯이 우선. 결재선에 없는 master 는 현재 차수의 미승인 슬롯을 대행.
    const proxy = curStage == null ? undefined : pendingInStage(ac.config, approvedSteps, curStage)[0]?.step
    const step  = myApproveStep ?? proxy ?? 1
    // ⚠ "마지막 단계인가"가 아니라 "이 승인으로 전부 채워지는가"로 판단한다 —
    //   병렬 차수에서는 먼저 누른 사람이 확정시키면 안 된다.
    const isFinal = isFinalApproval(ac.config, approvedSteps, step)
    const ok = await dr.approveReport(step, user.code, user.label ?? user.code, approveModal?.comment || undefined, isFinal)
    // 다음 단계 결재자에게 요청 메일. 최종 승인이면 서버가 '대상 없음'으로 판단해 발송하지 않는다.
    if (ok) notifyApprovalTurn(dr.report?.id)
    setApproveModal(null)
    setActionBusy(false)
  }

  async function handleReject() {
    if (!user || !rejectModal?.comment.trim()) return
    setActionBusy(true)
    const step = myApproveStep ?? 1
    await dr.rejectReport(step, user.code, user.label ?? user.code, rejectModal.comment)
    setRejectModal(null)
    setActionBusy(false)
  }

  async function handleWithdraw() {
    if (!withdrawModal?.comment.trim()) return
    setActionBusy(true)
    const err = await dr.withdrawApproval(resolvedCompany, selectedDate, withdrawModal.comment.trim())
    setActionBusy(false)
    if (err) { setWithdrawModal(m => m ? { ...m, error: err } : m); return }
    setWithdrawModal(null)
  }

  async function handleCfgSave() {
    // 단계 미입력 = 비어 있는 슬롯 자동 배정. 기존 결재자를 건드리지 않는 기본값이다.
    // ⚠ 기존 단계 번호를 넣으면 upsert 가 그 행을 교체한다 — 같은 차수에 '추가'가 아니다.
    const step = cfgForm.step.trim() ? parseInt(cfgForm.step) : cfgNextFreeStep
    if (!step || isNaN(step) || !cfgForm.role_label.trim() || !cfgForm.approver_code.trim()) return
    if (cfgCollision) return   // 모달에서는 교체를 지원하지 않는다 — 조직도 화면에서 수정할 것
    setActionBusy(true)
    // 차수 미입력 = step 과 동일 = 순차. null 로 넘겨 기존 동작을 그대로 둔다.
    const stage = cfgForm.stage.trim() ? parseInt(cfgForm.stage) : null
    await ac.upsert(step, cfgForm.role_label.trim(), cfgForm.approver_code.trim(),
      stage != null && !isNaN(stage) ? stage : null)
    setCfgForm({ step: '', stage: '', role_label: '', approver_code: '' })
    setActionBusy(false)
  }

  // 2번 이슈: 항목 추가 시 report 없으면 자동 생성
  async function ensureReport(): Promise<string | null> {
    if (dr.report?.id) return dr.report.id
    await dr.saveReport(resolvedCompany, selectedDate, {})
    // saveReport 후 dr.report가 갱신될 때까지 짧은 대기
    return new Promise(resolve => {
      setTimeout(() => resolve(dr.report?.id ?? null), 200)
    })
  }

  return (
    <div className="flex flex-col h-full bg-gray-50 dark:bg-slate-900">

      {/* ── 헤더 바 ─────────────────────────────────────────── */}
      <div className="no-print bg-white dark:bg-slate-800 border-b border-gray-200 dark:border-slate-700 px-6 py-3 flex items-center gap-4 flex-wrap shrink-0">

        {/* 아이콘 + 제목 */}
        <div className="flex items-center gap-2">
          <span className="text-lg">📄</span>
          <h1 className="text-base font-bold text-gray-800 dark:text-gray-100 tracking-tight">자금일보</h1>
        </div>

        {/* 법인 선택 (master/ceo는 탭으로 전환) */}
        {user?.role !== 'company' && (
          <div className="flex gap-1">
            {companyNames.map(c => (
              <button
                key={c}
                onClick={() => handleCompanyChange(c)}
                className={`text-xs px-3 py-1.5 rounded-full font-medium transition-colors ${
                  resolvedCompany === c
                    ? 'bg-blue-600 text-white'
                    : 'text-gray-500 hover:bg-gray-100 dark:hover:bg-slate-700'
                }`}
              >
                {c}
              </button>
            ))}
          </div>
        )}
        {user?.role === 'company' && (
          <span className="text-sm font-semibold text-blue-600 dark:text-blue-400">{resolvedCompany}</span>
        )}

        {/* 날짜 네비게이션 — 영업일 전용 */}
        <div className="flex items-center gap-1 ml-auto">
          <button
            onClick={() => setSelectedDate(prevBizDay(selectedDate))}
            className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-500 transition-colors"
            title="전 영업일"
          >
            ‹
          </button>
          <BusinessDatePicker
            value={selectedDate}
            max={maxWriteDate}
            availableDates={availableDates}
            onChange={d => setSelectedDate(snapToBizDay(d))}
          />
          <button
            onClick={() => setSelectedDate(nextBizDay(selectedDate, maxWriteDate))}
            disabled={selectedDate >= maxWriteDate}
            className="w-7 h-7 flex items-center justify-center rounded hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-500 transition-colors disabled:opacity-30"
            title="다음 영업일"
          >
            ›
          </button>
        </div>

        {/* 상태 배지 */}
        <span className={`text-[11px] font-semibold px-2.5 py-1 rounded-full ${badge.cls}`}>
          {badge.label}
        </span>

        {approveBlockedReason && (
          <span className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-700 rounded-lg px-2 py-1">
            ⏳ {approveBlockedReason}
          </span>
        )}

        {/* 액션 버튼 */}
        <div className="flex gap-2">
          {!isReadOnly && (
            <button
              onClick={() => void dr.saveReport(resolvedCompany, selectedDate, {})}
              disabled={dr.loading}
              className="text-xs px-3 py-1.5 border border-gray-300 dark:border-slate-600 rounded-lg text-gray-600 dark:text-slate-100 hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
            >
              💾 임시저장
            </button>
          )}
          {canSubmit && (
            <button
              disabled={!validation.isValid || actionBusy}
              onClick={() => void handleSubmit()}
              title={!validation.isValid ? '입출금 합계 검증 후 활성화'
                : autoApproveLabel
                  ? `검증 완료 — 결재 상신 (본인이 ${autoApproveLabel} 결재자이므로 상신과 동시에 ${autoApproveLabel}가 승인 처리됩니다)`
                  : '검증 완료 — 결재 상신'}
              className={`text-xs px-3 py-1.5 rounded-lg font-medium transition-colors ${
                validation.isValid
                  ? 'bg-blue-600 hover:bg-blue-700 text-white'
                  : 'bg-blue-600 text-white opacity-40 cursor-not-allowed'
              }`}
            >
              {actionBusy ? '처리 중…' : autoApproveLabel ? `상신 + ${autoApproveLabel} 승인 →` : '상신 →'}
            </button>
          )}
          {canApprove && (
            <button
              onClick={() => setApproveModal({ comment: '' })}
              disabled={actionBusy}
              className="text-xs px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white rounded-lg font-medium transition-colors disabled:opacity-50"
            >
              ✓ 승인
            </button>
          )}
          {canApprove && (
            <button
              onClick={() => setRejectModal({ comment: '' })}
              disabled={actionBusy}
              className="text-xs px-3 py-1.5 bg-red-500 hover:bg-red-600 text-white rounded-lg font-medium transition-colors disabled:opacity-50"
            >
              반려
            </button>
          )}
          {withdrawGate.canWithdraw && (
            <button
              onClick={() => setWithdrawModal({ comment: '', error: null })}
              disabled={actionBusy}
              title="승인을 취소해 작성자가 수정 후 재상신할 수 있게 합니다 — 재상신하면 결재자 전원이 다시 승인합니다"
              className="text-xs px-3 py-1.5 border border-orange-300 dark:border-orange-700 text-orange-700 dark:text-orange-300 hover:bg-orange-50 dark:hover:bg-orange-900/20 rounded-lg font-medium transition-colors disabled:opacity-50"
            >
              ↩ 승인 취소
            </button>
          )}
          <button
            onClick={() => {
              // Chrome 인쇄 미리보기 활성화:
              // @media print 적용 전에 body.is-printing 클래스로 overflow/height 선제 해제
              document.body.classList.add('is-printing')
              const restore = () => {
                document.body.classList.remove('is-printing')
                window.removeEventListener('afterprint', restore)
              }
              window.addEventListener('afterprint', restore)
              // 레이아웃 재계산 후 print 호출 (rAF × 2 = 2 paint cycle)
              requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
            }}
            className="text-xs px-3 py-1.5 border border-gray-300 dark:border-slate-600 rounded-lg text-gray-600 dark:text-slate-100 hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors"
            title="A4 가로 인쇄 (1장: 자금현황, 2장: 입출금+결재란)"
          >
            🖨️
          </button>
        </div>
      </div>

      {/* ── 미승인 데이터 경고 배너 (C안) ─────────────────────── */}
      {dr.report && status !== 'approved' && (
        <div className="no-print mx-6 mt-3 px-4 py-2.5 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-lg flex items-center gap-2 text-xs text-amber-700 dark:text-amber-400 shrink-0">
          <span>⚠</span>
          <span>
            {status === 'draft' && '작성 중인 일보입니다. 승인 완료 전까지 대시보드에 임시 반영됩니다.'}
            {status === 'submitted' && '결재 진행 중입니다. 승인 완료 시 공식 확정됩니다.'}
            {status === 'rejected' && '반려된 일보입니다. 내용 수정 후 재상신해 주세요.'}
          </span>
        </div>
      )}

      {/* ── 정책 이행 통제(세션20차 Phase 1/3): 미이행 의결사항·매각 지시 확인 배너 ─────── */}
      <FxRateNotice />
      <PendingDecisionsBanner company={resolvedCompany} />
      <PendingRegimeBanner company={resolvedCompany} />
      <PendingSellOrdersBanner company={resolvedCompany} />
      <PendingLedgerReconcileBanner company={resolvedCompany} />
      <LedgerDayActivityPanel company={resolvedCompany} txnDate={reportDate} />

      {/* ── 메인 콘텐츠 ─────────────────────────────────────── */}
      <div className="no-print flex-1 overflow-y-auto px-6 py-4 space-y-4">

        {dr.loading && (
          <div className="flex items-center justify-center py-16">
            <div className="text-sm text-gray-400 animate-pulse">일보 데이터 불러오는 중…</div>
          </div>
        )}

        {dr.error && (
          <div className="px-4 py-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-700 rounded-lg text-sm text-red-600 dark:text-red-400">
            ⚠ 오류: {dr.error}
          </div>
        )}

        {!dr.loading && (
          <>
            {/* S2: 자금현황 요약 테이블 */}
            <section className="bg-white dark:bg-slate-800 rounded-xl shadow-sm border border-gray-100 dark:border-slate-700 overflow-hidden">
              <div className="px-5 py-3 border-b border-gray-100 dark:border-slate-700 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-200">자금 현황</h2>
                {summary.loading && (
                  <span className="text-[10px] text-gray-400 animate-pulse">데이터 불러오는 중…</span>
                )}
              </div>
              <ReportSummaryTable
                prevDaily={summary.prevDaily}
                currDaily={summary.currDaily}
                investGroups={summary.investGroups}
                depositSubtotal={summary.depositSubtotal}
                nonDepositSubtotal={summary.nonDepositSubtotal}
                loanGroups={summary.loanGroups}
                equityGroups={summary.equityGroups}
                itemSums={liveItemSums}
                loading={summary.loading}
                company={resolvedCompany}
                baseDate={reportDate}
                closeDate={reportDate}
                toKRW={summary.toKRW}
                fx={summary.fx}
                onDeltaClick={handleDeltaClick}
              />
            </section>

            {/* 외화 매각 자동 연동 (2026-11-30) */}
            <SaleLinkPanel
              fills={sale.fills} reportDate={reportDate}
              editable={!isReadOnly && canEdit()}
              onChangeAccount={async (id, acct) => {
                const err = await sale.setKrwAccount(id, acct)
                if (err) toast.error(err)
              }}
            />

            {/* S3: 입금/출금 내역 */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {(['in', 'out'] as const).map(dir => (
                <ItemsSection
                  key={dir}
                  direction={dir}
                  company={resolvedCompany}
                  reportDate={reportDate}
                  reportId={dr.report?.id ?? null}
                  items={itemHook.items}
                  threads={itemHook.threads}
                  isReadOnly={isReadOnly}
                  authorCode={user?.code ?? ''}
                  authorLabel={user?.label ?? user?.code ?? ''}
                  activeAccounts={activeAccounts}
                  prefill={dir === 'in' ? prefillIn : prefillOut}
                  onPrefillConsumed={() => dir === 'in' ? setPrefillIn(null) : setPrefillOut(null)}
                  toKRW={summary.toKRW}
                  onEnsureReport={ensureReport}
                  onAdd={addItemWithLedger}
                  onUpdate={updateItemWithLedger}
                  onRemove={removeItemWithLedger}
                  ledgerReflected={ledger.reflected}
                  onFetchThreads={itemHook.fetchThreads}
                  onAddThread={itemHook.addThread}
                  onSourceChanged={() => void summary.fetch(resolvedCompany, selectedDate)}
                />
              ))}
            </div>

            {/* S7: CMS 증빙 첨부 */}
            <section className="bg-white dark:bg-slate-800 rounded-xl shadow-sm border border-gray-100 dark:border-slate-700">
              <div className="px-5 py-3 border-b border-gray-100 dark:border-slate-700 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-200">📎 CMS 잔고내역 증빙</h2>
                {!isReadOnly && (
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={attachHook.uploading}
                    className="text-xs px-3 py-1.5 rounded-lg bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 hover:bg-blue-100 dark:hover:bg-blue-800/40 border border-blue-200 dark:border-blue-700 disabled:opacity-50"
                  >
                    {attachHook.uploading ? '업로드 중…' : '+ PDF 첨부'}
                  </button>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".pdf,application/pdf"
                  className="hidden"
                  onChange={e => void handleCmsUpload(e)}
                />
              </div>
              <div className="px-5 py-3">
                {attachHook.uploadError && (
                  <p className="text-xs text-red-500 mb-2">{attachHook.uploadError}</p>
                )}
                {attachments.length === 0 ? (
                  <p className="text-xs text-gray-400 dark:text-gray-500 py-2">
                    첨부된 증빙이 없습니다. CMS 잔고내역 PDF를 첨부하면 결재권자가 대사 검증할 수 있습니다.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {attachments.map(att => (
                      <div key={att.id} className="flex items-center gap-3 p-2 rounded-lg bg-gray-50 dark:bg-slate-700/50 border border-gray-200 dark:border-slate-700">
                        <span className="text-lg">📄</span>
                        <div className="flex-1 min-w-0">
                          <div className="text-xs font-medium text-gray-700 dark:text-gray-200 truncate">{att.file_name}</div>
                          <div className="text-[10px] text-gray-400 dark:text-gray-500">
                            {new Date(att.uploaded_at).toLocaleString('ko-KR')}
                            {att.file_size && ` · ${(att.file_size / 1024).toFixed(0)}KB`}
                            {att.keep_forever ? ' · 영구보존' : ` · ${new Date(att.expires_at).toLocaleDateString('ko-KR')} 만료`}
                          </div>
                        </div>
                        <button
                          onClick={() => void handleCmsVerifyOpen(att.storage_path)}
                          className="text-xs px-2 py-1 rounded bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 hover:bg-blue-200 shrink-0"
                        >
                          🔍 대사
                        </button>
                        {!isReadOnly && (
                          <button
                            onClick={() => void handleCmsDelete(att)}
                            className="text-xs text-red-400 hover:text-red-600 shrink-0 px-1"
                          >✕</button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* S5: 검증 바 + 결재선 */}
            <section className="bg-white dark:bg-slate-800 rounded-xl shadow-sm border border-gray-100 dark:border-slate-700">
              <div className="px-5 py-3 border-b border-gray-100 dark:border-slate-700 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-gray-700 dark:text-gray-200">검증 및 결재</h2>
              </div>
              <div className="px-5 py-4 space-y-4">

                {/* 검증 수식 */}
                {(() => {
                  const { inTotal, outTotal, currKRW, delta, diff, hasData, isValid } = validation
                  const fmt = (n: number) => (n / 1e8).toFixed(2) + '억'
                  return (
                    <div className={`flex items-center gap-2 flex-wrap text-xs rounded-lg px-4 py-3 ${
                      isValid    ? 'bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400'
                      : hasData  ? 'bg-red-50 dark:bg-red-900/10 text-red-600 dark:text-red-400'
                                 : 'bg-gray-50 dark:bg-slate-700/50 text-gray-500 dark:text-slate-300'
                    }`}>
                      <span className="text-green-600 dark:text-green-400 font-medium">입금</span>
                      <span className="tabular-nums font-semibold">{hasData ? fmt(inTotal) : '—'}</span>
                      <span className="opacity-50">−</span>
                      <span className="text-red-500 dark:text-red-400 font-medium">출금</span>
                      <span className="tabular-nums font-semibold">{hasData ? fmt(outTotal) : '—'}</span>
                      <span className="opacity-50">−</span>
                      <span className="font-medium">잔액증감</span>
                      <span className="tabular-nums font-semibold">{currKRW > 0 ? fmt(delta) : '—'}</span>
                      <span className="opacity-50">=</span>
                      <span className={`font-bold tabular-nums ${isValid ? 'text-green-600 dark:text-green-400' : hasData ? 'text-red-500' : 'text-gray-300 dark:text-gray-600'}`}>
                        {isValid ? '✅ 0원 (검증 통과)' : hasData ? fmt(diff) + ' ⚠ 차이 발생' : '미계산'}
                      </span>
                      {!hasData && <span className="ml-auto text-[10px] opacity-60">입출금 내역 입력 후 자동 계산</span>}
                      {isValid && canSubmit && (
                        <button
                          onClick={() => void handleSubmit()}
                          disabled={actionBusy}
                          className="ml-auto text-xs px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium disabled:opacity-50"
                        >
                          {actionBusy ? '처리 중…' : '상신 →'}
                        </button>
                      )}
                    </div>
                  )
                })()}

                {/* 결재선 */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-[11px] text-gray-400 dark:text-gray-500 font-medium uppercase tracking-wider">결재선</p>
                    {user?.role === 'master' && (
                      <button
                        onClick={() => setConfigModal(true)}
                        className="text-[11px] text-blue-500 hover:text-blue-700 dark:text-blue-400"
                      >
                        ⚙ 결재선 설정
                      </button>
                    )}
                  </div>
                  {/* ── 결재라인 시각화 (Case A/B/C) ── */}
                  {ac.config.length === 0 ? (
                    /* Case B: 결재선 미설정 */
                    <div className="mt-2">
                      <div className="flex items-start gap-2 px-3 py-2 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 text-xs text-amber-800 dark:text-amber-300 mb-2">
                        <span className="mt-0.5">⚠</span>
                        <div>
                          <div className="font-medium">결재선이 설정되지 않았습니다</div>
                          <div className="text-amber-600 dark:text-amber-400 mt-0.5">
                            상신 전에 결재선을 먼저 설정해 주세요.
                            {user?.role === 'master' && <span className="ml-1 font-medium">→ 우측 상단 "⚙ 결재선 설정" 버튼을 눌러 추가하세요.</span>}
                          </div>
                        </div>
                      </div>
                      {/* 빈 슬롯 미리보기 */}
                      <div className="flex items-center gap-1 opacity-50 px-1">
                        <div className="flex flex-col items-center gap-1">
                          <div className="w-9 h-9 rounded-full border border-gray-300 dark:border-slate-600 bg-gray-50 dark:bg-slate-700 flex items-center justify-center text-base text-gray-400">✏</div>
                          <span className="text-[10px] text-gray-400">작성</span>
                        </div>
                        <span className="text-gray-300 dark:text-gray-600 pb-3 mx-1">→</span>
                        <div className="flex flex-col items-center gap-1">
                          <div className="w-9 h-9 rounded-full border-2 border-dashed border-gray-300 dark:border-slate-600 flex items-center justify-center text-base text-gray-300 dark:text-slate-500">+</div>
                          <span className="text-[10px] text-gray-400">step 1</span>
                        </div>
                        <span className="text-gray-300 dark:text-gray-600 pb-3 mx-1">→</span>
                        <div className="flex flex-col items-center gap-1">
                          <div className="w-9 h-9 rounded-full border-2 border-dashed border-gray-300 dark:border-slate-600 flex items-center justify-center text-base text-gray-300 dark:text-slate-500">+</div>
                          <span className="text-[10px] text-gray-400">step 2</span>
                        </div>
                      </div>
                    </div>
                  ) : (
                    /* Case A/C: 결재선 있음 */
                    <div className="mt-2">
                      <div className="flex items-center gap-1 flex-wrap">
                        {/* 작성 노드 */}
                        {(() => {
                          const submitLog = dr.approvals.find(a => a.action === 'submit')
                          const authorLabel = submitLog?.actor_label ?? (status !== 'draft' ? '—' : user?.label ?? '—')
                          return (
                            <div className="flex flex-col items-center gap-1">
                              <div className={`w-9 h-9 rounded-full border flex items-center justify-center text-base ${
                                submitLog
                                  ? 'bg-blue-50 dark:bg-blue-900/30 border-blue-300 dark:border-blue-600 text-blue-600 dark:text-blue-300'
                                  : 'bg-gray-50 dark:bg-slate-700 border-gray-300 dark:border-slate-600 text-gray-400'
                              }`}>✏</div>
                              <span className="text-[10px] text-gray-500 dark:text-slate-400 max-w-[56px] text-center truncate">{authorLabel}</span>
                              <span className="text-[9px] text-gray-400 dark:text-slate-500">
                                {submitLog
                                  ? new Date(submitLog.created_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
                                  : '작성 중'}
                              </span>
                            </div>
                          )
                        })()}

                        {/* 결재 차수 노드들 — 같은 차수는 세로로 묶어 '동시'임을 보인다 */}
                        {stageGroups.map((g) => (
                          <Fragment key={g.stage}>
                            <span className="text-gray-300 dark:text-gray-600 pb-4 mx-0.5">→</span>
                            <div className={g.steps.length > 1
                              ? 'flex flex-col gap-1.5 rounded-lg border border-dashed border-gray-300 dark:border-slate-600 px-1.5 py-1.5'
                              : 'flex flex-col'}>
                              {g.steps.length > 1 && (
                                <span className="text-[9px] text-center text-gray-400 dark:text-slate-500">
                                  {g.stage}차 · 동시 {g.steps.length}명
                                </span>
                              )}
                              <div className={g.steps.length > 1 ? 'flex flex-col gap-2' : ''}>
                                {g.steps.map(cfg => {
                                  // 반려 전 승인은 도장으로 찍지 않는다 — 수정본을 승인한 것이 아니다
                                  const approvedLog = validApprovalOf(dr.approvals, cfg.step)
                                  const rejectedLog = lastReject?.step === cfg.step ? lastReject : null
                                  // 지금 차수인데 아직 안 누른 사람 = 대기 중 (점선 대신 눈에 띄게)
                                  const waitingNow = !approvedLog && !rejectedLog && curStage === g.stage && status === 'submitted'
                                  return (
                                    <div key={cfg.step} className="flex flex-col items-center gap-1">
                                      <div className={`w-9 h-9 rounded-full border flex items-center justify-center text-base font-medium ${
                                        approvedLog
                                          ? 'bg-green-50 dark:bg-green-900/30 border-green-400 dark:border-green-600 text-green-600 dark:text-green-300'
                                          : rejectedLog
                                          ? 'bg-red-50 dark:bg-red-900/30 border-red-400 dark:border-red-600 text-red-500 dark:text-red-300'
                                          : waitingNow
                                          ? 'bg-amber-50 dark:bg-amber-900/30 border-amber-400 dark:border-amber-600 text-amber-600 dark:text-amber-300'
                                          : 'bg-gray-50 dark:bg-slate-700 border-dashed border-gray-300 dark:border-slate-500 text-gray-400'
                                      }`}>
                                        {approvedLog ? '✓' : rejectedLog ? '✗' : waitingNow ? '!' : '?'}
                                      </div>
                                      <span className="text-[10px] text-gray-500 dark:text-slate-400 max-w-[56px] text-center truncate">{cfg.role_label}</span>
                                      <span className="text-[9px] text-gray-400 dark:text-slate-500">
                                        {approvedLog
                                          ? new Date(approvedLog.created_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
                                          : rejectedLog
                                          ? new Date(rejectedLog.created_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })
                                          : cfg.approver_code}
                                      </span>
                                    </div>
                                  )
                                })}
                              </div>
                            </div>
                          </Fragment>
                        ))}
                      </div>

                      {/* 현재 진행 상황 — 병렬이면 "누구를 기다리는지"가 한눈에 보여야 한다 */}
                      {status === 'submitted' && curStage != null && (() => {
                        const waiting = pendingInStage(ac.config, approvedSteps, curStage)
                        const group = stageGroups.find(g => g.stage === curStage)
                        if (!group || waiting.length === 0) return null
                        const doneInStage = group.steps.length - waiting.length
                        return (
                          <div className="mt-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded px-3 py-1.5">
                            ⏳ {curStage}차 진행 중 — {group.steps.length > 1
                              ? `${group.steps.length}명 중 ${doneInStage}명 승인 · 대기 ${waiting.map(w => w.role_label).join('·')}`
                              : `${waiting[0].role_label} 승인 대기`}
                          </div>
                        )
                      })()}

                      {/* 반려 사유 */}
                      {lastReject?.comment && (
                        <div className={`mt-2 text-[11px] rounded px-3 py-1.5 ${lastIsWithdraw
                          ? 'text-orange-700 dark:text-orange-300 bg-orange-50 dark:bg-orange-900/20'
                          : 'text-red-500 dark:text-red-400 bg-red-50 dark:bg-red-900/20'}`}>
                          {lastIsWithdraw
                            ? `↩ 승인 취소 (${lastReject.actor_label ?? lastReject.actor_code}) 사유: ${lastReject.comment}`
                            : `✗ 반려 사유: ${lastReject.comment}`}
                        </div>
                      )}
                      {resetByReject && (
                        <div className="mt-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded px-3 py-1.5 leading-relaxed">
                          ↻ {lastIsWithdraw ? '승인 취소' : '반려'}로 결재가 <strong>초기화</strong>되었습니다 — 내용이 수정됐을 수 있어
                          이전에 승인하신 분들도 <strong>다시 승인</strong>해야 합니다. 승인 이력은 그대로 보존됩니다.
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </section>
          </>
        )}
      </div>

      {/* ══════════════════════════════════════════════════════
           인쇄 전용 레이아웃 (S6 개편)
           Page 1: 컬러 헤더 + 결재란(ac.config 동적) + 자금현황
           Page 2: 컬러 헤더 + 입출금 2열 + 검증 바(하단 고정)
           — inline style 전용, CSS override 불필요
           Page 1: 자금현황 요약 테이블
           Page 2: 입출금 내역 + 결재란
           ══════════════════════════════════════════════════════ */}
      {!dr.loading && (
        <div className="print-only">

          {/* ════ PAGE 1: 컬러 헤더 + 결재란 + 자금현황 ════ */}
          <PrintColorHeader
            company={resolvedCompany}
            reportDate={reportDate}
            selectedDate={selectedDate}
            statusLabel={badge.label}
          />

          {/* 결재란 — 헤더 바로 아래 */}
          {(() => {
            const submitLog = dr.approvals.find(a => a.action === 'submit')
            const apvCellStyle: React.CSSProperties = {
              flex: 1, borderRight: `0.5px solid #ccc`, textAlign: 'center',
            }
            const apvLabelStyle: React.CSSProperties = {
              background: PRINT_NAVY, color: '#fff',
              fontSize: '7.5pt', fontWeight: 600, padding: '2px 0',
            }
            const apvBodyStyle: React.CSSProperties = {
              minHeight: 30, display: 'flex', alignItems: 'flex-end',
              justifyContent: 'center', paddingBottom: 3, fontSize: '7.5pt', color: '#333',
            }
            return (
              <div style={{
                display: 'flex', border: `1px solid #ccc`,
                marginTop: 6, marginBottom: 8, pageBreakInside: 'avoid',
              }}>
                {/* 좌: 메타 정보 */}
                <div style={{
                  flex: 2.5, padding: '4px 8px', borderRight: '1px solid #ccc',
                  fontSize: '8pt', color: '#444', display: 'flex',
                  flexDirection: 'column', justifyContent: 'center', gap: 3,
                }}>
                  <div>
                    <span style={{ color: '#888', display: 'inline-block', minWidth: 44 }}>작성자</span>
                    {submitLog?.actor_label ?? '—'}
                  </div>
                  <div>
                    <span style={{ color: '#888', display: 'inline-block', minWidth: 44 }}>상신일시</span>
                    {submitLog
                      ? new Date(submitLog.created_at).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                      : '미상신'}
                  </div>
                  <div>
                    <span style={{ color: '#888', display: 'inline-block', minWidth: 44 }}>검증</span>
                    <span style={{ color: validation.isValid ? '#166534' : '#991b1b', fontWeight: 600 }}>
                      {validation.isValid ? '✓ 통과' : validation.hasData ? '⚠ 불일치' : '미입력'}
                    </span>
                  </div>
                </div>
                {/* 우: 결재 칸 (ac.config 동적) */}
                <div style={{ flex: 1, display: 'flex' }}>
                  {/* 작성 칸 */}
                  <div style={{ ...apvCellStyle }}>
                    <div style={apvLabelStyle}>작 성</div>
                    <div style={apvBodyStyle}>{submitLog?.actor_label ?? '—'}</div>
                  </div>
                  {/* ac.config 기반 동적 결재 칸 — 인쇄물도 차수 순으로 찍혀야 한다
                      (No. 는 자동 배정된 식별자라 그 순서로 찍으면 결재 흐름과 어긋난다) */}
                  {stageGroups.flatMap(g => g.steps).map((cfg, idx, arr) => {
                    const approvedLog = validApprovalOf(dr.approvals, cfg.step)
                    const rejectedLog = lastReject?.step === cfg.step ? lastReject : null
                    return (
                      <div key={cfg.step} style={{
                        ...apvCellStyle,
                        borderRight: idx === arr.length - 1 ? 'none' : `0.5px solid #ccc`,
                      }}>
                        <div style={apvLabelStyle}>{cfg.role_label}</div>
                        <div style={apvBodyStyle}>
                          {approvedLog ? (
                            <div style={{ textAlign: 'center' }}>
                              <div style={{ color: '#166534', fontWeight: 600 }}>✓ 승인</div>
                              <div style={{ fontSize: '6.5pt', color: '#6b7280', marginTop: 1 }}>
                                {new Date(approvedLog.created_at)
                                  .toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                              </div>
                            </div>
                          ) : rejectedLog ? (
                            <span style={{ color: '#b91c1c', fontWeight: 600 }}>✗ 반려</span>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                  {/* 결재선 미설정 시 빈 칸 */}
                  {ac.config.length === 0 && (
                    <div style={{ ...apvCellStyle, borderRight: 'none' }}>
                      <div style={apvLabelStyle}>결 재</div>
                      <div style={apvBodyStyle} />
                    </div>
                  )}
                </div>
              </div>
            )
          })()}

          {/* 자금현황 테이블 */}
          <div className="print-summary-table">
            <ReportSummaryTable
              prevDaily={summary.prevDaily}
              currDaily={summary.currDaily}
              investGroups={summary.investGroups}
              depositSubtotal={summary.depositSubtotal}
              nonDepositSubtotal={summary.nonDepositSubtotal}
              loanGroups={summary.loanGroups}
              equityGroups={summary.equityGroups}
              itemSums={liveItemSums}
              loading={false}
              company={resolvedCompany}
              baseDate={reportDate}
              closeDate={reportDate}
              toKRW={summary.toKRW}
              fx={summary.fx}
            />
          </div>

          {/* ════ PAGE 2: 컬러 헤더 + 입출금 2열 + 검증 바(하단) ════ */}
          <div className="print-page-break" style={{
            display: 'flex', flexDirection: 'column', minHeight: '160mm',
          }}>
            <PrintColorHeader
              company={resolvedCompany}
              reportDate={reportDate}
              selectedDate={selectedDate}
              statusLabel={badge.label}
              compact
            />

            {/* 입금 / 출금 2열 — flex:1 로 공간 채움 */}
            <div style={{
              display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8,
              marginTop: 6, flex: 1,
            }}>
              {(['in', 'out'] as const).map(dir => {
                const filtered = itemHook.items.filter(i => i.direction === dir)
                const total = filtered.reduce((s, i) =>
                  s + (i.amount_krw ?? summary.toKRW(i.amount, i.currency)), 0)
                const sectionColor = dir === 'in' ? '#166534' : '#991b1b'
                return (
                  <div key={dir}>
                    {/* 섹션 제목 */}
                    <div style={{
                      borderLeft: `3px solid ${sectionColor}`, paddingLeft: 5,
                      fontSize: '9pt', fontWeight: 700, color: sectionColor,
                      marginBottom: 4,
                    }}>
                      {dir === 'in' ? '입금 내역' : '출금 내역'}
                    </div>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '8pt' }}>
                      <thead>
                        <tr>
                          <th style={{ background: '#dbeafe', color: '#1e3a5f', border: '0.5px solid #bfdbfe', padding: '2px 5px', textAlign: 'left', width: '30%' }}>구분</th>
                          <th style={{ background: '#dbeafe', color: '#1e3a5f', border: '0.5px solid #bfdbfe', padding: '2px 5px', width: '16%' }}>계좌</th>
                          <th style={{ background: '#dbeafe', color: '#1e3a5f', border: '0.5px solid #bfdbfe', padding: '2px 5px', textAlign: 'right', width: '22%' }}>금액 (원)</th>
                          <th style={{ background: '#dbeafe', color: '#1e3a5f', border: '0.5px solid #bfdbfe', padding: '2px 5px', textAlign: 'left' }}>메모</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filtered.length === 0 ? (
                          <tr>
                            <td colSpan={4} style={{ textAlign: 'center', color: '#9ca3af', padding: '6px', border: '0.5px solid #e2e8f0' }}>
                              내역 없음
                            </td>
                          </tr>
                        ) : (
                          filtered.map(item => {
                            const krwAmt = item.amount_krw ?? summary.toKRW(item.amount, item.currency)
                            const isAuto = item.memo?.startsWith('@auto:')
                            const memoDisplay = isAuto
                              ? (item.memo?.replace('@auto:bond:', '[국채] ').replace('@auto:', '') ?? '')
                              : (item.memo ?? '')
                            return (
                              <tr key={item.id}>
                                <td style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px' }}>
                                  {CATEGORY_LABEL[item.category] ?? item.category}
                                  {isAuto && (
                                    <span style={{ fontSize: '6.5pt', marginLeft: 3, color: '#7c3aed' }}>(자동)</span>
                                  )}
                                </td>
                                <td style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px', textAlign: 'center' }}>
                                  {item.account_type ? (ACCOUNT_LABELS[item.account_type] ?? item.account_type) : '—'}
                                </td>
                                <td style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
                                  {krwAmt > 0 ? Math.round(krwAmt).toLocaleString('ko-KR') : '—'}
                                </td>
                                <td style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px' }}>{memoDisplay}</td>
                              </tr>
                            )
                          })
                        )}
                        <tr style={{ fontWeight: 700, borderTop: `1.5px solid ${sectionColor}` }}>
                          <td colSpan={2} style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px', background: dir === 'in' ? '#f0fdf4' : '#fef2f2' }}>
                            {dir === 'in' ? '입금 합계' : '출금 합계'}
                          </td>
                          <td style={{ border: '0.5px solid #e2e8f0', padding: '2px 5px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: sectionColor, background: dir === 'in' ? '#f0fdf4' : '#fef2f2' }}>
                            {Math.round(total).toLocaleString('ko-KR')}
                          </td>
                          <td style={{ border: '0.5px solid #e2e8f0', background: dir === 'in' ? '#f0fdf4' : '#fef2f2' }} />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )
              })}
            </div>

            {/* 검증 바 — marginTop:auto 로 페이지 하단 고정 */}
            {(() => {
              const { inTotal, outTotal, delta, diff, hasData, isValid } = validation
              const fmt = (n: number) => (Math.round(n / 1e6) / 100).toFixed(2) + '억'
              return (
                <div style={{
                  marginTop: 'auto',
                  border: `1px solid ${isValid ? '#bbf7d0' : '#fecaca'}`,
                  background: isValid ? '#f0fdf4' : '#fef2f2',
                  padding: '4px 10px',
                  display: 'flex', gap: 8, alignItems: 'center',
                  fontSize: '8.5pt', pageBreakInside: 'avoid',
                }}>
                  <span style={{ fontWeight: 600, color: '#1e3a5f' }}>검증</span>
                  <span>입금 <strong style={{ color: '#166534' }}>{hasData ? fmt(inTotal) : '—'}</strong></span>
                  <span style={{ color: '#9ca3af' }}>−</span>
                  <span>출금 <strong style={{ color: '#991b1b' }}>{hasData ? fmt(outTotal) : '—'}</strong></span>
                  <span style={{ color: '#9ca3af' }}>−</span>
                  <span>잔액증감 <strong>{hasData ? fmt(delta) : '—'}</strong></span>
                  <span style={{ color: '#9ca3af' }}>=</span>
                  <span style={{ fontWeight: 700, color: isValid ? '#166534' : '#991b1b', marginLeft: 4 }}>
                    {isValid
                      ? '✅ 검증 통과'
                      : hasData
                        ? `⚠ 차이 ${Math.round(diff).toLocaleString('ko-KR')}원`
                        : '미계산'}
                  </span>
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {/* ── 승인 모달 ─────────────────────────────────────────── */}
      {approveModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setApproveModal(null)}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-sm mx-4 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-1">결재 승인</h3>
            <p className="text-xs text-gray-500 dark:text-slate-300 mb-4">
              {resolvedCompany} · {selectedDate} 자금일보(보고대상일 {reportDate})를 승인합니다.
            </p>
            <label className="block text-xs text-gray-500 dark:text-slate-300 mb-1">의견 (선택)</label>
            <textarea
              value={approveModal.comment}
              onChange={e => setApproveModal({ comment: e.target.value })}
              placeholder="승인 의견을 입력하세요 (선택사항)"
              rows={3}
              className="w-full text-sm border border-gray-200 dark:border-slate-600 rounded-xl px-3 py-2 bg-gray-50 dark:bg-slate-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-green-400 resize-none"
            />
            <div className="flex gap-2 mt-4">
              <button onClick={() => setApproveModal(null)} className="flex-1 text-sm py-2 border border-gray-200 dark:border-slate-600 rounded-xl text-gray-500 hover:bg-gray-50 dark:hover:bg-slate-700">취소</button>
              <button
                onClick={() => void handleApprove()}
                disabled={actionBusy}
                className="flex-1 text-sm py-2 bg-green-600 hover:bg-green-700 text-white rounded-xl font-medium disabled:opacity-50"
              >
                {actionBusy ? '처리 중…' : '✓ 승인'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 반려 모달 ─────────────────────────────────────────── */}
      {rejectModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setRejectModal(null)}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-sm mx-4 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-1">결재 반려</h3>
            <p className="text-xs text-gray-500 dark:text-slate-300 mb-4">
              {resolvedCompany} · {selectedDate} 자금일보(보고대상일 {reportDate})를 반려합니다.
            </p>
            <label className="block text-xs text-gray-500 dark:text-slate-300 mb-1">반려 사유 <span className="text-red-500">*</span></label>
            <textarea
              value={rejectModal.comment}
              onChange={e => setRejectModal({ comment: e.target.value })}
              placeholder="반려 사유를 입력하세요 (필수)"
              rows={3}
              autoFocus
              className="w-full text-sm border border-gray-200 dark:border-slate-600 rounded-xl px-3 py-2 bg-gray-50 dark:bg-slate-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-red-400 resize-none"
            />
            <div className="flex gap-2 mt-4">
              <button onClick={() => setRejectModal(null)} className="flex-1 text-sm py-2 border border-gray-200 dark:border-slate-600 rounded-xl text-gray-500 hover:bg-gray-50 dark:hover:bg-slate-700">취소</button>
              <button
                onClick={() => void handleReject()}
                disabled={!rejectModal.comment.trim() || actionBusy}
                className="flex-1 text-sm py-2 bg-red-500 hover:bg-red-600 text-white rounded-xl font-medium disabled:opacity-50"
              >
                {actionBusy ? '처리 중…' : '반려'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 승인 취소 모달 (2026-11-26) ───────────────────────── */}
      {withdrawModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setWithdrawModal(null)}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-sm mx-4 p-6" onClick={e => e.stopPropagation()}>
            <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100 mb-1">승인 취소</h3>
            <p className="text-xs text-gray-500 dark:text-slate-300 mb-2">
              {resolvedCompany} · {selectedDate} 자금일보(보고대상일 {reportDate})의 승인을 취소합니다.
            </p>
            <ul className="mb-3 list-disc space-y-0.5 pl-4 text-[11px] text-gray-500 dark:text-slate-400">
              <li>상태가 반려와 같아져 작성자가 수정할 수 있고, 공식 확정 표시가 해제됩니다.</li>
              <li>재상신하면 <strong>결재자 전원이 다시 승인</strong>합니다(결재 요청 메일 재발송).</li>
              <li>이전 승인·취소 기록은 결재 이력에 그대로 남습니다.</li>
            </ul>
            <label className="block text-xs text-gray-500 dark:text-slate-300 mb-1">취소 사유 <span className="text-red-500">*</span></label>
            <textarea
              value={withdrawModal.comment}
              onChange={e => setWithdrawModal({ comment: e.target.value, error: null })}
              placeholder="예: 외화 출금 계좌구분 정정 필요"
              rows={3}
              autoFocus
              className="w-full text-sm border border-gray-200 dark:border-slate-600 rounded-xl px-3 py-2 bg-gray-50 dark:bg-slate-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-orange-400 resize-none"
            />
            {withdrawModal.error && (
              <p className="mt-2 text-xs text-red-600 dark:text-red-400">{withdrawModal.error}</p>
            )}
            <div className="flex gap-2 mt-4">
              <button onClick={() => setWithdrawModal(null)} className="flex-1 text-sm py-2 border border-gray-200 dark:border-slate-600 rounded-xl text-gray-500 hover:bg-gray-50 dark:hover:bg-slate-700">닫기</button>
              <button
                onClick={() => void handleWithdraw()}
                disabled={!withdrawModal.comment.trim() || actionBusy}
                className="flex-1 text-sm py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-xl font-medium disabled:opacity-50"
              >
                {actionBusy ? '처리 중…' : '↩ 승인 취소'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 결재선 설정 모달 (master 전용) ───────────────────────── */}
      {configModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setConfigModal(false)}>
          <div className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl w-full max-w-md mx-4 p-6" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">결재선 설정</h3>
              <button onClick={() => setConfigModal(false)} className="text-gray-400 hover:text-gray-600 text-lg leading-none">×</button>
            </div>
            <p className="text-xs text-gray-400 dark:text-gray-500 mb-3">{resolvedCompany} 자금일보 결재선</p>

            {/* 현재 결재선 목록 */}
            <div className="space-y-2 mb-4">
              {ac.config.length === 0 && (
                <p className="text-xs text-gray-400 dark:text-gray-500 text-center py-3">설정된 결재선이 없습니다</p>
              )}
              {ac.config.length > 0 && (
                <p className="text-[10px] text-gray-500 dark:text-slate-400 px-1">
                  현재 구성: <strong>{describeFlow(ac.config)}</strong>
                  <span className="ml-1 text-gray-400">— 같은 차수끼리 동시 결재, 차수가 다르면 순차</span>
                </p>
              )}
              {/* 정렬은 차수 우선 — No.(슬롯 번호)는 자동 배정된 식별자라 그 순서로 늘어놓으면
                  실제 결재 흐름과 어긋나 보인다. 조직도 결재선 화면과 같은 규칙. */}
              {[...ac.config]
                .sort((a, b) => ((a.stage ?? a.step) - (b.stage ?? b.step)) || (a.step - b.step))
                .map(cfg => (
                <div key={cfg.step} className="flex items-center gap-2 bg-gray-50 dark:bg-slate-700 rounded-lg px-3 py-2">
                  <span className="text-[10px] font-semibold text-blue-600 dark:text-blue-400 w-9">{cfg.stage ?? cfg.step}차</span>
                  <span className="text-[10px] text-gray-400 w-10" title="결재자 슬롯 식별번호 — 순서와 무관">No.{cfg.step}</span>
                  <span className="text-xs font-medium text-gray-700 dark:text-gray-200 flex-1">{cfg.role_label}</span>
                  <span className="text-[10px] text-gray-400 font-mono">{cfg.approver_code}</span>
                  <button
                    onClick={() => void ac.remove(cfg.step)}
                    className="text-red-400 hover:text-red-600 text-xs ml-2"
                  >
                    삭제
                  </button>
                </div>
              ))}
            </div>

            {/* 신규 추가 폼 */}
            <div className="border-t border-gray-100 dark:border-slate-700 pt-4">
              <p className="text-[11px] text-gray-500 dark:text-slate-300 font-medium mb-2">결재자 추가</p>
              <div className="flex gap-2 mb-2">
                <div className="w-16">
                  <label className="block text-[10px] text-gray-400 mb-1" title="결재 진행 순서. 같은 차수끼리 동시(병렬) 결재합니다. 비우면 No. 와 같아져 순차가 됩니다.">차수</label>
                  <input
                    type="number" min="1" max="9"
                    value={cfgForm.stage}
                    onChange={e => setCfgForm(f => ({ ...f, stage: e.target.value }))}
                    placeholder="1"
                    className="w-full text-xs border border-gray-200 dark:border-slate-600 rounded-lg px-2 py-1.5 bg-gray-50 dark:bg-slate-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-blue-400"
                  />
                </div>
                <div className="w-20">
                  <label className="block text-[10px] text-gray-400 mb-1" title="결재자 슬롯 식별번호 — 순서와 무관. 비우면 빈 번호가 자동 배정됩니다.">No.</label>
                  <input
                    type="number" min="1" max="9"
                    value={cfgForm.step}
                    onChange={e => setCfgForm(f => ({ ...f, step: e.target.value }))}
                    placeholder={`자동(${cfgNextFreeStep})`}
                    className="w-full text-xs border border-gray-200 dark:border-slate-600 rounded-lg px-2 py-1.5 bg-gray-50 dark:bg-slate-700 text-gray-400 dark:text-slate-400 focus:outline-none focus:ring-1 focus:ring-blue-400"
                  />
                </div>
                <div className="w-24">
                  <label className="block text-[10px] text-gray-400 mb-1">역할명</label>
                  <input
                    value={cfgForm.role_label}
                    onChange={e => setCfgForm(f => ({ ...f, role_label: e.target.value }))}
                    placeholder="팀장"
                    className="w-full text-xs border border-gray-200 dark:border-slate-600 rounded-lg px-2 py-1.5 bg-gray-50 dark:bg-slate-700 text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-1 focus:ring-blue-400"
                  />
                </div>
              </div>
              <div className="mb-2">
                <label className="block text-[10px] text-gray-400 mb-1">
                  결재자 선택
                  <span className="text-gray-300 dark:text-slate-500 ml-1">— {resolvedCompany} 소속</span>
                </label>
                <UserPicker
                  company={resolvedCompany}
                  value={cfgForm.approver_code}
                  onChange={(code, label) => setCfgForm(f => ({
                    ...f,
                    approver_code: code,
                    role_label: f.role_label || label,
                  }))}
                />
              </div>
              {cfgCollision && (
                <div className="mb-2 rounded-lg border border-red-200 dark:border-red-700 bg-red-50 dark:bg-red-900/20 px-2.5 py-2 text-[11px] text-red-800 dark:text-red-300 leading-relaxed">
                  ⚠ No. {cfgCollision.step} 은 이미 <b>{cfgCollision.role_label}</b>({cfgCollision.approver_code})가 사용 중입니다.
                  같은 차수에 나란히 추가하려면 <b>No. 를 비우고</b>(자동 {cfgNextFreeStep})
                  차수만 <b>{cfgForm.stage.trim() || (cfgCollision.stage ?? cfgCollision.step)}</b>로 지정하세요.
                  <button
                    onClick={() => setCfgForm(f => ({ ...f, step: '' }))}
                    className="ml-1 underline underline-offset-2 hover:text-red-900 dark:hover:text-red-200"
                  >새 슬롯으로</button>
                </div>
              )}
              <p className="text-[10px] text-gray-400 dark:text-slate-500 mb-2 leading-relaxed">
                <strong>차수</strong>가 결재 순서입니다 — 중간결재자 여러 명에게 <strong>같은 차수</strong>를 주면 동시에 결재할 수 있고,
                최종결재자에게 더 큰 차수를 주면 그들이 모두 끝난 뒤에 차례가 옵니다. 비우면 No. 와 같아져 <strong>순차 결재</strong>입니다.
                <br />
                <strong>No.</strong> 는 슬롯 식별번호로 순서와 무관합니다 — 비우면 자동 배정되므로 보통 건드릴 필요가 없습니다.
              </p>
              <button
                onClick={() => void handleCfgSave()}
                disabled={!!cfgCollision || !cfgForm.role_label.trim() || !cfgForm.approver_code.trim() || actionBusy}
                className="w-full text-xs py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-medium disabled:opacity-40"
              >
                + 추가
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── CMS 대사 검증 모달 ─────────────────────────────────────── */}
      {cmsVerifyPdfs && (
        <CmsVerificationModal
          key={cmsVerifyKey}
          pdfs={cmsVerifyPdfs}
          initialIndex={cmsInitialIdx}
          daily={summary.currDaily ?? null}
          reportDate={reportDate}
          toKRW={summary.toKRW}
          onClose={() => setCmsVerifyPdfs(null)}
        />
      )}
    </div>
  )
}

