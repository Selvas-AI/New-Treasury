/**
 * useReportItemLedger — 자금일보 항목 중 외화거래명세(원장)에 반영된 것 (2026-11-25)
 *
 * 원장 쪽 기록: fx_lots / fx_lot_consumptions 의 source_type='report_item', source_id=항목 id.
 * 항목 행의 "원장 반영됨 / 환율 필요" 배지가 이 결과를 쓴다.
 *
 * ⚠ 원장을 다시 계산하지 않는다 — 반영 여부만 본다. 반영·해제는 서버 RPC
 *   sync_report_item_ledger 가 한다(규칙은 lib/fxReportItemLedger 와 SQL 이 같다).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { restRpc, restSelect } from '../lib/supabase'
import { isLedgerRpcMissing } from '../lib/fxReportItemLedger'

export function useReportItemLedger(itemIds: string[]) {
  const [reflected, setReflected] = useState<Set<string>>(new Set())
  const key = [...itemIds].sort().join(',')
  // ⚠ 항상 **최신** 항목 목록으로 조회한다 (2026-11-27 실사고 수정).
  //   과거엔 refetch 가 만들어질 때의 key 를 붙잡고 있었다. 항목 추가 직후 sync 가 부른 refetch 는
  //   새 항목이 빠진 옛 key 로 조회해 "반영됨" 목록에서 새 항목을 지웠고, 그 상태로 항목을 삭제하면
  //   원장 되돌리기를 건너뛰어 외화거래명세에 내역이 남았다.
  const keyRef = useRef(key)
  keyRef.current = key
  const seqRef = useRef(0)

  const refetch = useCallback(async () => {
    const k = keyRef.current
    const seq = ++seqRef.current
    if (!k) { setReflected(new Set()); return }
    const filter = [`source_type=eq.report_item`, `source_id=in.(${k})`]
    const [lots, cons] = await Promise.all([
      restSelect<{ source_id: string }>('fx_lots', { filters: filter, limit: 1000 }),
      restSelect<{ source_id: string }>('fx_lot_consumptions', { filters: filter, limit: 1000 }),
    ])
    if (seq !== seqRef.current) return   // 더 늦게 시작한 조회가 있으면 그 결과를 쓴다
    const ids = new Set<string>()
    for (const r of lots.data ?? []) ids.add(r.source_id)
    for (const r of cons.data ?? []) ids.add(r.source_id)
    setReflected(ids)
  }, [])

  useEffect(() => { void refetch() }, [key, refetch])

  /**
   * 항목 1건을 원장과 맞춘다 — 기존 반영을 되돌리고 현재 값으로 다시 반영.
   * @param txnDate 거래일 = 자금일보 보고대상일(작성일의 전영업일)
   * @param remove  true = 반영만 되돌린다(항목 삭제 직전)
   * @returns 오류 문구(없으면 null)
   */
  const sync = useCallback(async (itemId: string, txnDate: string, by: string, remove = false) => {
    const { error } = await restRpc('sync_report_item_ledger', {
      p_item_id: itemId, p_txn_date: txnDate, p_by: by, p_remove: remove,
    })
    if (error) {
      return isLedgerRpcMissing(error.message)
        ? '외화거래명세 자동 반영은 아직 켜지지 않았습니다(docs/db/fx_report_item_ledger.sql 실행 필요). 자금일보 항목은 저장됐습니다.'
        : error.message
    }
    await refetch()
    return null
  }, [refetch])

  return useMemo(() => ({ reflected, refetch, sync }), [reflected, refetch, sync])
}
