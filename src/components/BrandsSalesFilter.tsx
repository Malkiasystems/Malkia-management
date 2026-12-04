import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { brandsScopeLabels, type BrandsScope, type BrandsReceipt } from '../lib/brandsSales'

async function loadBrandsProducts() {
  const { data, error } = await supabase.rpc('brands_product_receipts')
  if (error) throw error
  return new Map((data as BrandsReceipt[]).map(row => [row.product_id, row]))
}

export function useBrandsSalesFilter(wholesale: boolean) {
  const [selection, setSelection] = useState<BrandsScope>('all')
  const [receipts, setReceipts] = useState<Map<string, BrandsReceipt> | null>(null)
  const [error, setError] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!wholesale) return
    let current = true
    setReceipts(null)
    setError(false)
    loadBrandsProducts().then(products => { if (current) setReceipts(products) })
      .catch(() => { if (current) setError(true) })
    return () => { current = false }
  }, [wholesale, version])
  return { scope: wholesale ? selection : 'all' as BrandsScope, setSelection, receipts, error,
    reload: () => setVersion(v => v + 1) }
}

export function BrandsSalesFilter({ filter }: { filter: ReturnType<typeof useBrandsSalesFilter> }) {
  return <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 12 }}>
    Product source
    <select className="form-input" style={{ width: 'auto' }} value={filter.scope}
      onChange={e => filter.setSelection(e.target.value as BrandsScope)}>
      {(Object.keys(brandsScopeLabels) as BrandsScope[]).map(key =>
        <option key={key} value={key} disabled={key !== 'all' && !filter.receipts}>{brandsScopeLabels[key]}</option>)}
    </select>
    {filter.error ? <button type="button" className="btn btn-ghost btn-sm" onClick={filter.reload}>Retry supplier lookup</button>
      : !filter.receipts && <span role="status">Loading supplier products…</span>}
  </label>
}
