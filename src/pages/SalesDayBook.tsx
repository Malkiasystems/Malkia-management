import { useState, useEffect } from 'react'
import { supabase } from '../lib/supabase'
import { BrandsSalesFilter, useBrandsSalesFilter } from '../components/BrandsSalesFilter'
import { scopeWholesaleSales, brandsScopeLabels } from '../lib/brandsSales'
import { MATERNITY_VOUCHER_FILTER } from '../lib/brandsExpense'
import { useCostVisibility, HIDDEN } from '../lib/costVisibility'
import { useIsMobile } from '../lib/useIsMobile'
import { tzs, localIso } from '../lib/utils'
import { useCategories } from '../lib/useCategories'
import CategoryFilter, { makeCategoryPredicate } from '../components/CategoryFilter'
import type { Page } from '../lib/types'
import { exportCSV as doExportCSV, exportPDF as doExportPDF, exportDetailPDF as doExportDetailPDF } from '../lib/salesDayBookExport'
import type { SDBSale, SDBExpense, SDBCreditNote, SDBTemplateSettings } from '../lib/salesDayBookExport'
import { sendWhatsAppRisitiPdf, sendWhatsAppInvoicePdf } from '../lib/wa'

interface Props {
  onNav?: (p: Page) => void
  onEdit?: (p: Page, voucherId: string) => void
}


