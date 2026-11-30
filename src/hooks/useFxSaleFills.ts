/**
 * useFxSaleFills — 자금일보 보고대상일에 연동할 외화 매각 체결 (2026-11-30)
 * 규칙은 lib/fxSaleLink 가 정본이다. 이 훅은 조회와 입금 계좌 지정만 한다.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { restRpc, restSelect } from '../lib/supabase'
import { FX_SALE_LINK_FROM, linkedSaleFills, type SaleFillRow, type SaleKrwAccount } from '../lib/fxSaleLink'

/** 체결 입금 계좌 지정 — 오류 문구(없으면 null). SQL 미적용이면 원인을 안내한다 */
export async function setFxFillKrwAccount(fillId: string, account: SaleKrwAccount): Promise<string | null> {
  const { error } = await restRpc('set_fx_fill_krw_account', { p_fill_id: fillId, p_account: account })
  if (!error) return null
  return /set_fx_fill_krw_account|Could not find the function|PGRST202/i.test(error.message ?? '')
    ? '입금 계좌 지정 기능이 아직 켜지지 않았습니다(docs/db/fx_fill_krw_account.sql 실행 필요). 보통예금으로 연동됩니다.'
    : error.message
}

export function useFxSaleFills(company: string | null, txnDate: string | null) {
  const [rows, setRows] = useState<SaleFillRow[]>([])
  const enabled = !!company && !!txnDate && txnDate >= FX_SALE_LINK_FROM

  const reload = useCallback(async () => {
    if (!enabled) { setRows([]); return }
    const { data } = await restSelect<SaleFillRow>('fx_trade_fills', {
      match: { company: company!, fill_date: txnDate! }, limit: 200,
    })
    setRows(data ?? [])
  }, [enabled, company, txnDate])

  useEffect(() => { void reload() }, [reload])

  const fills = useMemo(() => linkedSaleFills(rows, txnDate), [rows, txnDate])

  const setKrwAccount = useCallback(async (fillId: string, account: SaleKrwAccount) => {
    const err = await setFxFillKrwAccount(fillId, account)
    if (!err) await reload()
    return err
  }, [reload])

  return { fills, reload, setKrwAccount }
}
