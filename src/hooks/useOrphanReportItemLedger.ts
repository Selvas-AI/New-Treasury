/**
 * useOrphanReportItemLedger — 자금일보에서 **삭제된** 외화 항목이 원장에 남긴 기록 (2026-11-27)
 *
 * 원장(fx_lots / fx_lot_consumptions)의 source_type='report_item' 중 source_id 에 해당하는
 * daily_report_items 행이 더는 없는 것. 삭제 시 원장 되돌리기를 건너뛰던 결함(화면 상태 지연)으로
 * 생겼다. 지금은 화면·서버 트리거(docs/db/fx_report_item_delete_sync.sql)가 함께 되돌리므로
 * 새로 생기지 않는다 — 이 훅은 이미 남은 것을 외화거래명세 탭에서 정리하기 위한 것이다.
 *
 * 정리 = sync_report_item_ledger(source_id, p_remove=true). 항목이 없으면 서버가 원장 기록으로
 * 법인을 찾아 되돌린다. 유입 로트가 이미 처분됐으면 서버가 거부한다.
 */
import { useCallback, useEffect, useState } from 'react'
import { restRpc, restSelect } from '../lib/supabase'

export interface OrphanReportItemEntry {
  sourceId: string
  direction: 'in' | 'out'
  date: string
  amount: number
  rate: number
  memo: string | null
}

export function useOrphanReportItemLedger(company: string, currency: string) {
  const [orphans, setOrphans] = useState<OrphanReportItemEntry[]>([])
  const [loading, setLoading] = useState(false)

  const reload = useCallback(async () => {
    if (!company || !currency) { setOrphans([]); return }
    setLoading(true)
    const base = { company, currency }
    const [lots, cons] = await Promise.all([
      restSelect<{ source_id: string; acquired_date: string; original_amount: number; acq_rate: number; memo: string | null }>(
        'fx_lots', { match: base, filters: ['source_type=eq.report_item'], limit: 1000 }),
      restSelect<{ source_id: string; disposed_date: string; amount: number; disposal_rate: number; memo: string | null }>(
        'fx_lot_consumptions', { match: base, filters: ['source_type=eq.report_item'], limit: 1000 }),
    ])
    const ids = [...new Set([...(lots.data ?? []), ...(cons.data ?? [])].map(r => r.source_id).filter(Boolean))]
    if (!ids.length) { setOrphans([]); setLoading(false); return }
    // 조회 실패 시엔 아무것도 고아로 보지 않는다 — 살아 있는 항목을 고아로 잘못 보여주면 안 된다
    const alive = await restSelect<{ id: string }>('daily_report_items', {
      filters: [`id=in.(${ids.join(',')})`], limit: 1000,
    })
    if (alive.error) { setOrphans([]); setLoading(false); return }
    const aliveSet = new Set((alive.data ?? []).map(r => r.id))

    const out: OrphanReportItemEntry[] = []
    for (const l of lots.data ?? []) {
      if (aliveSet.has(l.source_id)) continue
      out.push({ sourceId: l.source_id, direction: 'in', date: l.acquired_date,
        amount: Number(l.original_amount), rate: Number(l.acq_rate), memo: l.memo })
    }
    // 유출은 여러 로트에서 소진될 수 있어 source_id 단위로 합친다
    const outBy = new Map<string, OrphanReportItemEntry & { krw: number }>()
    for (const c of cons.data ?? []) {
      if (aliveSet.has(c.source_id)) continue
      const prev = outBy.get(c.source_id)
      const amt = Number(c.amount)
      if (prev) { prev.amount += amt; prev.krw += amt * Number(c.disposal_rate) }
      else outBy.set(c.source_id, { sourceId: c.source_id, direction: 'out', date: c.disposed_date,
        amount: amt, rate: Number(c.disposal_rate), memo: c.memo, krw: amt * Number(c.disposal_rate) })
    }
    for (const o of outBy.values()) {
      const { krw, ...rest } = o
      out.push({ ...rest, rate: rest.amount > 0 ? krw / rest.amount : rest.rate })
    }
    out.sort((a, b) => b.date.localeCompare(a.date))
    setOrphans(out)
    setLoading(false)
  }, [company, currency])

  useEffect(() => { void reload() }, [reload])

  /** 원장에서 정리(되돌리기) — 오류 문구(없으면 null) */
  const purge = useCallback(async (sourceId: string, by: string) => {
    const { error } = await restRpc('sync_report_item_ledger', {
      p_item_id: sourceId, p_txn_date: null, p_by: by, p_remove: true,
    })
    if (error) return error.message
    await reload()
    return null
  }, [reload])

  return { orphans, loading, reload, purge }
}