export default function SalesDayBook({ onEdit }: Props) {
  const vis = useCostVisibility()
  const isMobile = useIsMobile()
  const [sales, setSales] = useState<SDBSale[]>([])
  // Day Close status: if today has been closed (daily_closes), say so and show
  // the variance — this page is where the cashier lands after closing.
  const [dayClosed, setDayClosed] = useState<{ closed_by: string | null; cash_variance: number } | null>(null)
  useEffect(() => {
    supabase.from('daily_closes').select('closed_by, cash_variance')
      .eq('close_date', localIso(new Date())).maybeSingle()
      .then(({ data }) => { if (data) setDayClosed({ closed_by: data.closed_by, cash_variance: Number(data.cash_variance) }) }, () => {})
  }, [])
  const [loading, setLoading] = useState(true)
  const [salesError, setSalesError] = useState('')
  const [view, setView] = useState<'detail' | 'summary'>('summary')
  const [waConfirm, setWaConfirm] = useState<any>(null)
  const [waSending, setWaSending] = useState(false)
  const [waErr, setWaErr] = useState<string | null>(null)
  const [waSentRefs, setWaSentRefs] = useState<Set<string>>(new Set())
  const [waStatus, setWaStatus] = useState<Record<string, string>>({})

  // 30-day trend
  const [trend30, setTrend30] = useState<{ date: string; total: number }[]>([])

  // Expenses + Credit Notes for PDF
  const [expenses, setExpenses] = useState<SDBExpense[]>([])
  // Rider settlement rows for the period (28 Sep): cash sales carrying a
  // rider. Fee = what the cashier pays the rider; POD = what the rider
  // owes back (a POD sale sits as draft until its receipt is posted, so
  // draft status IS the "rider still holds the cash" signal).
  const [riderRows, setRiderRows] = useState<{
    ref: string; rider_name: string; customer: string; where: string
    delivery_fee: number; pod_open: number
  }[]>([])
  const [creditNotes, setCreditNotes] = useState<SDBCreditNote[]>([])

  // PDF template settings
  const [tplSettings, setTplSettings] = useState<SDBTemplateSettings>({
    logo_url: null, logo_position: 'left', logo_width: 120, company_name: 'Malkia Wellness Group Ltd', company_tagline: 'Reimagining Motherhood', primary_color: '#85c2be'
  })

  // Filters
  const today = localIso(new Date())
  const [fromDate, setFromDate] = useState(today)
  const [toDate, setToDate] = useState(today)
  const [voucherType, setVoucherType] = useState('all')
  const brands = useBrandsSalesFilter(voucherType === 'wholesale')
  const supplierScoped = brands.scope !== 'all'
  const [statusFilter, setStatusFilter] = useState('all')
  const [searchRef, setSearchRef] = useState('')
  const [searchCustomer, setSearchCustomer] = useState('')
  const [searchProduct, setSearchProduct] = useState('')
  const [filterCat, setFilterCat] = useState('all')
  const [searchPayment, setSearchPayment] = useState('')
  const [searchSalesperson, setSearchSalesperson] = useState('')
  const { categories: _cats } = useCategories()
  const catPredicate = makeCategoryPredicate(filterCat, _cats)
  const [showFilters, setShowFilters] = useState(false)

  useEffect(() => { loadSales(); loadTplSettings(); loadTrend() }, [])

  const loadTrend = async () => {
    const end = new Date()
    const start = new Date(Date.now() - 29 * 86400000)
    const startStr = localIso(start)
    const endStr = localIso(end)
    const { data } = await supabase
      .from('vouchers')
      .select('posting_date, total_amount, type')
      .in('type', ['cash_sale', 'sales_invoice'])
      .gte('posting_date', startStr)
      .lte('posting_date', endStr)
    const byDate: Record<string, number> = {}
    for (let i = 0; i < 30; i++) {
      const d = localIso(new Date(Date.now() - (29 - i) * 86400000))
      byDate[d] = 0
    }
    ;(data || []).forEach((v: any) => {
      if (byDate[v.posting_date] !== undefined) byDate[v.posting_date] += (v.total_amount || 0)
    })
    setTrend30(Object.entries(byDate).map(([date, total]) => ({ date, total })))
  }

  const loadSales = async (from?: string, to?: string) => {
    setLoading(true)
    const f = from || fromDate
    const t = to || toDate
    setSalesError('')
    let query = supabase
      .from('vouchers')
      .select(`
        id, ref, created_at, posted_at, type, posting_date, description, total_amount, subtotal,
        payment_method, payment_split, status, notes, posted_by,
        customers (name, whatsapp, pregnancy_stage, crown_points, customer_type, code),
        voucher_lines (
          id, product_id, qty, unit_price, unit_cost, subtotal, total,
          products (name, sku, category)
        )
      `)
      .in('type', ['cash_sale', 'sales_invoice'])
      .gte('posting_date', f)
      .lte('posting_date', t)
      .order('posting_date', { ascending: false })
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })

    // Channel (retail/wholesale) is a property of the JOINED customer, not
    // of the voucher row, so it cannot be a query filter — applied
    // client-side in `filtered` instead.
    if (statusFilter !== 'all') query = query.eq('status', statusFilter)

    const data: SDBSale[] = []
    const pageSize = 500
    for (let start = 0; ; start += pageSize) {
      const page = await query.range(start, start + pageSize - 1)
      if (page.error) {
        setSales([])
        setSalesError('Could not load sales for this period. Refresh to retry.')
        setLoading(false)
        return
      }
      data.push(...page.data as unknown as SDBSale[])
      if (page.data.length < pageSize) break
    }
    setSales(data)
    // Mirror pipeline truth: map each ref to its latest receipt status so
    // auto-sends show in the register, not only this session's resends.
    if (data.length) {
      const refs = new Set((data as any[]).map(s => s.ref))
      const { data: msgs } = await supabase.from('wa_messages')
        .select('body, status, created_at')
        .in('purpose', ['receipt', 'invoice']).eq('direction', 'out')
        .order('created_at', { ascending: true }).limit(500)
      const m: Record<string, string> = {}
      for (const row of (msgs || [])) {
        const hit = (row.body || '').match(/[A-Z]{2}-\d+-\d+/)
        if (hit && refs.has(hit[0])) m[hit[0]] = row.status || 'sent'
      }
      setWaStatus(m)
    }
    // Also load expenses for this period
    loadExpenses(f, t)
    loadRiderDay(f, t)
    setLoading(false)
  }

  const loadRiderDay = async (from: string, to: string) => {
    // Both posted and draft on purpose: a draft cash sale here is a POD
    // still out with the rider — exactly what settlement needs to see.
    const { data } = await supabase.from('vouchers')
      .select('ref, rider_name, delivery_fee, total_amount, status, description, delivery_destination, upcountry_bus, customers(name)')
      .eq('type', 'cash_sale')
      .not('rider_name', 'is', null)
      .gte('posting_date', from).lte('posting_date', to)
      .in('status', ['posted', 'draft'])
      .order('rider_name')
    setRiderRows(((data as any) || []).map((v: any) => ({
      ref: v.ref,
      rider_name: v.rider_name,
      customer: v.customers?.name || (v.description || '').replace('Cash Sale — ', ''),
      where: v.delivery_destination || v.upcountry_bus || '',
      delivery_fee: v.delivery_fee || 0,
      pod_open: v.status === 'draft' ? (v.total_amount || 0) : 0,
    })))
  }

  const loadExpenses = async (from: string, to: string) => {
    // Till-relevant expenses only, visible to everyone who can open this
    // page (cashiers see the drawer expenses they record themselves).
    // Discriminator is the PAYMENT METHOD, not the voucher type: the
    // bank-payment page is a legacy alias and every payment posts as
    // type cash_payment, so filtering by type alone excludes nothing.
    // Rule: petty_cash, plus cash_payment paid by physical cash. Anything
    // electronic (rtgs / mpesa / mixx) is back-office money movement and
    // stays off the sales floor day book: salaries, supplier transfers,
    // director spends. A null payment_method is treated as hidden (safe
    // default).
    const { data } = await supabase.from('vouchers')
      .select('ref, description, total_amount, payment_method, notes')
      .or('type.eq.petty_cash,and(type.eq.cash_payment,payment_method.eq.cash)')
      .or(MATERNITY_VOUCHER_FILTER)
      .gte('posting_date', from).lte('posting_date', to)
      .eq('status', 'posted')
      .order('created_at', { ascending: false })
    if (data) setExpenses(data as any)

    const { data: cn } = await supabase.from('vouchers')
      .select('ref, description, total_amount, posting_date')
      .eq('type', 'credit_note')
      .gte('posting_date', from).lte('posting_date', to)
      .eq('status', 'posted')
      .order('created_at', { ascending: false })
    if (cn) setCreditNotes(cn as any)
  }

  const loadTplSettings = async () => {
    const { data } = await supabase.from('system_settings').select('value').eq('key', 'report_templates').single()
    if (data?.value) { try { const p = JSON.parse(data.value); setTplSettings(s => ({ ...s, ...p })) } catch {} }
  }

  // Channel test used by the filter AND the split below. Walk-ins with no
  // customer record are retail by definition.
  const isWholesale = (v: any) => (v.customers as any)?.customer_type === 'wholesale'

  // Client-side filtering
  const filtered = scopeWholesaleSales(sales, brands.scope, brands.receipts).filter(s => {
    if (voucherType === 'retail' && isWholesale(s)) return false
    if (voucherType === 'wholesale' && !isWholesale(s)) return false
    const custName = (s.customers as any)?.name?.toLowerCase() || ''
    const custWa = (s.customers as any)?.whatsapp || ''
    const products = (s.voucher_lines || []).map((l: any) => l.products?.name?.toLowerCase() || '').join(' ')
    const payment = s.payment_method?.toLowerCase() || ''
    const salesperson = s.posted_by?.toLowerCase() || ''

    if (searchRef && !s.ref.toLowerCase().includes(searchRef.toLowerCase())) return false
    if (searchCustomer && !custName.includes(searchCustomer.toLowerCase()) && !custWa.includes(searchCustomer)) return false
    if (searchProduct && !products.includes(searchProduct.toLowerCase())) return false
    if (filterCat !== 'all' && !(s.voucher_lines || []).some((l: any) => l.products && catPredicate(l.products.category))) return false
    if (searchPayment && !payment.includes(searchPayment.toLowerCase())) return false
    if (searchSalesperson && !salesperson.includes(searchSalesperson.toLowerCase())) return false
    return true
  })

  // Totals
  const totalRevenue = filtered.reduce((s, v) => s + (v.total_amount || 0), 0)
  const totalCost = filtered.reduce((s: number, sale: any) => s + (sale.voucher_lines || []).reduce((acc: number, l: any) => acc + ((l.unit_cost || 0) * (l.qty || 0)), 0), 0)
  const totalMargin = totalRevenue - totalCost
  const marginPct = totalRevenue > 0 ? Math.round((totalMargin / totalRevenue) * 100) : 0
  const podCount = filtered.filter(s => s.status === 'draft').length
  const postedCount = filtered.filter(s => s.status === 'posted').length

  // Retail vs Wholesale split — by CUSTOMER TYPE, not payment vehicle.
  // customers.customer_type: 'wholesale' (stores, supermarkets — 90 accounts)
  // vs 'cash' (retail mamas). A wholesale account paying cash on the spot is
  // still wholesale revenue; a mama invoiced on credit is still retail. The
  // voucher type answers "how was it papered"; this answers "which business
  // are we in". Walk-in cash sales with no customer record are retail by
  // definition. Variable names keep their old identifiers to leave the many
  // render call-sites untouched: cash* now means RETAIL, credit* WHOLESALE.
  const cashSales = filtered.filter(s => !isWholesale(s))
  const creditSales = filtered.filter(s => isWholesale(s))
  const cashTotal = cashSales.reduce((s, v) => s + (v.total_amount || 0), 0)
  const creditTotal = creditSales.reduce((s, v) => s + (v.total_amount || 0), 0)
  const cashPct = totalRevenue > 0 ? Math.round((cashTotal / totalRevenue) * 100) : 0
  const creditPct = totalRevenue > 0 ? Math.round((creditTotal / totalRevenue) * 100) : 0

  // Payment split — split by source (retail cash sales vs wholesale invoices)
  // so the breakdown doesn't lump them together. Previously, a single
  // paymentSplit bucket pulled in payment_method values from BOTH cash
  // sales and sales invoices; pure credit invoices fell through to their
  // raw payment_method string (often 'Debtor' or 'Credit'), causing a
  // misleading "Debtor" line to show up in what looked like a cash
  // breakdown. Now retail and wholesale are computed and rendered separately.
  const buildSplit = (rows: any[]): Record<string, number> => {
    const split: Record<string, number> = {}
    rows.forEach(s => {
      if (s.payment_split && typeof s.payment_split === 'object') {
        Object.entries(s.payment_split as Record<string, number>).forEach(([method, amount]) => {
          split[method] = (split[method] || 0) + (amount || 0)
        })
      } else {
        const method = (s.payment_method || 'Cash').trim()
        split[method] = (split[method] || 0) + (s.total_amount || 0)
      }
    })
    return split
  }
  const retailSplit: Record<string, number> = buildSplit(cashSales)
  // Wholesale (sales invoice) split. Only count what's actually been
  // received against the invoice (advance receipts), since the rest is
  // still AR and shouldn't appear as a "payment received" amount. If a
  // voucher has payment_split JSON, use it; otherwise treat the invoice
  // as unpaid and bucket it under 'Open AR (Wholesale)'.
  const wholesaleSplit: Record<string, number> = {}
  creditSales.forEach(s => {
    if (s.payment_split && typeof s.payment_split === 'object') {
      Object.entries(s.payment_split as Record<string, number>).forEach(([method, amount]) => {
        wholesaleSplit[method] = (wholesaleSplit[method] || 0) + (amount || 0)
      })
    } else {
      wholesaleSplit['Open AR (Wholesale)'] = (wholesaleSplit['Open AR (Wholesale)'] || 0) + (s.total_amount || 0)
    }
  })
  // Backward-compat: keep the combined `paymentSplit` for the CSV/PDF
  // export helpers below (they were written against the old single bucket).
  // We'll switch them later; for now build the same shape so nothing breaks.
  const paymentSplit: Record<string, number> = { ...retailSplit }
  Object.entries(wholesaleSplit).forEach(([k, v]) => {
    paymentSplit[k] = (paymentSplit[k] || 0) + v
  })

  // Expense split by payment method (bank)
  const totalExpenses = expenses.reduce((s, e) => s + (e.total_amount || 0), 0)
  const expenseSplit: Record<string, number> = {}
  expenses.forEach(e => {
    const key = e.payment_method || 'Cash'
    expenseSplit[key] = (expenseSplit[key] || 0) + (e.total_amount || 0)
  })

  // Credit notes
  const totalCreditNotes = creditNotes.reduce((s, c) => s + (c.total_amount || 0), 0)
  const netSales = totalRevenue - totalCreditNotes

  const clearFilters = () => {
    setSearchRef(''); setSearchCustomer(''); setSearchProduct('')
    setFilterCat('all'); setSearchPayment(''); setSearchSalesperson('')
    setVoucherType('all'); setStatusFilter('all'); brands.setSelection('all')
  }

  const activeFilters = [searchRef, searchCustomer, searchProduct, searchPayment, searchSalesperson].filter(Boolean).length +
    (filterCat !== 'all' ? 1 : 0) +
    (voucherType !== 'all' ? 1 : 0) + (statusFilter !== 'all' ? 1 : 0)

  // ── EXPORT: CSV ──────────────────────────────────────────────────────
  const scopeLabel = supplierScoped ? brandsScopeLabels[brands.scope] : undefined
  const exportCSV = () => doExportCSV({ scopeLabel, filtered, expenses, creditNotes, paymentSplit, expenseSplit, totalRevenue, totalExpenses, totalCreditNotes, netSales, totalCost, totalMargin, marginPct, cashTotal, creditTotal, cashCount: cashSales.length, creditCount: creditSales.length, cashPct, creditPct, fromDate, toDate, tplSettings, dayClosed })

  // ── EXPORT: PDF (Print) ──────────────────────────────────────────────
  // View-aware: Summary view → summary PDF; Detail view → per-voucher detail PDF.
  const exportPDF = () => {
    const payload = { scopeLabel, filtered, expenses, creditNotes, paymentSplit, expenseSplit, totalRevenue, totalExpenses, totalCreditNotes, netSales, totalCost, totalMargin, marginPct, cashTotal, creditTotal, cashCount: cashSales.length, creditCount: creditSales.length, cashPct, creditPct, fromDate, toDate, tplSettings }
    if (view === 'detail') doExportDetailPDF(payload)
    else doExportPDF(payload)
  }

  return (
    <div className="page" style={{ position: 'relative' }}>
      {dayClosed && (
        <>
          <div style={{ padding: '8px 14px', borderRadius: 10, marginBottom: 14, fontSize: 12.5, fontWeight: 700,
            border: '1px solid var(--green)', background: 'rgba(63,185,143,.07)', color: 'var(--green)' }}>
            Day closed{dayClosed.closed_by ? ` by ${dayClosed.closed_by}` : ''} · cash variance {Math.round(dayClosed.cash_variance).toLocaleString()} · today is locked
          </div>
        </>
      )}
      {/* HEADER */}
      <div className="page-header">
        <div>
          <div className="page-title">Sales Day Book</div>
          <div className="page-sub">
            Today's transactions · {filtered.length} vouchers · <span className="sync-dot"></span> Live
          </div>
        </div>
        <div className="page-actions">
          <button className="btn btn-ghost btn-sm" onClick={() => { loadSales(); brands.reload() }} style={{ display:"flex",alignItems:"center",gap:6  }}><svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg> Refresh</button>
          <button disabled={supplierScoped && !brands.receipts} className="btn btn-ghost btn-sm" onClick={exportPDF} style={{ display:"flex",alignItems:"center",gap:6  }}><svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg> {view === 'detail' ? 'Print / Detail PDF' : 'Print / PDF'}</button>
          <button className="btn btn-ghost btn-sm" onClick={exportCSV} style={{ display:"flex",alignItems:"center",gap:6  }}><svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="8 17 12 21 16 17"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.88 18.09A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.09"/></svg> Export CSV</button>
        </div>
      </div>

      {salesError && <p role="alert">{salesError}</p>}
      {/* DATE + VIEW CONTROLS */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: '6px 12px' }}>
          <span style={{ fontSize: 12, color: 'var(--text3)' }}>From</span>
          <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12, border: 'none', background: 'transparent' }} value={fromDate} onChange={e => setFromDate(e.target.value)} />
          <span style={{ fontSize: 12, color: 'var(--text3)' }}>To</span>
          <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12, border: 'none', background: 'transparent' }} value={toDate} onChange={e => setToDate(e.target.value)} />
          <button className="btn btn-primary btn-sm" onClick={() => { loadSales(); brands.reload() }}>Load</button>
        </div>

        {/* Quick date presets */}
        {[
          { label: 'Today', from: localIso(new Date()), to: localIso(new Date()) },
          { label: 'This Week', from: localIso(new Date(Date.now() - 6*86400000)), to: localIso(new Date()) },
          { label: 'This Month', from: localIso(new Date(new Date().getFullYear(), new Date().getMonth(), 1)), to: localIso(new Date()) },
        ].map(p => (
          <button key={p.label} className="btn btn-ghost btn-sm" onClick={() => { setFromDate(p.from); setToDate(p.to); loadSales(p.from, p.to) }}>{p.label}</button>
        ))}

        <div style={{ marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {/* Retail/Wholesale quick toggle */}
          <div style={{ display: 'flex', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', overflow: 'hidden' }}>
            <button onClick={() => setVoucherType('all')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: voucherType === 'all' ? 'var(--accent)' : 'transparent', color: voucherType === 'all' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer' }}>All</button>
            <button onClick={() => setVoucherType('retail')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: voucherType === 'retail' ? 'var(--green)' : 'transparent', color: voucherType === 'retail' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer', borderLeft: '1px solid var(--border)' }}>Retail</button>
            <button onClick={() => setVoucherType('wholesale')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: voucherType === 'wholesale' ? 'var(--blue)' : 'transparent', color: voucherType === 'wholesale' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer', borderLeft: '1px solid var(--border)' }}>Wholesale</button>
          </div>
          {voucherType === 'wholesale' && <BrandsSalesFilter filter={brands} />}
          <button onClick={() => setShowFilters(!showFilters)} className="btn btn-ghost btn-sm" style={{ position: 'relative' }}>
            Filters
            {activeFilters > 0 && <span style={{ position: 'absolute', top: -4, right: -4, width: 16, height: 16, background: 'var(--accent)', borderRadius: '50%', fontSize: 9, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700 }}>{activeFilters}</span>}
          </button>
          <div style={{ display: 'flex', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', overflow: 'hidden' }}>
            <button onClick={() => setView('summary')} style={{ padding: '6px 14px', fontSize: 12, fontWeight: 600, background: view === 'summary' ? 'var(--accent)' : 'transparent', color: view === 'summary' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer' }}>Summary</button>
            <button onClick={() => setView('detail')} style={{ padding: '6px 14px', fontSize: 12, fontWeight: 600, background: view === 'detail' ? 'var(--accent)' : 'transparent', color: view === 'detail' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer' }}>Detail</button>
          </div>
        </div>
      </div>

      {/* FILTER PANEL */}
      {showFilters && (
        <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 16, marginBottom: 16 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
            <div style={{ fontFamily: 'var(--display)', fontSize: 13, fontWeight: 700 }}>Filters</div>
            {activeFilters > 0 && <button className="btn btn-ghost btn-sm" onClick={clearFilters}>× Clear all filters</button>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 }}>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Voucher Ref</div>
              <input className="form-input" style={{ fontSize: 12 }} placeholder="e.g. CS-0001" value={searchRef} onChange={e => setSearchRef(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Customer / WhatsApp</div>
              <input className="form-input" style={{ fontSize: 12 }} placeholder="Name or number" value={searchCustomer} onChange={e => setSearchCustomer(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Product</div>
              <input className="form-input" style={{ fontSize: 12 }} placeholder="Product name" value={searchProduct} onChange={e => setSearchProduct(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Category / Group</div>
              <CategoryFilter value={filterCat} onChange={setFilterCat} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Payment Method</div>
              <input className="form-input" style={{ fontSize: 12 }} placeholder="Cash, M-Pesa, Bank" value={searchPayment} onChange={e => setSearchPayment(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Salesperson</div>
              <input className="form-input" style={{ fontSize: 12 }} placeholder="Search by salesperson" value={searchSalesperson} onChange={e => setSearchSalesperson(e.target.value)} />
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Voucher Type</div>
              <select className="form-input" style={{ fontSize: 12 }} value={voucherType} onChange={e => setVoucherType(e.target.value)}>
                <option value="all">All Channels</option>
                <option value="retail">Retail</option>
                <option value="wholesale">Wholesale</option>
              </select>
            </div>
            <div>
              <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Status</div>
              <select className="form-input" style={{ fontSize: 12 }} value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
                <option value="all">All Statuses</option>
                <option value="posted">Posted</option>
                <option value="draft">POD Pending</option>
              </select>
            </div>
          </div>
        </div>
      )}

      {/* 30-DAY SALES TREND SPARKLINE */}
      {!supplierScoped && trend30.length > 0 && (() => {
        const maxVal = Math.max(...trend30.map(d => d.total), 1)
        const avg = trend30.reduce((s, d) => s + d.total, 0) / trend30.length
        const last7 = trend30.slice(-7).reduce((s, d) => s + d.total, 0)
        const prev7 = trend30.slice(-14, -7).reduce((s, d) => s + d.total, 0)
        const wowPct = prev7 > 0 ? Math.round(((last7 - prev7) / prev7) * 100) : 0
        const w = 100, h = 28
        const points = trend30.map((d, i) => {
          const x = (i / (trend30.length - 1)) * w
          const y = h - (d.total / maxVal) * h
          return `${x},${y}`
        }).join(' ')
        const areaPoints = `0,${h} ${points} ${w},${h}`
        return (
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: '10px 14px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 16 }}>
            <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 0.5, minWidth: 80 }}>30-day trend</div>
            <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ flex: 1, height: 32 }}>
              <polygon points={areaPoints} fill="var(--accent)" opacity="0.15" />
              <polyline points={points} fill="none" stroke="var(--accent)" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
            </svg>
            <div style={{ display: 'flex', gap: 16, fontSize: 11, fontFamily: 'var(--mono)' }}>
              <div>
                <div style={{ color: 'var(--text3)', fontSize: 9, textTransform: 'uppercase' }}>Daily Avg</div>
                <div style={{ color: 'var(--text)', fontWeight: 600 }}>{tzs(Math.round(avg))}</div>
              </div>
              <div>
                <div style={{ color: 'var(--text3)', fontSize: 9, textTransform: 'uppercase' }}>Last 7d</div>
                <div style={{ color: 'var(--text)', fontWeight: 600 }}>{tzs(last7)}</div>
              </div>
              <div>
                <div style={{ color: 'var(--text3)', fontSize: 9, textTransform: 'uppercase' }}>WoW</div>
                <div style={{ color: wowPct >= 0 ? 'var(--green)' : 'var(--red)', fontWeight: 700 }}>{wowPct >= 0 ? '+' : ''}{wowPct}%</div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* STAT CARDS */}
      <div className="grid mobile-metric-grid" style={{ gridTemplateColumns: 'repeat(5, 1fr)', gap: 14, marginBottom: 20 }}>
        <div className="stat-card green"><div className="stat-label">Total Revenue</div><div className="stat-value">{totalRevenue >= 1000000 ? (totalRevenue/1000000).toFixed(2)+'M' : (totalRevenue/1000).toFixed(0)+'K'}</div><div className="stat-change up">{filtered.length} vouchers</div></div>
        <div className="stat-card green"><div className="stat-label">Retail Sales</div><div className="stat-value">{cashTotal >= 1000000 ? (cashTotal/1000000).toFixed(2)+'M' : (cashTotal/1000).toFixed(0)+'K'}</div><div className="stat-change up">{cashSales.length} txns · {cashPct}%</div></div>
        <div className="stat-card blue"><div className="stat-label">Wholesale Sales</div><div className="stat-value">{creditTotal >= 1000000 ? (creditTotal/1000000).toFixed(2)+'M' : (creditTotal/1000).toFixed(0)+'K'}</div><div className="stat-change up">{creditSales.length} txns · {creditPct}%</div></div>
        <div className="stat-card amber"><div className="stat-label">Avg Sale</div><div className="stat-value">{filtered.length > 0 ? tzs(Math.round(totalRevenue / filtered.length)) : '—'}</div><div className="stat-change up">Per transaction</div></div>
        <div className="stat-card yellow"><div className="stat-label">Gross Margin</div><div className="stat-value">{vis.margin(marginPct)}</div><div className="stat-change up">{vis.canViewMargin ? tzs(totalMargin) : HIDDEN}</div></div>
      </div>

      {/* RIDER SETTLEMENT — who carries deliveries today, what to pay
          them (fees) and what to collect back (open PODs). Forward-only:
          sales from before 28 Sep carry no rider data. */}
      {!supplierScoped && riderRows.length > 0 && (
        <div className="card card-sm" style={{ marginBottom: 20 }}>
          <div className="card-title" style={{ marginBottom: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M15 17.5h-4l-3-9h3l4 6h3.5"/><path d="M12 8.5h3l1.5 3"/></svg>
            Rider Settlement
          </div>
          <div style={{ fontSize: 10.5, color: 'var(--text3)', marginBottom: 10 }}>
            Pay each rider their delivery fees; collect open POD cash they still hold. PODs clear from this list the moment their receipt is posted.
          </div>
          <div className="table-wrap">
            <table className="data-table" style={{ width: '100%' }}>
              <thead><tr>
                <th>Rider</th><th>Sale</th><th>Customer</th><th>Where</th>
                <th className="td-right">Fee to pay (TZS)</th>
                <th className="td-right">POD to collect (TZS)</th>
              </tr></thead>
              <tbody>
                {(() => {
                  const riders = [...new Set(riderRows.map(r => r.rider_name))]
                  return riders.map(name => {
                    const rows = riderRows.filter(r => r.rider_name === name)
                    const feeSum = rows.reduce((s, r) => s + r.delivery_fee, 0)
                    const podSum = rows.reduce((s, r) => s + r.pod_open, 0)
                    return (
                      <>
                        {rows.map((r, i) => (
                          <tr key={r.ref}>
                            <td style={{ fontWeight: i === 0 ? 700 : 400, color: i === 0 ? 'var(--text)' : 'var(--text3)' }}>{i === 0 ? name : ''}</td>
                            <td className="td-mono">{r.ref}</td>
                            <td>{r.customer}</td>
                            <td style={{ fontSize: 12, color: 'var(--text3)' }}>{r.where || '—'}</td>
                            <td className="td-right td-mono">{r.delivery_fee > 0 ? r.delivery_fee.toLocaleString() : '—'}</td>
                            <td className="td-right td-mono" style={{ color: r.pod_open > 0 ? 'var(--yellow)' : undefined }}>{r.pod_open > 0 ? r.pod_open.toLocaleString() : '—'}</td>
                          </tr>
                        ))}
                        <tr key={name + '-total'} style={{ background: 'var(--surface2)' }}>
                          <td colSpan={4} style={{ fontSize: 11, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.5px' }}>{name} — settle</td>
                          <td className="td-right td-mono" style={{ fontWeight: 800, color: 'var(--red)' }}>{feeSum > 0 ? feeSum.toLocaleString() : '—'}</td>
                          <td className="td-right td-mono" style={{ fontWeight: 800, color: 'var(--green)' }}>{podSum > 0 ? podSum.toLocaleString() : '—'}</td>
                        </tr>
                      </>
                    )
                  })
                })()}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* PAYMENT SPLIT (Retail + Wholesale) + STATUS */}
      <div className="grid g2" style={{ marginBottom: 20 }}>
        {!supplierScoped && <div className="card card-sm">
          <div className="card-title" style={{ marginBottom: 12 }}>Payment Split</div>

          {/* Retail (cash sales) */}
          <div style={{ marginBottom: 14 }}>
            <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 6, fontWeight: 700 }}>
              Retail <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({tzs(cashTotal)})</span>
            </div>
            {Object.keys(retailSplit).length === 0 ? (
              <div style={{ fontSize: 11, color: 'var(--text3)', fontStyle: 'italic' }}>No retail sales in this period</div>
            ) : Object.entries(retailSplit).map(([method, amount], i) => {
              const pct = cashTotal > 0 ? (amount / cashTotal) * 100 : 0
              return (
                <div key={'r' + i} style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 }}>
                    <span style={{ color: 'var(--text3)' }}>{method}</span>
                    <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{tzs(amount)} <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({pct.toFixed(0)}%)</span></span>
                  </div>
                  <div style={{ height: 5, background: 'var(--surface3)', borderRadius: 3 }}>
                    <div style={{ height: '100%', width: `${pct}%`, background: method.includes('Cash') ? 'var(--green)' : method.includes('Pesa') || method.includes('pesa') ? 'var(--blue)' : 'var(--accent)', borderRadius: 3 }}></div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Wholesale (sales invoices) — separate block so debtor/AR
              entries don't get mixed into the cash breakdown. */}
          <div>
            <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 6, fontWeight: 700, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              Wholesale — Sales Invoices <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({tzs(creditTotal)})</span>
            </div>
            {Object.keys(wholesaleSplit).length === 0 ? (
              <div style={{ fontSize: 11, color: 'var(--text3)', fontStyle: 'italic' }}>No wholesale invoices in this period</div>
            ) : Object.entries(wholesaleSplit).map(([method, amount], i) => {
              const pct = creditTotal > 0 ? (amount / creditTotal) * 100 : 0
              const isOpenAR = method.startsWith('Open AR')
              return (
                <div key={'w' + i} style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 3 }}>
                    <span style={{ color: isOpenAR ? 'var(--yellow, #f59e0b)' : 'var(--text3)', fontWeight: isOpenAR ? 600 : 400 }}>{method}</span>
                    <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{tzs(amount)} <span style={{ color: 'var(--text3)', fontWeight: 400 }}>({pct.toFixed(0)}%)</span></span>
                  </div>
                  <div style={{ height: 5, background: 'var(--surface3)', borderRadius: 3 }}>
                    <div style={{ height: '100%', width: `${pct}%`, background: isOpenAR ? 'var(--yellow, #f59e0b)' : 'var(--accent)', borderRadius: 3 }}></div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>}
        <div className="card card-sm">
          <div className="card-title" style={{ marginBottom: 12 }}>Voucher Status</div>
          <div style={{ display: 'flex', gap: 14, marginBottom: 14 }}>
            <div style={{ flex: 1, background: 'var(--green-dim)', border: '1px solid rgba(0,229,160,.2)', borderRadius: 'var(--r)', padding: 12, textAlign: 'center' }}>
              <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--green)', fontFamily: 'var(--display)' }}>{postedCount}</div>
              <div style={{ fontSize: 11, color: 'var(--text3)' }}>Posted ✓</div>
            </div>
            <div style={{ flex: 1, background: 'var(--yellow-dim)', border: '1px solid rgba(255,211,42,.2)', borderRadius: 'var(--r)', padding: 12, textAlign: 'center' }}>
              <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--yellow)', fontFamily: 'var(--display)' }}>{podCount}</div>
              <div style={{ fontSize: 11, color: 'var(--text3)' }}>POD Pending </div>
            </div>
            <div style={{ flex: 1, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12, textAlign: 'center' }}>
              <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--text)', fontFamily: 'var(--display)' }}>{filtered.length}</div>
              <div style={{ fontSize: 11, color: 'var(--text3)' }}>Total</div>
            </div>
          </div>
          {filtered.length > 0 && (
            <div style={{ fontSize: 12, color: 'var(--text3)' }}>
              Avg sale: <span style={{ color: 'var(--text)', fontFamily: 'var(--mono)', fontWeight: 600 }}>{tzs(Math.round(totalRevenue / filtered.length))}</span> ·
              Avg margin: <span style={{ color: 'var(--green)', fontFamily: 'var(--mono)', fontWeight: 600 }}> {vis.margin(marginPct)}</span>
            </div>
          )}
        </div>
      </div>

      {/* ── SUMMARY VIEW ────────────────────────── */}
      {view === 'summary' && (
        <div className="card">
          <div className="card-header" style={{ marginBottom: 14 }}>
            <div>
              <div className="card-title">Sales Register — Summary</div>
              <div className="card-sub">{filtered.length} transactions · {fromDate} to {toDate}</div>
            </div>
          </div>
          {loading ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>Loading…</div>
          ) : filtered.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>No sales found for this period and filters.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Voucher No</th>
                    <th>Customer</th>
                    <th>WhatsApp</th>
                    <th>Payment / Bank</th>
                    <th>Salesperson</th>
                    <th>Status</th>
                    <th className="td-right">Amount (TZS)</th>
                    <th style={{ width: 30 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((s, i) => (
                    <tr key={i} onClick={() => onEdit?.(s.type === 'sales_invoice' ? 'sales-invoice' : 'cash-sale', s.id)} style={{ cursor: 'pointer' }} onMouseEnter={e => (e.currentTarget.style.background = 'var(--surface2)')} onMouseLeave={e => (e.currentTarget.style.background = '')}>
                      <td className="td-mono" style={{ color: 'var(--text3)', fontSize: 11 }}>{s.posting_date}</td>
                      <td className="td-mono td-amber">{s.ref}</td>
                      <td className="td-bold">{(s.customers as any)?.name || '—'}</td>
                      <td className="td-mono" style={{ color: 'var(--wa)', fontSize: 11 }}>{(s.customers as any)?.whatsapp || '—'}</td>
                      <td>
                        <span className={`pill ${s.payment_method?.includes('Cash') ? 'pill-green' : s.payment_method?.includes('M-Pesa') ? 'pill-blue' : s.payment_method?.includes('Mixx') ? 'pill-yellow' : s.payment_method?.includes('NMB') ? 'pill-blue' : s.payment_method?.includes('CRDB') ? 'pill-green' : s.payment_method?.includes('POS') ? 'pill-gray' : 'pill-amber'}`} style={{ fontSize: 10 }}>
                          {s.payment_method?.includes('Cash') ? '' : s.payment_method?.includes('M-Pesa') ? '' : s.payment_method?.includes('Mixx') ? '' : s.payment_method?.includes('NMB') ? '' : s.payment_method?.includes('CRDB') ? '' : s.payment_method?.includes('POS') ? '' : ''} {s.payment_method}
                        </span>
                      </td>
                      <td style={{ fontSize: 11, color: 'var(--text3)' }}>{s.posted_by || '—'}</td>
                      <td><span className={`pill ${s.status === 'posted' ? 'pill-green' : 'pill-yellow'}`} style={{ fontSize: 10 }}>{s.status === 'draft' ? 'POD' : 'Posted ✓'}</span></td>
                      <td className="td-right td-mono td-green" style={{ fontWeight: 600 }}>{s.total_amount?.toLocaleString()}</td>
                      <td style={{ width: 64 }} onClick={e => e.stopPropagation()}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          {s.status === 'posted' && (s.customers as any)?.whatsapp && (
                            (waSentRefs.has(s.ref) || ['delivered','read','sent','queued','accepted'].includes(waStatus[s.ref] || '')) ? (
                              <span
                                title={waStatus[s.ref] === 'read' ? 'Risiti imesomwa' : waStatus[s.ref] === 'delivered' ? 'Risiti imefika' : 'Risiti imetumwa'}
                                onClick={() => { setWaErr(null); setWaConfirm(sales.find(original => original.id === s.id) || s) }}
                                style={{ color: waStatus[s.ref] === 'read' ? '#0a84ff' : '#25D366', fontSize: 13, fontWeight: 700, cursor: 'pointer' }}>
                                {['delivered','read'].includes(waStatus[s.ref] || '') ? '✓✓' : '✓'}
                              </span>
                            ) : waStatus[s.ref] === 'failed' ? (
                              <button title="Imeshindikana — jaribu tena" onClick={() => { setWaErr(null); setWaConfirm(sales.find(original => original.id === s.id) || s) }}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, color: '#ef4444', fontSize: 12, fontWeight: 800 }}>!</button>
                            ) : (
                              <button title="Tuma risiti WhatsApp" onClick={() => { setWaErr(null); setWaConfirm(sales.find(original => original.id === s.id) || s) }}
                                style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 2, lineHeight: 0 }}>
                                <svg width="15" height="15" fill="none" stroke="#25D366" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
                              </button>
                            )
                          )}
                          <svg onClick={() => onEdit?.(s.type === 'sales_invoice' ? 'sales-invoice' : 'cash-sale', s.id)} style={{ cursor: 'pointer' }} width="14" height="14" fill="none" stroke="var(--text3)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                    <td colSpan={7} className="td-bold" style={{ padding: '12px 14px' }}>TOTALS — {filtered.length} transactions</td>
                    <td className="td-right td-mono td-green" style={{ fontSize: 15, fontWeight: 800, padding: '12px 14px' }}>{totalRevenue.toLocaleString()}</td>
                    <td></td>
                  </tr>
                  {voucherType === 'all' && (
                    <>
                      <tr style={{ background: 'var(--surface)', fontSize: 12 }}>
                        <td colSpan={7} style={{ padding: '8px 14px 8px 30px', color: 'var(--text3)' }}>
                          <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--green)', borderRadius: 2, marginRight: 8, verticalAlign: 'middle' }}></span>
                          Retail Sales ({cashSales.length} txns · {cashPct}%)
                        </td>
                        <td className="td-right td-mono" style={{ color: 'var(--green)', fontWeight: 700, padding: '8px 14px' }}>{cashTotal.toLocaleString()}</td>
                        <td></td>
                      </tr>
                      <tr style={{ background: 'var(--surface)', fontSize: 12 }}>
                        <td colSpan={7} style={{ padding: '8px 14px 8px 30px', color: 'var(--text3)' }}>
                          <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--blue)', borderRadius: 2, marginRight: 8, verticalAlign: 'middle' }}></span>
                          Wholesale Sales ({creditSales.length} txns · {creditPct}%)
                        </td>
                        <td className="td-right td-mono" style={{ color: 'var(--blue)', fontWeight: 700, padding: '8px 14px' }}>{creditTotal.toLocaleString()}</td>
                        <td></td>
                      </tr>
                      {(() => {
                        const guest = filtered.filter(s => (s.customers as any)?.code === 'WALKIN')
                        if (!guest.length) return null
                        const gTotal = guest.reduce((a, s) => a + (s.total_amount || 0), 0)
                        return (
                          <tr style={{ background: 'var(--surface)', fontSize: 12 }}>
                            <td colSpan={7} style={{ padding: '8px 14px 8px 30px', color: 'var(--text3)' }}>
                              <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--text3)', borderRadius: 2, marginRight: 8, verticalAlign: 'middle' }}></span>
                              Guest (anonymous) Sales ({guest.length} txns · included in retail)
                            </td>
                            <td className="td-right td-mono" style={{ color: 'var(--text2)', fontWeight: 700, padding: '8px 14px' }}>{gTotal.toLocaleString()}</td>
                            <td></td>
                          </tr>
                        )
                      })()}
                    </>
                  )}
                </tfoot>
              </table>
            </div>
          )}
        </div>
      )}

      {waConfirm && (
        <div onClick={() => { if (!waSending) setWaConfirm(null) }} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.45)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 14, padding: 22, width: 340, boxShadow: '0 20px 60px rgba(0,0,0,.3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <svg width="18" height="18" fill="none" stroke="#25D366" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
              <div style={{ fontWeight: 800, fontSize: 15 }}>Tuma Risiti WhatsApp</div>
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--text2)', marginBottom: 6 }}>
              <div><span style={{ fontFamily: 'var(--mono)', color: 'var(--amber)' }}>{waConfirm.ref}</span> · TZS <b>{Number(waConfirm.total_amount || 0).toLocaleString()}</b></div>
              <div style={{ fontWeight: 700, color: 'var(--text)' }}>{(waConfirm.customers as any)?.name || '—'}</div>
              <div style={{ fontFamily: 'var(--mono)', color: '#25D366' }}>{(waConfirm.customers as any)?.whatsapp}</div>
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text3)', marginBottom: 14 }}>{waConfirm?.type === 'sales_invoice' ? 'Ankara' : 'Risiti'} ya PDF itatumwa kwa namba hii. Hakikisha ni mteja sahihi.</div>
            {waErr && <div style={{ fontSize: 12, color: 'var(--red)', background: 'rgba(220,60,60,.08)', border: '1px solid rgba(220,60,60,.25)', borderRadius: 8, padding: '8px 10px', marginBottom: 12 }}>{waErr}</div>}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button className="btn btn-ghost btn-sm" disabled={waSending} onClick={() => setWaConfirm(null)}>Ghairi</button>
              <button className="btn btn-sm" disabled={waSending} style={{ background: '#25D366', color: '#fff', border: 'none', fontWeight: 700, opacity: waSending ? .6 : 1 }}
                onClick={async () => {
                  setWaSending(true); setWaErr(null)
                  try {
                    if (waConfirm?.type === 'sales_invoice') await sendWhatsAppInvoicePdf(waConfirm.ref)
                    else await sendWhatsAppRisitiPdf(waConfirm.ref)
                    setWaSentRefs(prev => new Set(prev).add(waConfirm.ref))
                    setWaConfirm(null)
                  } catch (err: any) {
                    setWaErr(err?.message || 'Imeshindikana kutuma. Jaribu tena.')
                  }
                  setWaSending(false)
                }}>{waSending ? 'Inatuma…' : 'Tuma Sasa'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── DETAIL VIEW ─────────────────────────── */}
      {view === 'detail' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>Loading…</div>
          ) : filtered.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>No sales found for this period and filters.</div>
          ) : (
            filtered.map((s, i) => {
              const custMargin = (s.voucher_lines || []).reduce((acc: number, l: any) => acc + ((l.unit_price - l.unit_cost) * l.qty), 0)
              const custMarginPct = (s.total_amount || 0) > 0 ? Math.round((custMargin / (s.total_amount || 1)) * 100) : 0
              return (
                <div key={i} className="card" style={{ borderLeft: `3px solid ${s.status === 'draft' ? 'var(--yellow)' : 'var(--green)'}` }}>
                  {/* Voucher Header */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14 }}>
                    <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
                      <div>
                        <div style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 800, color: 'var(--accent)' }}>{s.ref}</div>
                        <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>{s.posting_date} · {s.posted_by}</div>
                      </div>
                      <span className={`pill ${s.status === 'posted' ? 'pill-green' : 'pill-yellow'}`}>{s.status === 'draft' ? 'POD Pending' : 'Posted ✓'}</span>
                      <span className={`pill ${s.payment_method?.includes('Cash') ? 'pill-green' : s.payment_method?.includes('M-Pesa') ? 'pill-blue' : s.payment_method?.includes('Mixx') ? 'pill-yellow' : s.payment_method?.includes('NMB') ? 'pill-blue' : s.payment_method?.includes('CRDB') ? 'pill-green' : s.payment_method?.includes('POS') ? 'pill-gray' : 'pill-amber'}`}>
                        {s.payment_method?.includes('Cash') ? '' : s.payment_method?.includes('M-Pesa') ? '' : s.payment_method?.includes('Mixx') ? '' : s.payment_method?.includes('NMB') ? '' : s.payment_method?.includes('CRDB') ? '' : s.payment_method?.includes('POS') ? '' : ''} {s.payment_method}
                      </span>
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div style={{ fontFamily: 'var(--display)', fontSize: 22, fontWeight: 800, color: 'var(--green)' }}>{tzs(s.total_amount || 0)}</div>
                      <div style={{ fontSize: 11, color: s.status === 'draft' ? 'var(--yellow)' : 'var(--text3)', fontFamily: 'var(--mono)' }}>
                        {s.status === 'draft' ? 'Receipt pending' : '✓ Receipted'}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12, marginBottom: 14 }}>
                    {/* Customer */}
                    <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12 }}>
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 8 }}>Customer</div>
                      <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)', marginBottom: 4 }}>{(s.customers as any)?.name || '—'}</div>
                      <div style={{ fontSize: 11, color: 'var(--wa)', fontFamily: 'var(--mono)' }}>{(s.customers as any)?.whatsapp || '—'}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>{(s.customers as any)?.pregnancy_stage || '—'}</div>
                      <div style={{ fontSize: 11, color: 'var(--yellow)', marginTop: 4, fontFamily: 'var(--mono)' }}>{((s.customers as any)?.crown_points || 0).toLocaleString()} pts</div>
                    </div>

                    {/* Financial Summary */}
                    <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12 }}>
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 8 }}>Financials</div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, padding: '2px 0' }}>
                        <span style={{ color: 'var(--text3)' }}>Total</span>
                        <span style={{ fontFamily: 'var(--mono)', fontWeight: 600 }}>{tzs(s.total_amount || 0)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, padding: '4px 0', borderTop: '1px solid var(--border)', marginTop: 4 }}>
                        <span style={{ color: 'var(--text3)' }}>Margin</span>
                        <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)', fontWeight: 700 }}>{custMarginPct}% · {tzs(custMargin)}</span>
                      </div>
                      {s.notes && <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 6, fontStyle: 'italic' }}> {s.notes}</div>}
                    </div>

                    {/* Crown Points + CRM */}
                    <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12 }}>
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 8 }}>CRM & Loyalty</div>
                      <div style={{ fontSize: 13, color: 'var(--yellow)', fontFamily: 'var(--mono)', fontWeight: 700, marginBottom: 6 }}>
                        {supplierScoped ? 'Customer loyalty' : `+${Math.round((s.total_amount || 0) / 1000)} Crown pts earned`}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text3)' }}>Total pts: {((s.customers as any)?.crown_points || 0).toLocaleString()}</div>
                      <div style={{ fontSize: 11, color: 'var(--green)', marginTop: 4 }}>WhatsApp receipt {s.status === 'draft' ? 'pending' : 'sent'}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4, fontFamily: 'var(--mono)' }}>Posted by: {s.posted_by}</div>
                    </div>
                  </div>

                  {/* Line Items */}
                  {/* On a phone the eight-column table was squeezed until every
                      heading and product name broke one letter per line (Joe,
                      29 Dec 2026). Phones get one compact block per item
                      instead, showing the same figures; wider screens keep the
                      table unchanged. */}
                  {(s.voucher_lines || []).length > 0 && isMobile && (
                    <div style={{ border: '1px solid var(--border)', borderRadius: 'var(--r)', overflow: 'hidden' }}>
                      {(s.voucher_lines as any[]).map((l, li) => {
                        const linePct = l.unit_price > 0 ? Math.round(((l.unit_price - l.unit_cost) / l.unit_price) * 100) : 0
                        return (
                          <div key={li} style={{ padding: '10px 12px', borderTop: li ? '1px solid var(--border)' : 'none' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10 }}>
                              <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--text)', minWidth: 0 }}>{l.products?.name || '—'}</div>
                              <div style={{ fontFamily: 'var(--mono)', fontWeight: 700, fontSize: 13, color: 'var(--green)', whiteSpace: 'nowrap' }}>{(l.total || 0).toLocaleString()}</div>
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>
                              <span style={{ fontFamily: 'var(--mono)' }}>{l.products?.sku || '—'}</span>{l.products?.category ? ` · ${l.products.category}` : ''}
                            </div>
                            <div style={{ fontSize: 11.5, color: 'var(--text2)', marginTop: 4, fontFamily: 'var(--mono)', display: 'flex', flexWrap: 'wrap', gap: '2px 12px' }}>
                              <span style={{ whiteSpace: 'nowrap' }}>{l.qty} × {(l.unit_price || 0).toLocaleString()}</span>
                              <span style={{ whiteSpace: 'nowrap', color: 'var(--text3)' }}>cost {(l.unit_cost || 0).toLocaleString()}</span>
                              <span style={{ whiteSpace: 'nowrap', color: 'var(--green)' }}>margin {linePct}%</span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                  {(s.voucher_lines || []).length > 0 && !isMobile && (
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr style={{ background: 'var(--surface3)' }}>
                            <th>SKU</th><th>Product</th><th>Category</th>
                            <th className="td-right" style={{ width: 60 }}>Qty</th>
                            <th className="td-right" style={{ width: 120 }}>Unit Cost</th>
                            <th className="td-right" style={{ width: 120 }}>Unit Price</th>
                            <th className="td-right" style={{ width: 80 }}>Margin</th>
                            <th className="td-right" style={{ width: 130 }}>Line Total</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(s.voucher_lines as any[]).map((l, li) => {
                            const linePct = l.unit_price > 0 ? Math.round(((l.unit_price - l.unit_cost) / l.unit_price) * 100) : 0
                            return (
                              <tr key={li}>
                                <td className="td-mono td-amber" style={{ fontSize: 11 }}>{l.products?.sku || '—'}</td>
                                <td className="td-bold" style={{ fontSize: 12 }}>{l.products?.name || '—'}</td>
                                <td style={{ fontSize: 11, color: 'var(--text3)' }}>{l.products?.category || '—'}</td>
                                <td className="td-right td-mono" style={{ fontSize: 12 }}>{l.qty}</td>
                                <td className="td-right td-mono" style={{ fontSize: 12, color: 'var(--text3)' }}>{(l.unit_cost || 0).toLocaleString()}</td>
                                <td className="td-right td-mono" style={{ fontSize: 12 }}>{(l.unit_price || 0).toLocaleString()}</td>
                                <td className="td-right" style={{ fontSize: 11, color: 'var(--green)', fontFamily: 'var(--mono)' }}>{linePct}%</td>
                                <td className="td-right td-mono td-green" style={{ fontWeight: 600 }}>{(l.total || 0).toLocaleString()}</td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )
            })
          )}

          {/* DETAIL TOTALS FOOTER */}
          {filtered.length > 0 && !loading && (
            <div style={{ background: 'var(--surface)', border: '2px solid var(--accent)', borderRadius: 'var(--r)', padding: 20 }}>
              <div style={{ fontFamily: 'var(--display)', fontSize: 14, fontWeight: 700, marginBottom: 16, color: 'var(--text)' }}>
                Period Totals — {fromDate} to {toDate} · {filtered.length} transactions
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))', gap: 14 }}>
                {[
                  { label: 'Revenue', value: tzs(totalRevenue), color: 'var(--green)' },
                  { label: 'Retail Sales', value: `${tzs(cashTotal)} (${cashPct}%)`, color: 'var(--green)' },
                  { label: 'Wholesale Sales', value: `${tzs(creditTotal)} (${creditPct}%)`, color: 'var(--blue)' },
                  { label: 'Cost of Goods', value: tzs(totalCost), color: 'var(--red)' },
                  { label: 'Gross Margin', value: `${tzs(totalMargin)} (${marginPct}%)`, color: 'var(--green)' },
                  { label: 'Avg per Sale', value: filtered.length > 0 ? tzs(Math.round(totalRevenue / filtered.length)) : '—', color: 'var(--text)' },
                ].map((item, i) => (
                  <div key={i} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12 }}>
                    <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>{item.label}</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 14, fontWeight: 700, color: item.color }}>{item.value}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
