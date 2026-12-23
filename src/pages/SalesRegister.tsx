import { useIsMobile } from '../lib/useIsMobile'
import { businessTypeLabel } from '../lib/customerClassification'
import { salesOnly } from '../lib/serviceLines'
import { CompactRecordRow, CompactRecordTable } from '../components/CompactRecordTable'
import MobileDisclosure from '../components/MobileDisclosure'
import { useState, useEffect, useMemo, useCallback } from 'react'
import { useAuth } from '../lib/useAuth'
import { useSalespeople } from '../lib/useSalespeople'
import { supabase } from '../lib/supabase'
import { BrandsSalesFilter, useBrandsSalesFilter } from '../components/BrandsSalesFilter'
import { scopeWholesaleSales } from '../lib/brandsSales'
import ProductSearchSelect from '../components/ProductSearchSelect'
import { useCategories } from '../lib/useCategories'
import CategoryFilter, { makeCategoryPredicate } from '../components/CategoryFilter'
import { useBundleSales } from '../lib/useBundles'
import { useSalesTargets, calcTargetProgress } from '../lib/useSalesTargets'
import type { SalesTarget, TargetProgress, TargetAllocation } from '../lib/useSalesTargets'
import Toast from '../components/Toast'
import { tzs, getPostedBy, localIso } from '../lib/utils'
import { fmtDualQty, fmtCartonBreakdown, cartonsToPieces } from '../lib/uom'
import { useCostVisibility, HIDDEN } from '../lib/costVisibility'
import { consumeSalesRegisterTab, rememberSalesRegisterTab, subscribeSalesRegisterTab } from '../lib/salesRegisterTab'
import { printHtmlDocument } from '../lib/printDocument'

// Same PDF chrome as PnL / TrialBalance / BalanceSheet (each page keeps a copy).
const MALKIA_PDF_HEADER = (title: string, subtitle: string, date: string) => `
<div class="header">
  <div class="logo-area">
    <div class="logo-mark"><div class="logo-inner"></div></div>
    <div class="company">
      <div class="company-name">Malkia Wellness Group Ltd</div>
      <div class="company-sub">Dar es Salaam, Tanzania · MalkiaOS Financial Reports</div>
    </div>
  </div>
  <div class="doc-info">
    <div class="doc-title">${title}</div>
    <div class="doc-meta">${subtitle}<br>Generated: ${date}</div>
  </div>
</div>`

const PDF_BASE_STYLES = `
@import url('https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Mono:wght@500&family=Instrument+Sans:wght@500;600&display=swap');
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Instrument Sans', sans-serif; background: #fff; color: #1a1a1a; padding: 40px; font-size: 12px; }
.header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 28px; padding-bottom: 18px; border-bottom: 3px solid #0a0a0a; }
.logo-area { display: flex; align-items: center; gap: 14px; }
.logo-mark { width: 48px; height: 48px; background: #0a0a0a; border-radius: 12px; display: flex; align-items: center; justify-content: center; }
.logo-inner { width: 26px; height: 26px; background: #D48744; border-radius: 6px; }
.company-name { font-family: 'Syne', sans-serif; font-size: 17px; font-weight: 800; letter-spacing: -0.5px; }
.company-sub { font-family: 'DM Mono', monospace; font-size: 10px; color: #666; margin-top: 3px; }
.doc-info { text-align: right; }
.doc-title { font-family: 'Syne', sans-serif; font-size: 20px; font-weight: 800; }
.doc-meta { font-family: 'DM Mono', monospace; font-size: 10px; color: #888; margin-top: 4px; line-height: 1.6; }
table { width: 100%; border-collapse: collapse; margin-top: 16px; }
thead tr { background: #0a0a0a; color: #fff; }
th { font-family: 'DM Mono', monospace; font-size: 9px; text-transform: uppercase; letter-spacing: 1px; padding: 10px; text-align: left; }
th.num { text-align: right; }
td { padding: 8px 10px; border-bottom: 1px solid #f0f0f0; }
.num { text-align: right; font-family: 'DM Mono', monospace; }
.section-row { background: #f8f8f8; font-weight: 600; font-size: 12px; }
.section-row td { border-top: 2px solid #e5e5e5; padding-top: 10px; }
.footer { margin-top: 28px; padding-top: 14px; border-top: 1px solid #eee; display: flex; justify-content: space-between; font-size: 9px; color: #999; font-family: 'DM Mono', monospace; }
`
import type { Page } from '../lib/types'

// ── Types ───────────────────────────────────────────────────
interface VoucherLine {
  product_id: string | null
  id: string; qty: number; unit_price: number; unit_cost: number; total: number
  products: { id: string; name: string; sku: string; category: string; units_per_carton?: number | null } | null
}
interface Sale {
  created_at: string; posted_at: string | null
  id: string; ref: string; description: string; total_amount: number; subtotal: number
  payment_method: string; posting_date: string; status: string; type: string
  customer_id: string | null; posted_by: string | null; salesperson_id: string | null
  customers: { customer_type?: string | null; id: string; name: string; whatsapp: string; segment: string; business_type?: string | null; crown_points: number; code?: string | null } | null
  voucher_lines: VoucherLine[]
}
interface ProductRow {
  productId: string; sku: string; name: string; category: string
  unitsSold: number; revenue: number; cost: number; margin: number; marginPct: number
  avgPrice: number; txCount: number; unitsPerCarton: number | null
}
interface CustomerRow {
  customerId: string; name: string; whatsapp: string; segment: string; isGuest?: boolean
  txCount: number; unitsSold: number; revenue: number
  cashRevenue: number; creditRevenue: number
  margin: number; marginPct: number; lastPurchase: string; crownPoints: number
}
interface SalespersonRow {
  name: string; txCount: number; revenue: number; cashRevenue: number
  creditRevenue: number; avgTicket: number
}
interface LedgerEntry {
  id: string; posting_date: string; document_type: string; document_ref: string
  description: string; amount: number; remaining_amount: number
  is_open: boolean; due_date: string
  // Resolved separately after load by looking up vouchers by ref — not a schema column
  source_voucher_id?: string | null
}

interface Props {
  onEdit?: (p: Page, voucherId: string) => void
}

type Tab = 'transactions' | 'products' | 'customers' | 'salespeople' | 'bundles' | 'monthly' | 'compare' | 'targets'
type TypeFilter = 'all' | 'cash' | 'credit'

const monthStart = () => localIso(new Date(new Date().getFullYear(), new Date().getMonth(), 1))
const todayStr = () => localIso(new Date())
const daysAgo = (n: number) => localIso(new Date(Date.now() - n * 86400000))

// ── To-date period helpers ─────────────────────────────────────────────
// "Quarter" is calendar quarter: Q1 = Jan-Mar, Q2 = Apr-Jun, Q3 = Jul-Sep, Q4 = Oct-Dec
const isoDate = (d: Date) => localIso(d)
const quarterStartMonth = (m: number) => Math.floor(m / 3) * 3  // 0,3,6,9
const yearStart = (y: number) => isoDate(new Date(y, 0, 1))
const quarterStartFor = (y: number, m: number) => isoDate(new Date(y, quarterStartMonth(m), 1))
const monthStartFor = (y: number, m: number) => isoDate(new Date(y, m, 1))

/**
 * For a given anchor date (today, by default), return the "current to-date"
 * range and the "previous period to-date" range for month, quarter, and year.
 * Previous period uses same number of elapsed days within the prior period
 * for an apples-to-apples partial comparison.
 *
 * Example (anchor = 2 May 2026):
 *   month   → cur [1 May 2026, 2 May 2026], prev [1 Apr 2026, 2 Apr 2026]
 *   quarter → cur [1 Apr 2026, 2 May 2026], prev [1 Jan 2026, 2 Feb 2026]
 *   year    → cur [1 Jan 2026, 2 May 2026], prev [1 Jan 2025, 2 May 2025]
 */
function buildToDatePresets(anchor: Date = new Date()) {
  const y = anchor.getFullYear()
  const m = anchor.getMonth()
  const today = isoDate(anchor)

  // Days elapsed since the start of the period — used for prev-period offset.
  const monthElapsed = anchor.getDate() - 1  // 0-indexed days within month
  const qStartDate = new Date(y, quarterStartMonth(m), 1)
  const quarterElapsedDays = Math.floor((anchor.getTime() - qStartDate.getTime()) / 86400000)
  const yearElapsedDays = Math.floor((anchor.getTime() - new Date(y, 0, 1).getTime()) / 86400000)

  // Month-to-date vs last MTD: same day-of-month last month.
  // Use `min(today's day, last month's last day)` so e.g. 31 Mar vs 28 Feb is still safe.
  const prevMonthYear = m === 0 ? y - 1 : y
  const prevMonthMonth = m === 0 ? 11 : m - 1
  const prevMonthLastDay = new Date(prevMonthYear, prevMonthMonth + 1, 0).getDate()
  const prevMonthDay = Math.min(anchor.getDate(), prevMonthLastDay)

  // Quarter-to-date vs last QTD: take same number of elapsed days from prior quarter start.
  const prevQuarterStart = new Date(qStartDate)
  prevQuarterStart.setMonth(prevQuarterStart.getMonth() - 3)
  const prevQuarterAnchor = new Date(prevQuarterStart)
  prevQuarterAnchor.setDate(prevQuarterAnchor.getDate() + quarterElapsedDays)

  // Year-to-date vs last YTD: same date one year back.
  const prevYearAnchor = new Date(anchor)
  prevYearAnchor.setFullYear(y - 1)

  return {
    monthToDate: {
      cur: [monthStartFor(y, m), today],
      prev: [monthStartFor(prevMonthYear, prevMonthMonth), isoDate(new Date(prevMonthYear, prevMonthMonth, prevMonthDay))],
      elapsed: monthElapsed + 1,
    },
    quarterToDate: {
      cur: [quarterStartFor(y, m), today],
      prev: [isoDate(prevQuarterStart), isoDate(prevQuarterAnchor)],
      elapsed: quarterElapsedDays + 1,
    },
    yearToDate: {
      cur: [yearStart(y), today],
      prev: [yearStart(y - 1), isoDate(prevYearAnchor)],
      elapsed: yearElapsedDays + 1,
    },
  }
}

function periodLabel(type: string) {
  return type === 'annual' ? 'Annual' : type === 'quarterly' ? 'Quarterly' : 'Monthly'
}

// ── Main Component ──────────────────────────────────────────
export default function SalesRegister({ onEdit }: Props = {}) {
  const vis = useCostVisibility()
  // Tab survives refresh (localStorage) and can be set by sidebar shortcuts
  // (Reports / Targets) via the salesRegisterTab bus — see that file.
  const isMobile = useIsMobile()
  const [tab, setTab] = useState<Tab>(() => (consumeSalesRegisterTab() as Tab) || 'transactions')
  useEffect(() => { rememberSalesRegisterTab(tab) }, [tab])
  useEffect(() => subscribeSalesRegisterTab(t => setTab(t as Tab)), [])
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null)

  // Retail / Wholesale / All filter (global across tabs).
  // Channel = customers.customer_type ('wholesale' vs everyone else),
  // NOT voucher type. A wholesale account paying cash is wholesale revenue;
  // a mama invoiced on credit is retail. Filter state values keep their
  // legacy 'cash'/'credit' identifiers so persisted UI state and the many
  // call-sites stay untouched — 'cash' now MEANS retail, 'credit' wholesale.
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const brands = useBrandsSalesFilter(typeFilter === 'credit' && tab !== 'targets' && tab !== 'bundles')
  const regIsWholesale = (v: any) => v?.customers?.customer_type === 'wholesale'

  // Entity filters (product / customer / salesperson), applied client-side
  // to the loaded window and flowing into every tab's aggregates.
  // Targets are money-adjacent policy: only super admins or holders of
  // sales_targets.manage may create, edit, pause or delete them (and their
  // allocations). Everyone else sees them read-only.
  const { isSuperAdmin, can } = useAuth()
  const canManageTargets = isSuperAdmin() || can('sales_targets.manage')
  const { salespeople, label: spLabel } = useSalespeople()
  // Salesperson display name: hrm employee when salesperson_id is set (new
  // vouchers), else posted_by (legacy rows predating salesperson_id).
  const spName = useCallback((s: Sale) => {
    if (s.salesperson_id) {
      const e = salespeople.find(x => x.id === s.salesperson_id)
      if (e) return e.full_name
    }
    return s.posted_by || 'Unassigned'
  }, [salespeople])
  const [filterProduct, setFilterProduct] = useState('all')
  // The search filter offers the FULL active catalogue (1 Oct fix): the
  // old list was derived from loaded sales lines, so a one-day window
  // showed only that day's sold products — useless for searching. Picking
  // a product with no sales in the window now honestly shows zeros.
  const [allProducts, setAllProducts] = useState<{ id: string; name: string; sku?: string; category?: string }[]>([])
  useEffect(() => {
    supabase.from('products').select('id, name, sku, category').eq('is_active', true).order('name')
      .then(({ data }) => { if (data) setAllProducts(data as any) })
  }, [])
  const [filterCustomer, setFilterCustomer] = useState('all')
  const [filterSalesperson, setFilterSalesperson] = useState('all')

  // Customer drawer state
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerRow | null>(null)
  const [customerLedger, setCustomerLedger] = useState<LedgerEntry[]>([])
  const [ledgerLoading, setLedgerLoading] = useState(false)

  // Shared date range
  const [fromDate, setFromDate] = useState(monthStart())
  const [toDate, setToDate] = useState(todayStr())
  // Invalid typed dates (31/09) reach us as EMPTY strings from the date
  // input, which used to become an impossible filter and render zeros as
  // if September had no sales. Now: named error, no query. Same honesty
  // for query failures — an error banner, never silent zeros.
  const [dateError, setDateError] = useState('')
  const [loadError, setLoadError] = useState('')
  // ── Monthly view (Joe, 28 Sep) ──
  // Independent of the From/To range: always the last N calendar months,
  // default 3, extendable by 3 up to 24. RESPECTS the product/category
  // filter (line-scoped, like everything since the 22 Sep audit) and the
  // All/Retail/Wholesale toggle, so "Peacetouch Belt, monthly" is exactly
  // what it shows. Fetches its own window; the Load button's range does
  // not constrain it.
  const [monthlyMonths, setMonthlyMonths] = useState(3)
  const [rawMonthlySales, setMonthlySales] = useState<Sale[]>([])
  const monthlySales = useMemo(() => scopeWholesaleSales(rawMonthlySales, brands.scope, brands.receipts), [rawMonthlySales, brands.scope, brands.receipts])
  const [monthlyLoading, setMonthlyLoading] = useState(false)
  const [monthlyError, setMonthlyError] = useState('')
  const [monthlyLoadedMonths, setMonthlyLoadedMonths] = useState(0)

  // Core sales data
  const [rawSales, setSales] = useState<Sale[]>([])
  const sales = useMemo(() => scopeWholesaleSales(rawSales, brands.scope, brands.receipts), [rawSales, brands.scope, brands.receipts])
  const [loading, setLoading] = useState(true)
  const [filterCat, setFilterCat] = useState('all')
  const { categories } = useCategories()

  // Outstanding receivables
  const [outstanding, setOutstanding] = useState<{ customer_id: string; customer_name: string; remaining: number; days_overdue: number }[]>([])

  // Customers tab sort
  const [custSortCol, setCustSortCol] = useState<keyof CustomerRow>('revenue')
  const [custSortDir, setCustSortDir] = useState<'asc' | 'desc'>('desc')
  const [custSearch, setCustSearch] = useState('')

  // Salespeople tab sort
  const [spSortCol, setSpSortCol] = useState<keyof SalespersonRow>('revenue')
  const [spSortDir, setSpSortDir] = useState<'asc' | 'desc'>('desc')

  // Compare state
  const [compareFrom, setCompareFrom] = useState(daysAgo(60))
  const [compareTo, setCompareTo] = useState(daysAgo(31))
  const [rawCompareSales, setCompareSales] = useState<Sale[]>([])
  const compareSales = useMemo(() => scopeWholesaleSales(rawCompareSales, brands.scope, brands.receipts), [rawCompareSales, brands.scope, brands.receipts])
  const [compareLoading, setCompareLoading] = useState(false)

  // Targets
  const { targets, loading: targetsLoading, create: createTarget, update: updateTarget, remove: removeTarget, toggle: toggleTarget, saveAllocations } = useSalesTargets()
  const [showTargetForm, setShowTargetForm] = useState(false)
  const [editingTarget, setEditingTarget] = useState<SalesTarget | null>(null)
  const [targetForm, setTargetForm] = useState({
    name: '', period_type: 'monthly' as SalesTarget['period_type'],
    metric: 'revenue' as SalesTarget['metric'], channel: 'all' as SalesTarget['channel'], target_value: '',
    product_id: '', category: '', salesperson_id: '', start_date: monthStart(), end_date: '',
    notes: ''
  })
  // Carton entry for unit targets on carton-packed products. Values are
  // CONVERTED TO PIECES on save; the DB only ever stores pieces.
  const [targetUnit, setTargetUnit] = useState<'pcs' | 'ctn'>('pcs')
  // Allocation rows being edited. value is a string in the CURRENT entry unit.
  type AllocDraft = { name: string; employee_ids: string[]; value: string }
  const [allocDrafts, setAllocDrafts] = useState<AllocDraft[]>([])
  const [products, setProducts] = useState<{ id: string; name: string; sku: string; category: string; units_per_carton?: number | null }[]>([])
  // Derived AFTER products is declared (used by the target form below).
  const targetProdUpc = products.find(p => p.id === targetForm.product_id)?.units_per_carton || 0
  const cartonEntry = targetForm.metric === 'units' && targetUnit === 'ctn' && targetProdUpc >= 2
  const toPieces = (v: string) => {
    const n = parseFloat(v) || 0
    return cartonEntry ? cartonsToPieces(n, targetProdUpc) : n
  }
  type AllocProgress = { name: string; target_value: number; current: number; pct: number; employee_ids: string[] }
  type TargetProgressX = TargetProgress & { allocProgress?: AllocProgress[] }
  const [targetProgress, setTargetProgress] = useState<TargetProgressX[]>([])
  const [showTargetCompare, setShowTargetCompare] = useState(false)
  const [cmpA, setCmpA] = useState('')
  const [cmpB, setCmpB] = useState('')

  // Bundles
  const { sales: bundleSales, totalBundlesSold, totalRevenue: bundleRevenue, totalSavingsGiven, byBundle, loading: bundlesLoading, refresh: refreshBundles } = useBundleSales(fromDate, toDate)

  // Sort state for product tab
  const [sortCol, setSortCol] = useState<keyof ProductRow>('revenue')
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc')

  // ── Data Loading ──────────────────────────────────────────
  const loadSales = useCallback(async (from?: string, to?: string) => {
    const f = from || fromDate, t = to || toDate
    const dErr = (!f || !t)
      ? 'That date does not exist — check the day against the month (e.g. September has 30 days).'
      : (f > t ? 'The From date is after the To date — swap them.' : '')
    setDateError(dErr)
    if (dErr) return
    setLoadError('')
    setLoading(true)
    // Paged fetch: Supabase caps a response at 1000 rows. One query over a
    // wide range silently truncated the register (2k+ vouchers in prod), so
    // totals were wrong with no error. Page until a short page comes back.
    const PAGE = 1000
    const all: Sale[] = []
    for (let pageStart = 0; ; pageStart += PAGE) {
      const { data, error } = await supabase
        .from('vouchers')
        .select(`id, ref, created_at, posted_at, description, total_amount, delivery_fee, subtotal, payment_method, posting_date, status, type, customer_id, posted_by, salesperson_id,
          customers(id, name, whatsapp, segment, business_type, crown_points, customer_type, code),
          voucher_lines(id, product_id, qty, unit_price, unit_cost, total, products(id, name, sku, category, units_per_carton))`)
        .in('type', ['cash_sale', 'sales_invoice'])
        .eq('status', 'posted')
        .gte('posting_date', f).lte('posting_date', t)
        .order('posting_date', { ascending: false })
        .order('id', { ascending: false })
        .range(pageStart, pageStart + PAGE - 1)
      if (error) {
        // Loud failure: zeros must only ever mean zero.
        setLoadError('Could not load sales: ' + error.message)
        setSales([]); setLoading(false)
        return
      }
      all.push(...salesOnly<any>((data as any) || []))
      if (!data || data.length < PAGE) break
    }
    setSales(all)
    setLoading(false)
    loadOutstanding()
  }, [fromDate, toDate])

  const loadOutstanding = useCallback(async () => {
    const { data } = await supabase.from('customer_ledger_entries')
      .select('customer_id, remaining_amount, due_date, posting_date, customers(name)')
      .eq('is_open', true).gt('remaining_amount', 0)
    if (!data) return
    const today = new Date()
    const byCustomer: Record<string, { customer_id: string; customer_name: string; remaining: number; days_overdue: number }> = {}
    data.forEach((e: any) => {
      const due = e.due_date ? new Date(e.due_date) : new Date(e.posting_date)
      const days = Math.floor((today.getTime() - due.getTime()) / 86400000)
      const key = e.customer_id
      if (!byCustomer[key]) byCustomer[key] = { customer_id: key, customer_name: e.customers?.name || 'Unknown', remaining: 0, days_overdue: 0 }
      byCustomer[key].remaining += (e.remaining_amount || 0)
      if (days > byCustomer[key].days_overdue) byCustomer[key].days_overdue = days
    })
    setOutstanding(Object.values(byCustomer).sort((a, b) => b.remaining - a.remaining))
  }, [])

  // Open customer ledger drawer — walk-in customers (synthetic IDs starting with __walkin_) have no ledger
  const openCustomerLedger = async (c: CustomerRow) => {
    setSelectedCustomer(c)
    if (c.customerId.startsWith('__walkin_')) {
      setCustomerLedger([])
      return
    }
    setLedgerLoading(true)

    // 1. Pull ledger entries (credit sales, POD, payments, credit/debit notes)
    const { data: ledgerData, error: ledgerErr } = await supabase
      .from('customer_ledger_entries')
      .select('id, posting_date, document_type, document_ref, description, amount, remaining_amount, is_open, due_date')
      .eq('customer_id', c.customerId)
      .order('posting_date', { ascending: false })
      .order('id', { ascending: false })
    if (ledgerErr) console.warn('[ledger] load failed:', ledgerErr.message)

    // 2. Pull cash sales for this customer (these don't create ledger entries automatically)
    // so we synthesize them as settled ledger entries to complete the picture
    const { data: cashData, error: cashErr } = await supabase
      .from('vouchers')
      .select('id, ref, posting_date, total_amount, description, status')
      .eq('customer_id', c.customerId)
      .eq('type', 'cash_sale')
      .order('posting_date', { ascending: false })
    if (cashErr) console.warn('[ledger] cash sales load failed:', cashErr.message)

    // 3. Build ref → voucher_id map for all entries (so refs are clickable)
    const refs = [...(ledgerData || []).map((e: any) => e.document_ref), ...(cashData || []).map((v: any) => v.ref)].filter(Boolean)
    const refToId: Record<string, string> = {}
    if (refs.length > 0) {
      const { data: voucherLookups } = await supabase
        .from('vouchers')
        .select('id, ref')
        .in('ref', refs)
      ;(voucherLookups || []).forEach((v: any) => { refToId[v.ref] = v.id })
    }

    // 4. Merge
    const fromLedger: LedgerEntry[] = (ledgerData || []).map((e: any) => ({
      ...e,
      source_voucher_id: refToId[e.document_ref] || null,
    }))
    const fromCashSales: LedgerEntry[] = (cashData || []).map((v: any) => ({
      id: `cash_${v.id}`,
      posting_date: v.posting_date,
      document_type: 'cash_sale',
      document_ref: v.ref,
      description: v.description || 'Cash Sale',
      amount: v.total_amount || 0,
      remaining_amount: 0,
      is_open: false,
      due_date: v.posting_date,
      source_voucher_id: v.id,
    }))
    const merged = [...fromLedger, ...fromCashSales].sort((a, b) => {
      if (a.posting_date !== b.posting_date) return a.posting_date < b.posting_date ? 1 : -1
      return a.id < b.id ? 1 : -1
    })

    setCustomerLedger(merged)
    setLedgerLoading(false)
  }

  // Open ledger for a customer referenced only by id (e.g. from the Outstanding panel).
  // Builds a synthetic CustomerRow using whatever is available from current sales data.
  const openCustomerLedgerById = (customerId: string, fallbackName: string) => {
    const existing = customerRows.find(r => r.customerId === customerId)
    if (existing) return openCustomerLedger(existing)
    const synthetic: CustomerRow = {
      customerId, name: fallbackName, whatsapp: '', segment: '',
      txCount: 0, unitsSold: 0, revenue: 0, cashRevenue: 0, creditRevenue: 0,
      margin: 0, marginPct: 0, lastPurchase: '', crownPoints: 0,
    }
    return openCustomerLedger(synthetic)
  }
  const closeCustomerLedger = () => { setSelectedCustomer(null); setCustomerLedger([]) }

  const loadCompareSales = useCallback(async () => {
    setCompareLoading(true)
    // Two defects fixed here (22 Sep audit): this loader had NO status
    // filter, so drafts and cancelled vouchers inflated the comparison
    // period while the current period (loadSales) counted posted only;
    // and it had no pagination, so a comparison window with more than
    // 1,000 vouchers silently truncated. Both now match loadSales.
    const PAGE = 1000
    const all: Sale[] = []
    for (let pageStart = 0; ; pageStart += PAGE) {
      const { data, error } = await supabase
      .from('vouchers')
      .select(`id, ref, created_at, posted_at, total_amount, delivery_fee, posting_date, status, type, customer_id, posted_by, salesperson_id, customers(id, name, customer_type),
        voucher_lines(id, product_id, qty, unit_price, unit_cost, total, products(id, name, sku, category))`)
      .in('type', ['cash_sale', 'sales_invoice'])
      .eq('status', 'posted')
      .gte('posting_date', compareFrom).lte('posting_date', compareTo)
      .order('posting_date', { ascending: false })
      .order('id', { ascending: false })
      .range(pageStart, pageStart + PAGE - 1)
      if (error) { console.warn('[register] compare load failed:', error.message); break }
      all.push(...salesOnly<any>((data as any) || []))
      if (!data || data.length < PAGE) break
    }
    setCompareSales(all)
    setCompareLoading(false)
  }, [compareFrom, compareTo])

  const loadProducts = useCallback(async () => {
    const { data } = await supabase.from('products').select('id, name, sku, category, units_per_carton').eq('is_active', true).order('name')
    if (data) setProducts(data)
  }, [])

  // Per-allocation attainment from the same lines used for the parent.
  // Each line carries vouchers.salesperson_id; an allocation counts lines
  // whose salesperson is one of its employee_ids. Legacy vouchers with no
  // salesperson count toward the parent but toward no allocation — shown as
  // the gap between the parent bar and the sum of allocation bars.
  const allocProgressFromLines = (t: SalesTarget, lines: any[]) => {
    const allocs = t.allocations || []
    if (allocs.length === 0) return undefined
    return allocs.map(a => {
      const mine = lines.filter((l: any) => l.vouchers?.salesperson_id && a.employee_ids.includes(l.vouchers.salesperson_id))
      const current = t.metric === 'revenue'
        ? mine.reduce((s: number, l: any) => s + (l.total || 0), 0)
        : mine.reduce((s: number, l: any) => s + (l.qty || 0), 0)
      return { name: a.name, target_value: a.target_value, current, pct: a.target_value > 0 ? (current / a.target_value) * 100 : 0, employee_ids: a.employee_ids || [] }
    })
  }

  // ── Allocation drill-down ────────────────────────────────
  // Click an allocation row → per-person/group detail: customers, amount
  // invoiced, units, margin, per-member split. Fetched on open, scoped to the
  // target's window + product/category and the allocation's people.
  type DrillCustomer = { name: string; whatsapp: string; tx: number; units: number; revenue: number; margin: number; last: string }
  type DrillMember = { name: string; tx: number; units: number; revenue: number; margin: number }
  type DrillData = {
    target: SalesTarget; alloc: AllocProgress
    tx: number; units: number; revenue: number; invoiced: number; retail: number
    margin: number; customers: DrillCustomer[]; members: DrillMember[]
  }
  const [drill, setDrill] = useState<DrillData | null>(null)
  const [drillLoading, setDrillLoading] = useState(false)

  const openAllocDrill = async (t: SalesTarget, ap: AllocProgress) => {
    if (ap.employee_ids.length === 0) return
    setDrillLoading(true)
    setDrill({ target: t, alloc: ap, tx: 0, units: 0, revenue: 0, invoiced: 0, retail: 0, margin: 0, customers: [], members: [] })
    const { data } = await supabase
      .from('vouchers')
      .select(`id, ref, type, posting_date, total_amount, salesperson_id, customer_id, description,
        customers(id, name, whatsapp, customer_type, code),
        voucher_lines(qty, total, unit_cost, product_id, products(id, category))`)
      .in('type', ['cash_sale', 'sales_invoice'])
      .eq('status', 'posted')
      .gte('posting_date', t.start_date).lte('posting_date', t.end_date)
      .in('salesperson_id', ap.employee_ids)
      .order('posting_date', { ascending: false })
    const cat = t.category ? makeCategoryPredicate(t.category, categories) : null
    const inScope = (l: any) =>
      (!t.product_id || l.product_id === t.product_id) &&
      (!cat || (l.products && cat(l.products.category)))
    const custMap: Record<string, DrillCustomer> = {}
    const memMap: Record<string, DrillMember> = {}
    let tx = 0, units = 0, revenue = 0, invoiced = 0, retail = 0, margin = 0
    for (const v of (data as any[]) || []) {
      const scoped = (v.voucher_lines || []).filter(inScope)
      if (scoped.length === 0) continue
      const vUnits = scoped.reduce((s: number, l: any) => s + (l.qty || 0), 0)
      const vRev = scoped.reduce((s: number, l: any) => s + (l.total || 0), 0)
      const vMargin = scoped.reduce((s: number, l: any) => s + (l.total || 0) - (l.qty || 0) * (l.unit_cost || 0), 0)
      tx++; units += vUnits; revenue += vRev; margin += vMargin
      if ((v as any).customers?.customer_type === 'wholesale') invoiced += vRev; else retail += vRev
      const ck = v.customer_id || `__walkin_${v.customers?.name || v.description || 'Walk-in'}`
      if (!custMap[ck]) custMap[ck] = { name: (v.customers?.code === 'WALKIN' ? 'Guest (anonymous)' : (v.customers?.name || v.description || 'Walk-in')), whatsapp: v.customers?.whatsapp || '', tx: 0, units: 0, revenue: 0, margin: 0, last: '' }
      const c = custMap[ck]; c.tx++; c.units += vUnits; c.revenue += vRev; c.margin += vMargin
      if (!c.last || v.posting_date > c.last) c.last = v.posting_date
      const emp = salespeople.find(s => s.id === v.salesperson_id)
      const mk = emp?.full_name || 'Unknown'
      if (!memMap[mk]) memMap[mk] = { name: mk, tx: 0, units: 0, revenue: 0, margin: 0 }
      const m = memMap[mk]; m.tx++; m.units += vUnits; m.revenue += vRev; m.margin += vMargin
    }
    setDrill({
      target: t, alloc: ap, tx, units, revenue, invoiced, retail, margin,
      customers: Object.values(custMap).sort((a, b) => b.revenue - a.revenue),
      members: Object.values(memMap).sort((a, b) => b.revenue - a.revenue),
    })
    setDrillLoading(false)
  }

  // Load target progress
  // Progress for ONE target (any status). Extracted so the PDF report and
  // target comparison can use ended targets, not just the active grid.
  const progressForTarget = useCallback(async (t: SalesTarget): Promise<TargetProgressX> => {
      // Channel scope: retail targets count cash sales only, wholesale
      // targets count sales invoices only, 'all' (and legacy rows) both.
      const chTypes = t.channel === 'retail' ? ['cash_sale']
        : t.channel === 'wholesale' ? ['sales_invoice']
        : ['cash_sale', 'sales_invoice']
      if (t.product_id) {
        const { data: lines } = await supabase
          .from('voucher_lines')
          .select('qty, total, vouchers!inner(posting_date, type, status, salesperson_id)')
          .eq('product_id', t.product_id)
          .gte('vouchers.posting_date', t.start_date)
          .lte('vouchers.posting_date', t.end_date)
          .in('vouchers.type', chTypes)
          .eq('vouchers.status', 'posted')
        const spLines = t.salesperson_id ? (lines || []).filter((l: any) => l.vouchers?.salesperson_id === t.salesperson_id) : (lines || [])
        const current = t.metric === 'revenue'
          ? spLines.reduce((s: number, l: any) => s + (l.total || 0), 0)
          : spLines.reduce((s: number, l: any) => s + (l.qty || 0), 0)
        return { ...calcTargetProgress(t, current), allocProgress: allocProgressFromLines(t, lines || []) }
      } else if (t.category) {
        const { data: lines } = await supabase
          .from('voucher_lines')
          .select('qty, total, products!inner(category), vouchers!inner(posting_date, type, status, salesperson_id)')
          .eq('products.category', t.category)
          .gte('vouchers.posting_date', t.start_date)
          .lte('vouchers.posting_date', t.end_date)
          .in('vouchers.type', chTypes)
          .eq('vouchers.status', 'posted')
        const spLines2 = t.salesperson_id ? (lines || []).filter((l: any) => l.vouchers?.salesperson_id === t.salesperson_id) : (lines || [])
        const current = t.metric === 'revenue'
          ? spLines2.reduce((s: number, l: any) => s + (l.total || 0), 0)
          : spLines2.reduce((s: number, l: any) => s + (l.qty || 0), 0)
        return { ...calcTargetProgress(t, current), allocProgress: allocProgressFromLines(t, lines || []) }
      } else {
        let q = supabase
          .from('vouchers')
          .select('type, delivery_fee, total_amount, salesperson_id, voucher_lines(qty)')
          .in('type', chTypes)
          .eq('status', 'posted')
          .gte('posting_date', t.start_date)
          .lte('posting_date', t.end_date)
        if (t.salesperson_id) q = q.eq('salesperson_id', t.salesperson_id)
        const { data: rawData } = await q
        const data = salesOnly(rawData as any[])
        const current = t.metric === 'revenue'
          ? (data || []).reduce((s: number, v: any) => s + (v.total_amount || 0), 0)
          : (data || []).reduce((s: number, v: any) => s + (v.voucher_lines || []).reduce((a: number, l: any) => a + (l.qty || 0), 0), 0)
        const vLines = (data || []).map((v: any) => ({
          total: v.total_amount || 0,
          qty: (v.voucher_lines || []).reduce((a: number, l: any) => a + (l.qty || 0), 0),
          vouchers: { salesperson_id: v.salesperson_id },
        }))
        return { ...calcTargetProgress(t, current), allocProgress: allocProgressFromLines(t, vLines) }
      }
  }, [salespeople])

  // Progress for ALL targets, active first (targets already arrive sorted
  // is_active desc, start_date desc). The card grid filters to active; the
  // PDF report and comparison consume the full list including ended ones.
  const loadTargetProgress = useCallback(async () => {
    if (targets.length === 0) { setTargetProgress([]); return }
    const results: TargetProgressX[] = []
    for (const t of targets) results.push(await progressForTarget(t))
    setTargetProgress(results)
  }, [targets, progressForTarget])

  useEffect(() => { loadSales() }, [])
  useEffect(() => { if (tab === 'compare') loadCompareSales() }, [tab, compareFrom, compareTo])
  useEffect(() => { if (tab === 'targets') { loadProducts(); loadTargetProgress() } }, [tab, targets])

  // ── Derived Data ──────────────────────────────────────────
  const catPredicate = makeCategoryPredicate(filterCat, categories)
  // ── Line scoping ──────────────────────────────────────────
  // A product or category filter keeps every voucher CONTAINING a match
  // (correct for the transactions list), but the money on those vouchers
  // must then be counted from the MATCHING LINES ONLY. Before this, the
  // cards summed full voucher totals, so filtering to one product answered
  // "value of baskets containing X" while the Product Sales tab answered
  // "sales of X", and the two tabs disagreed on the same filter (found
  // 22 Sep: Disposable Breast Pad showed 8.4M of baskets as if it were
  // the product's own revenue). Counts stay voucher counts — 58
  // transactions DID include the product — but every shilling figure is
  // now the filtered lines' own value.
  const lineScoped = filterProduct !== 'all' || filterCat !== 'all'
  const scopedLines = (v: Sale): VoucherLine[] => {
    if (!lineScoped) return v.voucher_lines || []
    return (v.voucher_lines || []).filter(l => {
      if (!l.products) return false
      if (filterCat !== 'all' && !catPredicate(l.products.category)) return false
      if (filterProduct !== 'all' && l.products.id !== filterProduct) return false
      return true
    })
  }
  const scopedAmount = (v: Sale): number => {
    if (!lineScoped) return v.total_amount || 0
    return scopedLines(v).reduce((s, l) => s + (l.total ?? (l.qty * l.unit_price)), 0)
  }

  const matchesRegister = (s: Sale) =>
    (typeFilter === 'all' || (typeFilter === 'credit') === regIsWholesale(s)) &&
    (!lineScoped || scopedLines(s).length > 0) &&
    (filterCustomer === 'all' || (s.customer_id || `__walkin_${s.customers?.name || 'Unknown'}`) === filterCustomer) &&
    (filterSalesperson === 'all' || spName(s) === filterSalesperson)
  const filtered = sales.filter(matchesRegister)
  const filteredCompare = tab === 'compare' ? compareSales.filter(matchesRegister) : []

  // Options for the entity filters, derived from the loaded window
  const productOptions = useMemo(() => {
    const m = new Map<string, string>()
    sales.forEach(s => (s.voucher_lines || []).forEach(l => { if (l.products) m.set(l.products.id, l.products.name) }))
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [sales])
  const customerOptions = useMemo(() => {
    const m = new Map<string, string>()
    sales.forEach(s => m.set(s.customer_id || `__walkin_${s.customers?.name || 'Unknown'}`, s.customers?.name || s.description || 'Walk-in'))
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [sales])
  const salespersonOptions = useMemo(() => {
    const set = new Set<string>()
    sales.forEach(s => set.add(spName(s)))
    return [...set].sort()
  }, [sales, spName])
  const totalRevenue = filtered.reduce((s, v) => s + scopedAmount(v), 0)

  // Cash / Credit totals (always computed off full typeFiltered-agnostic set, so UI can always show split)
  const cashSales = filtered.filter(s => !regIsWholesale(s))   // retail
  const creditSales = filtered.filter(s => regIsWholesale(s))  // wholesale
  const cashTotal = cashSales.reduce((s, v) => s + scopedAmount(v), 0)
  const creditTotal = creditSales.reduce((s, v) => s + scopedAmount(v), 0)
  const cashPct = totalRevenue > 0 ? Math.round((cashTotal / totalRevenue) * 100) : 0
  const creditPct = totalRevenue > 0 ? Math.round((creditTotal / totalRevenue) * 100) : 0

  // Total outstanding from credit sales (from ledger, not sales window)
  const totalOutstanding = outstanding.reduce((s, o) => s + o.remaining, 0)
  const overdueCount = outstanding.filter(o => o.days_overdue > 0).length

  // Product aggregation
  const productRows = useMemo(() => {
    const map: Record<string, ProductRow> = {}
    // BUGFIX: this previously read from raw `sales` when no category was set,
    // so the type (Retail/Wholesale) and other filters visibly did nothing on
    // this tab. All aggregates now read from the fully filtered set.
    filtered.forEach(s => {
      (s.voucher_lines || []).forEach(l => {
        if (!l.products) return
        if (filterCat !== 'all' && !catPredicate(l.products.category)) return
        // When a specific product is filtered, aggregate ONLY that product's
        // lines — not every line on the vouchers that contain it.
        if (filterProduct !== 'all' && l.products.id !== filterProduct) return
        const key = l.products.id
        if (!map[key]) {
          map[key] = {
            productId: l.products.id, sku: l.products.sku, name: l.products.name,
            category: l.products.category, unitsSold: 0, revenue: 0, cost: 0,
            margin: 0, marginPct: 0, avgPrice: 0, txCount: 0,
            unitsPerCarton: l.products.units_per_carton ?? null
          }
        }
        map[key].unitsSold += l.qty
        map[key].revenue += l.total ?? (l.qty * l.unit_price)
        map[key].cost += l.qty * (l.unit_cost || 0)
        map[key].txCount++
      })
    })
    return Object.values(map).map(r => {
      r.margin = r.revenue - r.cost
      r.marginPct = r.revenue > 0 ? Math.round((r.margin / r.revenue) * 100) : 0
      r.avgPrice = r.unitsSold > 0 ? Math.round(r.revenue / r.unitsSold) : 0
      return r
    }).sort((a, b) => sortDir === 'desc' ? (b[sortCol] as number) - (a[sortCol] as number) : (a[sortCol] as number) - (b[sortCol] as number))
  }, [filtered, filterCat, catPredicate, filterProduct, sortCol, sortDir])

  const totalProductUnits = productRows.reduce((s, r) => s + r.unitsSold, 0)
  const totalProductRevenue = productRows.reduce((s, r) => s + r.revenue, 0)
  const totalProductMargin = productRows.reduce((s, r) => s + r.margin, 0)

  // ── Carton figure for the Total Units card ──────────────
  // A carton total only reconciles when every SKU in the total shares one pack
  // size. Adding 24-packs to 12-packs, or to products sold loose, produces a
  // "carton" count that matches nothing you could count in the store, so this
  // returns 0 and the card stays in pieces. Today only Malkia Maternity Pants
  // (PAD-005) carries units_per_carton at 24, so the carton line appears when
  // the view is filtered to it and is correctly silent across mixed products.
  const productCartonUpc = useMemo(() => {
    const packs = new Set(productRows.filter(r => r.unitsSold > 0).map(r => r.unitsPerCarton || 0))
    return packs.size === 1 ? (Array.from(packs)[0] || 0) : 0
  }, [productRows])

  // ── Customer aggregation ────────────────────────────────
  const customerRows = useMemo<CustomerRow[]>(() => {
    const map: Record<string, CustomerRow> = {}
    filtered.forEach(s => {
      const key = s.customer_id || `__walkin_${s.customers?.name || 'Unknown'}`
      // Line-scoped: with a product/category filter, a customer's units,
      // cost and revenue count only the matching lines, so the tab agrees
      // with the scoped Revenue card instead of showing full baskets whose
      // shares divide to more than 100%.
      const sl = scopedLines(s)
      const amt = scopedAmount(s)
      const units = sl.reduce((a, l) => a + (l.qty || 0), 0)
      const cost = sl.reduce((a, l) => a + (l.qty || 0) * (l.unit_cost || 0), 0)
      if (!map[key]) {
        map[key] = {
          customerId: key,
          name: s.customers?.name || s.description || 'Walk-in',
          whatsapp: s.customers?.whatsapp || '',
          // Wholesale customers are grouped by business type (baby shop,
          // pharmacy...) once classified; until then they show as "Wholesale,
          // type not set" so the gap is visible. Retail keeps its segment.
          segment: regIsWholesale(s)
            ? (businessTypeLabel(s.customers?.business_type) || 'Wholesale, type not set')
            : (s.customers?.segment || 'Retail'),
          txCount: 0, unitsSold: 0, revenue: 0, cashRevenue: 0, creditRevenue: 0,
          margin: 0, marginPct: 0, lastPurchase: '', crownPoints: s.customers?.crown_points || 0,
          isGuest: s.customers?.code === 'WALKIN',
        }
      }
      const c = map[key]
      c.txCount++
      c.unitsSold += units
      c.revenue += amt
      if (!regIsWholesale(s)) c.cashRevenue += amt // retail
      else c.creditRevenue += amt
      c.margin += amt - cost
      if (!c.lastPurchase || s.posting_date > c.lastPurchase) c.lastPurchase = s.posting_date
    })
    return Object.values(map).map(c => {
      c.marginPct = c.revenue > 0 ? Math.round((c.margin / c.revenue) * 100) : 0
      return c
    }).sort((a, b) => custSortDir === 'desc'
      ? ((b[custSortCol] as any) > (a[custSortCol] as any) ? 1 : -1)
      : ((a[custSortCol] as any) > (b[custSortCol] as any) ? 1 : -1))
  }, [filtered, custSortCol, custSortDir, filterProduct, filterCat])

  const filteredCustomerRows = custSearch
    ? customerRows.filter(c => c.name.toLowerCase().includes(custSearch.toLowerCase()) || c.whatsapp.includes(custSearch))
    : customerRows

  // Repeat vs new split (within selected window)
  const repeatStats = useMemo(() => {
    let repeatRev = 0, newRev = 0, repeatCount = 0, newCount = 0
    customerRows.forEach(c => {
      if (c.txCount > 1) { repeatRev += c.revenue; repeatCount++ }
      else { newRev += c.revenue; newCount++ }
    })
    return { repeatRev, newRev, repeatCount, newCount }
  }, [customerRows])

  // Segment roll-up
  const segmentRows = useMemo(() => {
    const map: Record<string, { segment: string; txCount: number; revenue: number; customers: Set<string> }> = {}
    customerRows.forEach(c => {
      const seg = c.segment || 'Unknown'
      if (!map[seg]) map[seg] = { segment: seg, txCount: 0, revenue: 0, customers: new Set() }
      map[seg].txCount += c.txCount
      map[seg].revenue += c.revenue
      map[seg].customers.add(c.customerId)
    })
    return Object.values(map).map(s => ({ segment: s.segment, txCount: s.txCount, revenue: s.revenue, customerCount: s.customers.size }))
      .sort((a, b) => b.revenue - a.revenue)
  }, [customerRows])

  // ── Salesperson aggregation ─────────────────────────────
  const salespersonRows = useMemo<SalespersonRow[]>(() => {
    const map: Record<string, SalespersonRow> = {}
    filtered.forEach(s => {
      const key = spName(s)
      if (!map[key]) map[key] = { name: key, txCount: 0, revenue: 0, cashRevenue: 0, creditRevenue: 0, avgTicket: 0 }
      const p = map[key]
      p.txCount++
      const amt = scopedAmount(s)  // line-scoped under product/category filter
      p.revenue += amt
      if (!regIsWholesale(s)) p.cashRevenue += amt // retail
      else p.creditRevenue += amt
    })
    return Object.values(map).map(p => {
      p.avgTicket = p.txCount > 0 ? Math.round(p.revenue / p.txCount) : 0
      return p
    }).sort((a, b) => spSortDir === 'desc'
      ? ((b[spSortCol] as any) > (a[spSortCol] as any) ? 1 : -1)
      : ((a[spSortCol] as any) > (b[spSortCol] as any) ? 1 : -1))
  }, [filtered, spSortCol, spSortDir, spName, filterProduct, filterCat])

  // Compare product rows
  const compareProductRows = useMemo(() => {
    const buildMap = (data: Sale[]) => {
      const map: Record<string, { name: string; sku: string; category: string; units: number; revenue: number }> = {}
      data.forEach(s => {
        scopedLines(s).forEach(l => {
          if (!l.products) return
          const key = l.products.id
          if (!map[key]) map[key] = { name: l.products.name, sku: l.products.sku, category: l.products.category, units: 0, revenue: 0 }
          map[key].units += l.qty
          map[key].revenue += l.total ?? (l.qty * l.unit_price)
        })
      })
      return map
    }
    const current = buildMap(filtered)
    const previous = buildMap(filteredCompare)
    const allKeys = new Set([...Object.keys(current), ...Object.keys(previous)])
    return Array.from(allKeys).map(k => {
      const c = current[k] || { name: previous[k]?.name || '?', sku: previous[k]?.sku || '', category: previous[k]?.category || '', units: 0, revenue: 0 }
      const p = previous[k] || { units: 0, revenue: 0 }
      const revDelta = c.revenue - p.revenue
      const unitDelta = c.units - p.units
      const revPct = p.revenue > 0 ? Math.round((revDelta / p.revenue) * 100) : c.revenue > 0 ? 100 : 0
      const unitPct = p.units > 0 ? Math.round((unitDelta / p.units) * 100) : c.units > 0 ? 100 : 0
      return { name: c.name, sku: c.sku, category: c.category, curUnits: c.units, curRevenue: c.revenue, prevUnits: p.units, prevRevenue: p.revenue, unitDelta, revDelta, revPct, unitPct }
    }).sort((a, b) => Math.abs(b.revDelta) - Math.abs(a.revDelta))
  }, [filtered, filteredCompare])

  // ── Target Form Helpers ───────────────────────────────────
  const resetTargetForm = () => {
    setTargetForm({ name: '', period_type: 'monthly', metric: 'revenue', channel: 'all', target_value: '', product_id: '', category: '', salesperson_id: '', start_date: monthStart(), end_date: '', notes: '' })
    setAllocDrafts([]); setTargetUnit('pcs')
    setEditingTarget(null)
  }
  const openNewTarget = () => { resetTargetForm(); setShowTargetForm(true) }
  const openEditTarget = (t: SalesTarget) => {
    setEditingTarget(t)
    setTargetForm({ name: t.name, period_type: t.period_type, metric: t.metric, channel: t.channel || 'all', target_value: String(t.target_value), product_id: t.product_id || '', category: t.category || '', salesperson_id: t.salesperson_id || '', start_date: t.start_date, end_date: t.end_date, notes: t.notes || '' })
    setTargetUnit('pcs')
    setAllocDrafts((t.allocations || []).map(a => ({ name: a.name, employee_ids: a.employee_ids || [], value: String(a.target_value) })))
    setShowTargetForm(true)
  }
  // Duplicate: prefill the create form from an existing target, dates rolled
  // to the next period (start = day after the old end, end left blank so
  // saveTarget's autoEndDate computes it from the period type). Allocations
  // are copied; progress obviously starts at zero.
  const openDuplicateTarget = (t: SalesTarget) => {
    setEditingTarget(null)
    const nextStart = new Date(t.end_date); nextStart.setDate(nextStart.getDate() + 1)
    setTargetForm({ name: t.name + ' (copy)', period_type: t.period_type, metric: t.metric, channel: t.channel || 'all', target_value: String(t.target_value), product_id: t.product_id || '', category: t.category || '', salesperson_id: t.salesperson_id || '', start_date: localIso(nextStart), end_date: '', notes: t.notes || '' })
    setTargetUnit('pcs')
    setAllocDrafts((t.allocations || []).map(a => ({ name: a.name, employee_ids: a.employee_ids || [], value: String(a.target_value) })))
    setShowTargetForm(true)
  }
  // ── Targets report + comparison helpers ───────────────────
  const esc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const tpScope = (t: SalesTarget) => (t.product_id ? (products.find(p => p.id === t.product_id)?.name || 'Product') : t.category ? `Category: ${t.category}` : 'All sales') + (t.channel === 'retail' ? ' \u00b7 Retail only' : t.channel === 'wholesale' ? ' \u00b7 Wholesale only' : '')
  const tpUpc = (t: SalesTarget) => t.product_id ? (products.find(p => p.id === t.product_id)?.units_per_carton || 0) : 0
  const tpVal = (t: SalesTarget, v: number) => t.metric === 'revenue' ? tzs(v) : (tpUpc(t) >= 2 ? fmtDualQty(Math.round(v), tpUpc(t)) : Math.round(v).toLocaleString() + ' pcs')
  const tpStatus = (tp: TargetProgressX) => tp.percentage >= 100 ? 'Achieved' : tp.daysLeft === 0 ? 'Ended · missed' : tp.onTrack ? 'On track' : 'Behind pace'

  const exportTargetsPDF = () => {
    if (targetProgress.length === 0) return
    const now = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    const activeCount = targetProgress.filter(x => x.target.is_active).length
    const sections = targetProgress.map(tp => {
      const t = tp.target
      const color = tp.percentage >= 100 ? '#1a7a4a' : tp.daysLeft === 0 ? '#c0392b' : tp.onTrack ? '#1a7a4a' : '#c0392b'
      const allocRows = (tp.allocProgress || []).map(ap => `
        <tr><td style="padding-left:24px;color:#666">${esc(ap.name)}</td>
        <td class="num">${esc(tpVal(t, ap.current))} / ${esc(tpVal(t, ap.target_value))}</td>
        <td class="num" style="color:${ap.pct >= 100 ? '#1a7a4a' : '#666'}">${ap.pct.toFixed(0)}%</td></tr>`).join('')
      return `
        <tr class="section-row"><td>${esc(t.name)}${t.is_active ? '' : ' <span style="color:#999;font-weight:400">(paused)</span>'}</td>
        <td class="num">${esc(t.start_date)} → ${esc(t.end_date)}</td>
        <td class="num" style="color:${color};font-weight:700">${tpStatus(tp)}</td></tr>
        <tr><td style="color:#666">${esc(tpScope(t))} · ${t.period_type} · ${t.metric}</td>
        <td class="num">${esc(tpVal(t, tp.current))} / ${esc(tpVal(t, t.target_value))}</td>
        <td class="num" style="font-weight:700">${tp.percentage.toFixed(1)}%</td></tr>
        <tr><td style="color:#999;font-size:10px">Daily rate ${esc(tpVal(t, tp.dailyRunRate))} · ${tp.daysLeft > 0 ? `need/day ${esc(tpVal(t, tp.requiredDailyRate))} · ${tp.daysLeft} days left` : 'period ended'}</td>
        <td class="num" style="color:#999;font-size:10px">Projected ${esc(tpVal(t, tp.projectedTotal))}</td>
        <td class="num" style="color:#999;font-size:10px">Remaining ${esc(tpVal(t, tp.remaining))}</td></tr>
        ${allocRows}`
    }).join('')
    const printRes = printHtmlDocument(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sales Targets Report</title><style>${PDF_BASE_STYLES}</style></head><body>
      ${MALKIA_PDF_HEADER('Sales Targets Report', `${targetProgress.length} target${targetProgress.length !== 1 ? 's' : ''} · ${activeCount} active`, now)}
      <table>
        <thead><tr><th>Target / Allocation</th><th class="num">Achieved / Target</th><th class="num">Status</th></tr></thead>
        <tbody>${sections}</tbody>
      </table>
      <div class="footer"><span>Malkia Wellness Group Ltd · Dar es Salaam, Tanzania</span><span>MalkiaOS v1.0 · Confidential</span></div>
    </body></html>`)
    if (!printRes.ok && printRes.error) setToast({ msg: printRes.error, type: 'error' })
  }

  const autoEndDate = (startDate: string, periodType: string) => {
    const d = new Date(startDate)
    if (periodType === 'annual') d.setFullYear(d.getFullYear() + 1)
    else if (periodType === 'quarterly') d.setMonth(d.getMonth() + 3)
    else d.setMonth(d.getMonth() + 1)
    d.setDate(d.getDate() - 1)
    return localIso(d)
  }
  const saveTarget = async () => {
    if (!targetForm.name.trim()) { setToast({ msg: 'Target name required', type: 'error' }); return }
    if (!canManageTargets) { setToast({ msg: 'You do not have permission to manage targets', type: 'error' }); return }
    const val = toPieces(targetForm.target_value)
    if (!val || val <= 0) { setToast({ msg: 'Target value must be > 0', type: 'error' }); return }
    const badAlloc = allocDrafts.find(a => a.employee_ids.length === 0 || !(toPieces(a.value) > 0))
    if (badAlloc) { setToast({ msg: 'Every allocation needs at least one person and a value > 0', type: 'error' }); return }
    const endDate = targetForm.end_date || autoEndDate(targetForm.start_date, targetForm.period_type)
    const payload = {
      name: targetForm.name.trim(), period_type: targetForm.period_type, metric: targetForm.metric,
      channel: targetForm.channel || 'all',
      target_value: val, product_id: targetForm.product_id || null, category: targetForm.category || null,
      salesperson_id: targetForm.salesperson_id || null,
      start_date: targetForm.start_date, end_date: endDate, is_active: true,
      notes: targetForm.notes || null, created_by: getPostedBy(),
    }
    const res: any = editingTarget ? await updateTarget(editingTarget.id, payload) : await createTarget(payload as any)
    if (res.success) {
      const targetId = editingTarget?.id || res.id
      if (targetId) {
        const allocs: TargetAllocation[] = allocDrafts.map(a => ({ name: a.name.trim() || 'Unnamed', employee_ids: a.employee_ids, target_value: toPieces(a.value) }))
        const ar = await saveAllocations(targetId, allocs)
        if (!ar.success) { setToast({ msg: 'Target saved but allocations failed: ' + ar.error, type: 'error' }); return }
      }
      setToast({ msg: editingTarget ? 'Target updated' : 'Target created', type: 'success' }); setShowTargetForm(false); resetTargetForm()
    }
    else { setToast({ msg: res.error || 'Failed', type: 'error' }) }
  }

  // Sort handler
  const handleSort = (col: keyof ProductRow) => {
    if (sortCol === col) setSortDir(d => d === 'desc' ? 'asc' : 'desc')
    else { setSortCol(col); setSortDir('desc') }
  }
  const sortIcon = (col: keyof ProductRow) => sortCol === col ? (sortDir === 'desc' ? ' ▼' : ' ▲') : ''

  // Tab definitions
  useEffect(() => {
    if (tab !== 'monthly' || monthlyLoadedMonths >= monthlyMonths) return
    ;(async () => {
      setMonthlyLoading(true); setMonthlyError('')
      try {
        const start = new Date(); start.setDate(1); start.setMonth(start.getMonth() - (monthlyMonths - 1))
        const startIso = start.toISOString().slice(0, 10)
        const PAGE = 1000
        const all: Sale[] = []
        for (let pageStart = 0; ; pageStart += PAGE) {
          const { data, error } = await supabase
            .from('vouchers')
            .select(`id, ref, created_at, posted_at, description, total_amount, delivery_fee, subtotal, payment_method, posting_date, status, type, customer_id, posted_by, salesperson_id,
              customers(id, name, whatsapp, segment, business_type, crown_points, customer_type, code),
              voucher_lines(id, product_id, qty, unit_price, unit_cost, total, products(id, name, sku, category, units_per_carton))`)
            .in('type', ['cash_sale', 'sales_invoice'])
            .eq('status', 'posted')
            .gte('posting_date', startIso)
            .order('posting_date', { ascending: false })
            .order('id', { ascending: false })
            .range(pageStart, pageStart + PAGE - 1)
          if (error) { setMonthlyError('Could not load monthly sales: ' + error.message); setMonthlyLoading(false); return }
          all.push(...salesOnly<any>((data as any) || []))
          if (!data || data.length < PAGE) break
        }
        setMonthlySales(all)
        setMonthlyLoadedMonths(monthlyMonths)
      } finally { setMonthlyLoading(false) }
    })()
  }, [tab, monthlyMonths, monthlyLoadedMonths])

  const monthlyRows = useMemo(() => {
    if (tab !== 'monthly') return []
    // Same channel + line scoping as the cards above.
    const byMonth = new Map<string, { txns: number; revenue: number; retail: number; wholesale: number }>()
    // Seed every month in the window so quiet months show as zero rather
    // than vanishing.
    const seed = new Date(); seed.setDate(1)
    for (let i = 0; i < monthlyMonths; i++) {
      const d = new Date(seed); d.setMonth(d.getMonth() - i)
      byMonth.set(d.toISOString().slice(0, 7), { txns: 0, revenue: 0, retail: 0, wholesale: 0 })
    }
    for (const s of monthlySales) {
      if (!matchesRegister(s)) continue
      const key = (s.posting_date || '').slice(0, 7)
      const m = byMonth.get(key)
      if (!m) continue
      const amt = scopedAmount(s)
      m.txns++; m.revenue += amt
      if (regIsWholesale(s)) m.wholesale += amt; else m.retail += amt
    }
    return [...byMonth.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, v]) => ({
        key,
        label: new Date(key + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'short', year: 'numeric' }),
        ...v,
        avg: v.txns > 0 ? v.revenue / v.txns : 0,
      }))
  }, [tab, monthlySales, monthlyMonths, typeFilter, filterProduct, filterCat, categories, filterCustomer, filterSalesperson, spName])

  const TABS: { key: Tab; label: string; icon: string }[] = [
    { key: 'transactions', label: 'Transactions', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2' },
    { key: 'products', label: 'Product Sales', icon: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4' },
    { key: 'customers', label: 'Customers', icon: 'M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M13 7a4 4 0 11-8 0 4 4 0 018 0zM23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75' },
    { key: 'salespeople', label: 'Salespeople', icon: 'M16 21v-2a4 4 0 00-4-4H6a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM22 11l-3-3m0 0l-3 3m3-3v12' },
    { key: 'bundles', label: 'Bundles', icon: 'M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z' },
    { key: 'compare', label: 'Compare', icon: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z' },
    { key: 'monthly', label: 'Monthly', icon: 'M8 7V3m8 4V3M3 11h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z' },
    { key: 'targets', label: 'Targets', icon: 'M13 10V3L4 14h7v7l9-11h-7z' },
  ]

  const productSummary = (
    <>
          <div className="grid g4" style={{ marginBottom: 20 }}>
            <div className="stat-card green"><div className="stat-label">Products Sold</div><div className="stat-value">{productRows.length}</div><div className="stat-change up">Unique SKUs</div></div>
            <div className="stat-card amber"><div className="stat-label">Total Units</div><div className="stat-value">{totalProductUnits.toLocaleString()}</div><div className="stat-change up">{productCartonUpc >= 2 ? `Items sold · ${fmtCartonBreakdown(totalProductUnits, productCartonUpc)}` : 'Items sold'}</div></div>
            <div className="stat-card blue"><div className="stat-label">Revenue</div><div className="stat-value">{tzs(totalProductRevenue)}</div><div className="stat-change up">Product sales</div></div>
            <div className="stat-card green"><div className="stat-label">Gross Margin</div><div className="stat-value">{vis.margin(totalProductRevenue > 0 ? (totalProductMargin / totalProductRevenue) * 100 : 0)}</div><div className="stat-change up">{vis.canViewMargin ? tzs(totalProductMargin) : HIDDEN}</div></div>
          </div>

          {/* Top 5 visual bar chart */}
          {productRows.length > 0 && (
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-title" style={{ marginBottom: 14 }}>Top 5 Products by Revenue</div>
              {productRows.slice(0, 5).map((r, i) => {
                const pct = totalProductRevenue > 0 ? (r.revenue / totalProductRevenue) * 100 : 0
                return (
                  <div key={i} style={{ marginBottom: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                      <span style={{ fontWeight: 600 }}>{i + 1}. {r.name}</span>
                      <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)' }}>{tzs(r.revenue)} · {(r.unitsPerCarton || 0) >= 2 ? fmtDualQty(r.unitsSold, r.unitsPerCarton) : `${r.unitsSold.toLocaleString()} units`}</span>
                    </div>
                    <div style={{ height: 6, background: 'var(--surface3)', borderRadius: 3 }}>
                      <div style={{ height: '100%', width: `${pct}%`, background: 'var(--accent)', borderRadius: 3, transition: 'width .4s ease' }}></div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

    </>
  )

  const customerSummary = (
    <>
          {/* Repeat vs New split */}
          <div className="grid mobile-metric-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, marginBottom: 20 }}>
            <div className="stat-card green"><div className="stat-label">Total Customers</div><div className="stat-value">{customerRows.length}</div><div className="stat-change up">{repeatStats.repeatCount} repeat · {repeatStats.newCount} new</div></div>
            <div className="stat-card amber"><div className="stat-label">Repeat Revenue</div><div className="stat-value">{tzs(repeatStats.repeatRev)}</div><div className="stat-change up">{totalRevenue > 0 ? Math.round((repeatStats.repeatRev / totalRevenue) * 100) : 0}% of total</div></div>
            <div className="stat-card blue"><div className="stat-label">New Customer Revenue</div><div className="stat-value">{tzs(repeatStats.newRev)}</div><div className="stat-change up">{totalRevenue > 0 ? Math.round((repeatStats.newRev / totalRevenue) * 100) : 0}% of total</div></div>
            <div className="stat-card yellow"><div className="stat-label">Avg per Customer</div><div className="stat-value">{customerRows.length > 0 ? tzs(Math.round(totalRevenue / customerRows.length)) : 'TZS 0'}</div><div className="stat-change up">Lifetime in period</div></div>
          </div>

          {/* Segment roll-up */}
          {segmentRows.length > 1 && (
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header"><div className="card-title">By Customer Type</div><div className="card-sub">Revenue by wholesale business type and retail segment</div></div>
              <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(segmentRows.length, 5)}, 1fr)`, gap: 12, marginTop: 12 }}>
                {segmentRows.map((s, i) => {
                  const pct = totalRevenue > 0 ? Math.round((s.revenue / totalRevenue) * 100) : 0
                  return (
                    <div key={i} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 12 }}>
                      <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>{s.segment}</div>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>{tzs(s.revenue)}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>{s.customerCount} customers · {pct}%</div>
                      <div style={{ height: 4, background: 'var(--surface3)', borderRadius: 2, marginTop: 6 }}>
                        <div style={{ height: '100%', width: `${pct}%`, background: 'var(--accent)', borderRadius: 2 }}></div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

    </>
  )

  const transactionSummary = (
    <>
          {/* Target pulse bar */}
          {targetProgress.some(tp => tp.target.is_active) && (() => {
            const main = targetProgress.find(tp => tp.target.is_active)!
            const t = main.target
            return (
              <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: '12px 16px', marginBottom: 16, display: 'flex', alignItems: 'center', gap: 16 }}>
                <svg width="16" height="16" fill="none" stroke={main.onTrack ? 'var(--green)' : 'var(--yellow)'} strokeWidth="2" viewBox="0 0 24 24"><path d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 4 }}>
                    <span style={{ fontWeight: 600 }}>{t.name}</span>
                    <span style={{ fontFamily: 'var(--mono)', color: main.onTrack ? 'var(--green)' : 'var(--yellow)' }}>
                      {main.percentage.toFixed(1)}% · {main.daysLeft}d left
                    </span>
                  </div>
                  <div style={{ height: 4, background: 'var(--surface3)', borderRadius: 2 }}>
                    <div style={{ height: '100%', width: `${Math.min(100, main.percentage)}%`, background: main.onTrack ? 'var(--green)' : 'var(--yellow)', borderRadius: 2, transition: 'width .4s ease' }}></div>
                  </div>
                </div>
                <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text3)' }}>
                  {t.metric === 'revenue' ? tzs(main.current) : main.current.toLocaleString()} / {t.metric === 'revenue' ? tzs(t.target_value) : t.target_value.toLocaleString()}
                </div>
              </div>
            )
          })()}

          <div className="grid mobile-metric-grid" style={{ gridTemplateColumns: 'repeat(5, 1fr)', gap: 14, marginBottom: 20 }}>
            <div className="stat-card green"><div className="stat-label">Total Sales</div><div className="stat-value">{filtered.length}</div><div className="stat-change up">Transactions</div></div>
            <div className="stat-card amber"><div className="stat-label">Revenue</div><div className="stat-value">{tzs(totalRevenue)}</div><div className="stat-change up">{lineScoped ? 'Matching lines only' : 'Total'}</div></div>
            <div className="stat-card green"><div className="stat-label">Retail Sales</div><div className="stat-value">{tzs(cashTotal)}</div><div className="stat-change up">{cashSales.length} txns · {cashPct}%</div></div>
            <div className="stat-card blue"><div className="stat-label">Wholesale Sales</div><div className="stat-value">{tzs(creditTotal)}</div><div className="stat-change up">{creditSales.length} txns · {creditPct}%</div></div>
            <div className="stat-card yellow"><div className="stat-label">Avg Sale</div><div className="stat-value">{filtered.length > 0 ? tzs(Math.round(totalRevenue / filtered.length)) : 'TZS 0'}</div><div className="stat-change up">Per transaction</div></div>
          </div>

          {/* Outstanding receivables panel */}
          {outstanding.length > 0 && (
            <div className="card" style={{ marginBottom: 20, borderLeft: overdueCount > 0 ? '3px solid var(--red)' : '3px solid var(--yellow)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 14 }}>
                <div>
                  <div className="card-title">Outstanding Receivables</div>
                  <div className="card-sub">Unpaid credit sales across all periods · {outstanding.length} customers</div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontFamily: 'var(--display)', fontSize: 22, fontWeight: 800, color: overdueCount > 0 ? 'var(--red)' : 'var(--yellow)' }}>{tzs(totalOutstanding)}</div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{overdueCount} overdue · {outstanding.length - overdueCount} current</div>
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Customer</th><th className="td-right">Outstanding</th><th className="td-right">Max Days Overdue</th><th>Status</th></tr></thead>
                  <tbody>
                    {outstanding.slice(0, 5).map((o, i) => (
                      <tr key={i} onClick={() => openCustomerLedgerById(o.customer_id, o.customer_name)} style={{ cursor: 'pointer' }} onMouseEnter={e => (e.currentTarget.style.background = 'var(--surface2)')} onMouseLeave={e => (e.currentTarget.style.background = '')}>
                        <td className="td-bold">{o.customer_name}</td>
                        <td className="td-right td-mono" style={{ color: o.days_overdue > 30 ? 'var(--red)' : o.days_overdue > 0 ? 'var(--yellow)' : 'var(--text)', fontWeight: 600 }}>{o.remaining.toLocaleString()}</td>
                        <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{Math.max(0, o.days_overdue)}d</td>
                        <td><span className={`pill ${o.days_overdue > 30 ? 'pill-red' : o.days_overdue > 0 ? 'pill-yellow' : 'pill-green'}`} style={{ fontSize: 10 }}>{o.days_overdue > 30 ? 'Overdue 30+' : o.days_overdue > 0 ? 'Overdue' : 'Current'}</span></td>
                      </tr>
                    ))}
                    {outstanding.length > 5 && (
                      <tr><td colSpan={4} style={{ textAlign: 'center', fontSize: 11, color: 'var(--text3)', padding: '8px 0' }}>+ {outstanding.length - 5} more · see AR Aging Report for full detail</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

    </>
  )

  return (
    <div className="page compact-list-page">
      {/* ── HEADER ──────────────────────────────────────── */}
      <div className="page-header compact-list-heading">
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <div className="compact-list-desktop-only" style={{ width: 48, height: 48, borderRadius: 14, background: 'rgba(133,194,190,.15)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <svg width="24" height="24" fill="none" stroke="#85c2be" strokeWidth="1.8" viewBox="0 0 24 24"><path d="M18 20V10M12 20V4M6 20v-6"/></svg>
          </div>
          <div>
            <div className="page-title">Sales Register</div>
            <div className="page-sub">Product performance, targets & comparisons · <span className="sync-dot"></span> Live</div>
          </div>
        </div>
        {tab !== 'targets' && (
          /* This row holds nine fixed-width controls: 2 dates + "to" + category
             + the 3-way segmented toggle + product + customer + salesperson +
             Load. That sums to ~1268px, but a 1280px laptop only leaves 1164px
             after the 68px rail and 24px page padding. .page-actions is
             flex-shrink: 0 and does not wrap, so the row pushed .page wider
             than the screen. .page is overflow-y: auto, which makes overflow-x
             compute to auto, and that is the left/right scrollbar on this page.
             Other pages have shorter action rows, which is why only this one
             does it. Wrapping to a second line costs nothing and removes it. */
          <div className="page-actions compact-list-heading-options" style={{ flexWrap: 'wrap', flexShrink: 1, minWidth: 0, maxWidth: '100%', rowGap: 10 }}>
            <MobileDisclosure label="Options">
              <div className="compact-list-control-group">
                <input type="date" aria-label="Start date" className="form-input" style={{ width: 140, padding: '6px 10px', fontSize: 12 }} value={fromDate} onChange={e => setFromDate(e.target.value)} />
                <span style={{ color: 'var(--text3)', fontSize: 12 }}>to</span>
                <input type="date" aria-label="End date" className="form-input" style={{ width: 140, padding: '6px 10px', fontSize: 12 }} value={toDate} onChange={e => setToDate(e.target.value)} />
                <CategoryFilter value={filterCat} onChange={setFilterCat} style={{ width: 170 }} />
                <div style={{ display: 'flex', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', overflow: 'hidden' }}>
                  <button onClick={() => setTypeFilter('all')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: typeFilter === 'all' ? 'var(--accent)' : 'transparent', color: typeFilter === 'all' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer' }}>All</button>
                  <button title="Retail — walk-ins and cash-type customers" onClick={() => setTypeFilter('cash')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: typeFilter === 'cash' ? 'var(--green)' : 'transparent', color: typeFilter === 'cash' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer', borderLeft: '1px solid var(--border)' }}>Retail</button>
                  <button title="Sales to wholesale customers" onClick={() => setTypeFilter('credit')} style={{ padding: '6px 12px', fontSize: 11, fontWeight: 600, background: typeFilter === 'credit' ? 'var(--blue)' : 'transparent', color: typeFilter === 'credit' ? '#fff' : 'var(--text3)', border: 'none', cursor: 'pointer', borderLeft: '1px solid var(--border)' }}>Wholesale</button>
                </div>
                {typeFilter === 'credit' && tab !== 'bundles' && <BrandsSalesFilter filter={brands} />}
                {/* Type-to-search (Joe, 1 Oct): with a growing catalogue the
                    dropdown was scrolling homework. Shared component with the
                    Purchase voucher's line picker. */}
                <ProductSearchSelect
                  width={190}
                  allLabel="All Products"
                  placeholder="Product — type to search…"
                  products={allProducts.length > 0 ? allProducts : productOptions.map(([id, name]) => ({ id, name }))}
                  value={filterProduct}
                  onChange={setFilterProduct}
                />
                <select className="form-input" style={{ width: 160, padding: '6px 10px', fontSize: 12 }} value={filterCustomer} onChange={e => setFilterCustomer(e.target.value)}>
                  <option value="all">All Customers</option>
                  {customerOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
                <select className="form-input" style={{ width: 150, padding: '6px 10px', fontSize: 12 }} value={filterSalesperson} onChange={e => setFilterSalesperson(e.target.value)}>
                  <option value="all">All Salespeople</option>
                  {salespersonOptions.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
                <button className="btn btn-primary btn-sm" onClick={() => { loadSales(); refreshBundles(); brands.reload() }}>Load</button>
              </div>
              {isMobile && tab === 'products' && (
                <>
                  <label>
                    Sort products
                    <select className="form-input" value={`${sortCol}:${sortDir}`} onChange={e => {
                      const [column, direction] = e.target.value.split(':')
                      setSortCol(column as keyof ProductRow)
                      setSortDir(direction === 'asc' ? 'asc' : 'desc')
                    }}>
                      <option value="revenue:desc">Highest revenue</option>
                      <option value="unitsSold:desc">Most units sold</option>
                      <option value="avgPrice:desc">Highest average price</option>
                      <option value="txCount:desc">Most transactions</option>
                      {vis.canViewMargin && <option value="marginPct:desc">Highest margin</option>}
                    </select>
                  </label>
                  {productSummary}
                </>
              )}
              {isMobile && tab === 'customers' && (
                <>
                  <label>
                    Sort customers
                    <select className="form-input" value={`${custSortCol}:${custSortDir}`} onChange={e => {
                      const [column, direction] = e.target.value.split(':')
                      setCustSortCol(column as keyof CustomerRow)
                      setCustSortDir(direction === 'asc' ? 'asc' : 'desc')
                    }}>
                      <option value="revenue:desc">Highest revenue</option>
                      <option value="name:asc">Name A–Z</option>
                      <option value="txCount:desc">Most transactions</option>
                      <option value="unitsSold:desc">Most units sold</option>
                    </select>
                  </label>
                  {customerSummary}
                </>
              )}
              {isMobile && tab === 'transactions' && transactionSummary}
            </MobileDisclosure>
          </div>
        )}
        {dateError && (
          <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 8, background: 'rgba(214,84,60,.12)', border: '1px solid var(--red)', color: 'var(--red)', fontSize: 12 }}>
            {dateError}
          </div>
        )}
        {loadError && (
          <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 8, background: 'rgba(214,84,60,.12)', border: '1px solid var(--red)', color: 'var(--red)', fontSize: 12 }}>
            {loadError} — the figures below are NOT current. Fix and press Load again.
          </div>
        )}
      </div>

      {/* ── TAB BAR ─────────────────────────────────────── */}
      <div className="compact-list-tabs" style={{ display: 'flex', gap: 0, borderBottom: '1px solid var(--border)', marginBottom: 20, overflowX: 'auto' }}>
        {TABS.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            padding: '10px 18px', background: 'none', border: 'none', cursor: 'pointer',
            borderBottom: tab === t.key ? '2px solid var(--accent)' : '2px solid transparent',
            color: tab === t.key ? 'var(--accent)' : 'var(--text3)',
            fontWeight: tab === t.key ? 600 : 400, fontSize: 13,
            display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap'
          }}>
            <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d={t.icon}/></svg>
            {t.label}
          </button>
        ))}
      </div>

      {/* ═══════════════════════════════════════════════════
          TAB 1: TRANSACTIONS
         ═══════════════════════════════════════════════════ */}
      {tab === 'transactions' && (
        <>
          {!isMobile && transactionSummary}

          <div className="table-wrap">
            <CompactRecordTable columns={['Date', 'Reference', 'Type', 'Customer', 'WhatsApp', 'Payment', lineScoped ? 'Matching (TZS)' : 'Total (TZS)', 'Status']}>
              <thead><tr>
                <th>Date</th><th>Ref</th><th>Type</th><th>Customer</th><th>WhatsApp</th>
                <th>Payment</th><th className="td-right">{lineScoped ? 'Matching (TZS)' : 'Total (TZS)'}</th><th>Status</th>
              </tr></thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : filtered.length === 0 ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No sales found for this period.</td></tr>
                ) : (
                  filtered.map(s => (
                    <CompactRecordRow key={s.ref} title={s.customers?.name || s.ref} subtitle={s.customers?.name ? `${s.ref} · ${s.posting_date}` : s.posting_date}>
                      <td className="td-mono" style={{ color: 'var(--text3)', fontSize: 11 }}>{s.posting_date}</td>
                      <td className="td-mono td-amber">{s.ref}</td>
                      <td><span className={`pill ${regIsWholesale(s) ? 'pill-blue' : 'pill-green'}`} style={{ fontSize: 10 }}>{regIsWholesale(s) ? 'Wholesale' : 'Retail'}</span></td>
                      <td className="td-bold">{s.customers?.name || s.description}</td>
                      <td className="td-mono" style={{ color: 'var(--wa)', fontSize: 11 }}>{s.customers?.whatsapp || '—'}</td>
                      <td><span className={`pill ${s.payment_method === 'cash' || s.payment_method?.includes('Cash') ? 'pill-green' : s.payment_method?.includes('Pesa') ? 'pill-blue' : 'pill-amber'}`}>{s.payment_method}</span></td>
                      <td className="td-right td-mono td-green">{scopedAmount(s).toLocaleString()}</td>
                      <td><span className={`pill ${s.status === 'posted' ? 'pill-green' : 'pill-yellow'}`}>{s.status}</span></td>
                    </CompactRecordRow>
                  ))
                )}
                {!isMobile && !loading && filtered.length > 0 && (
                  <>
                    <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                      <td colSpan={6} className="td-bold">TOTALS — {filtered.length} transactions</td>
                      <td className="td-right td-mono td-green" style={{ fontSize: 14 }}>{totalRevenue.toLocaleString()}</td>
                      <td></td>
                    </tr>
                    {typeFilter === 'all' && (
                      <>
                        <tr style={{ background: 'var(--surface)', fontSize: 12 }}>
                          <td colSpan={6} style={{ padding: '6px 14px 6px 30px', color: 'var(--text3)' }}>
                            <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--green)', borderRadius: 2, marginRight: 8, verticalAlign: 'middle' }}></span>
                            Retail ({cashSales.length} txns · {cashPct}%)
                          </td>
                          <td className="td-right td-mono" style={{ color: 'var(--green)', fontWeight: 700 }}>{cashTotal.toLocaleString()}</td>
                          <td></td>
                        </tr>
                        <tr style={{ background: 'var(--surface)', fontSize: 12 }}>
                          <td colSpan={6} style={{ padding: '6px 14px 6px 30px', color: 'var(--text3)' }}>
                            <span style={{ display: 'inline-block', width: 10, height: 10, background: 'var(--blue)', borderRadius: 2, marginRight: 8, verticalAlign: 'middle' }}></span>
                            Wholesale ({creditSales.length} txns · {creditPct}%)
                          </td>
                          <td className="td-right td-mono" style={{ color: 'var(--blue)', fontWeight: 700 }}>{creditTotal.toLocaleString()}</td>
                          <td></td>
                        </tr>
                      </>
                    )}
                  </>
                )}
              </tbody>
            </CompactRecordTable>
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB 2: PRODUCT SALES REGISTER
         ═══════════════════════════════════════════════════ */}
      {tab === 'products' && (
        <>
          {!isMobile && productSummary}

          <div className="table-wrap">
            <CompactRecordTable columns={['Rank', 'SKU', 'Product', 'Category', 'Units', 'Revenue (TZS)', 'Cost', 'Margin', 'Average price', 'Sales']}>
              <thead><tr>
                <th style={{ width: 40 }}>#</th>
                <th style={{ cursor: 'pointer' }} onClick={() => handleSort('sku')}>SKU{sortIcon('sku')}</th>
                <th style={{ cursor: 'pointer' }} onClick={() => handleSort('name')}>Product{sortIcon('name')}</th>
                <th>Category</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('unitsSold')}>Units{sortIcon('unitsSold')}</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('revenue')}>Revenue{sortIcon('revenue')}</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('cost')}>Cost{sortIcon('cost')}</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('marginPct')}>Margin{sortIcon('marginPct')}</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('avgPrice')}>Avg Price{sortIcon('avgPrice')}</th>
                <th className="td-right" style={{ cursor: 'pointer' }} onClick={() => handleSort('txCount')}>Sales{sortIcon('txCount')}</th>
              </tr></thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={10} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : productRows.length === 0 ? (
                  <tr><td colSpan={10} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No product sales found for this period.</td></tr>
                ) : (
                  productRows.map((r, i) => (
                    <CompactRecordRow key={r.productId} title={r.name} subtitle={r.sku}>
                      <td style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--text3)' }}>{i + 1}</td>
                      <td className="td-mono td-amber" style={{ fontSize: 11 }}>{r.sku}</td>
                      <td className="td-bold" style={{ fontSize: 12 }}>{r.name}</td>
                      <td style={{ fontSize: 11, color: 'var(--text3)' }}>{r.category}</td>
                      <td className="td-right td-mono">{fmtDualQty(r.unitsSold, r.unitsPerCarton)}</td>
                      <td className="td-right td-mono td-green" style={{ fontWeight: 600 }}>{r.revenue.toLocaleString()}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{vis.cost(r.cost)}</td>
                      <td className="td-right" style={{ fontFamily: 'var(--mono)', color: !vis.canViewMargin ? 'var(--text3)' : r.marginPct >= 40 ? 'var(--green)' : r.marginPct >= 20 ? 'var(--yellow)' : 'var(--red)' }}>{vis.margin(r.marginPct)}</td>
                      <td className="td-right td-mono">{r.avgPrice.toLocaleString()}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{r.txCount}</td>
                    </CompactRecordRow>
                  ))
                )}
                {!isMobile && !loading && productRows.length > 0 && (
                  <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                    <td colSpan={4} className="td-bold">TOTALS — {productRows.length} products</td>
                    <td className="td-right td-mono">{totalProductUnits.toLocaleString()}</td>
                    <td className="td-right td-mono td-green">{totalProductRevenue.toLocaleString()}</td>
                    <td className="td-right td-mono">{vis.cost(totalProductRevenue - totalProductMargin)}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{vis.margin(totalProductRevenue > 0 ? (totalProductMargin / totalProductRevenue) * 100 : 0)}</td>
                    <td colSpan={2}></td>
                  </tr>
                )}
              </tbody>
            </CompactRecordTable>
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB: CUSTOMERS SALES REGISTER
         ═══════════════════════════════════════════════════ */}
      {tab === 'customers' && (
        <>
          {!isMobile && customerSummary}

          {/* Search */}
          <div style={{ display: 'flex', gap: 10, marginBottom: 14, alignItems: 'center' }}>
            <input className="form-input" style={{ maxWidth: 320, fontSize: 12 }} placeholder="Search customer or WhatsApp..." value={custSearch} onChange={e => setCustSearch(e.target.value)} />
            <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{filteredCustomerRows.length} of {customerRows.length} customers</div>
          </div>

          {/* Customer table */}
          <div className="table-wrap">
            <CompactRecordTable columns={['Customer', 'WhatsApp', 'Segment', 'Transactions', 'Units', 'Cash', 'Credit', 'Revenue', 'Margin', 'Last purchase']}>
              <thead>
                <tr>
                  <th onClick={() => { if (custSortCol === 'name') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('name'); setCustSortDir('asc') } }} style={{ cursor: 'pointer' }}>Customer{custSortCol === 'name' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th>WhatsApp</th>
                  <th>Segment</th>
                  <th className="td-right" onClick={() => { if (custSortCol === 'txCount') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('txCount'); setCustSortDir('desc') } }} style={{ cursor: 'pointer' }}>Txns{custSortCol === 'txCount' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (custSortCol === 'unitsSold') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('unitsSold'); setCustSortDir('desc') } }} style={{ cursor: 'pointer' }}>Units{custSortCol === 'unitsSold' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (custSortCol === 'cashRevenue') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('cashRevenue'); setCustSortDir('desc') } }} style={{ cursor: 'pointer' }}>Cash{custSortCol === 'cashRevenue' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (custSortCol === 'creditRevenue') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('creditRevenue'); setCustSortDir('desc') } }} style={{ cursor: 'pointer' }}>Credit{custSortCol === 'creditRevenue' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (custSortCol === 'revenue') setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setCustSortCol('revenue'); setCustSortDir('desc') } }} style={{ cursor: 'pointer' }}>Revenue{custSortCol === 'revenue' ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right">Margin</th>
                  <th className="td-right">Last</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={10} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : filteredCustomerRows.length === 0 ? (
                  <tr><td colSpan={10} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No customers found for this period.</td></tr>
                ) : filteredCustomerRows.map(c => (
                  <CompactRecordRow key={c.customerId} title={c.name} openLabel="Customer ledger" onOpen={() => openCustomerLedger(c)} style={{ cursor: 'pointer' }} onMouseEnter={e => (e.currentTarget.style.background = 'var(--surface2)')} onMouseLeave={e => (e.currentTarget.style.background = '')}>
                    <td className="td-bold">{c.name}{c.txCount > 1 && !c.isGuest && <span style={{ fontSize: 9, color: 'var(--green)', marginLeft: 6, fontWeight: 600 }}>● REPEAT</span>}{c.isGuest && <span style={{ fontSize: 9, color: 'var(--blush, #e8a0a8)', marginLeft: 6, fontWeight: 600 }}>● GUEST · ANONYMOUS</span>}{c.customerId.startsWith('__walkin_') && <span style={{ fontSize: 9, color: 'var(--text3)', marginLeft: 6, fontWeight: 500 }}>Walk-in</span>}</td>
                    <td className="td-mono" style={{ color: 'var(--wa)', fontSize: 11 }}>{c.whatsapp || '—'}</td>
                    <td><span className="pill pill-gray" style={{ fontSize: 10 }}>{c.segment}</span></td>
                    <td className="td-right td-mono">{c.txCount}</td>
                    <td className="td-right td-mono">{c.unitsSold.toLocaleString()}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{c.cashRevenue > 0 ? c.cashRevenue.toLocaleString() : '—'}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--blue)' }}>{c.creditRevenue > 0 ? c.creditRevenue.toLocaleString() : '—'}</td>
                    <td className="td-right td-mono td-green" style={{ fontWeight: 700 }}>{c.revenue.toLocaleString()}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{vis.margin(c.marginPct)}</td>
                    <td className="td-right td-mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{c.lastPurchase}</td>
                  </CompactRecordRow>
                ))}
                {!isMobile && !loading && filteredCustomerRows.length > 0 && (
                  <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                    <td colSpan={3} className="td-bold">TOTALS — {filteredCustomerRows.length} customers</td>
                    <td className="td-right td-mono">{filteredCustomerRows.reduce((s, c) => s + c.txCount, 0)}</td>
                    <td className="td-right td-mono">{filteredCustomerRows.reduce((s, c) => s + c.unitsSold, 0).toLocaleString()}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{filteredCustomerRows.reduce((s, c) => s + c.cashRevenue, 0).toLocaleString()}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--blue)' }}>{filteredCustomerRows.reduce((s, c) => s + c.creditRevenue, 0).toLocaleString()}</td>
                    <td className="td-right td-mono td-green">{filteredCustomerRows.reduce((s, c) => s + c.revenue, 0).toLocaleString()}</td>
                    <td colSpan={2}></td>
                  </tr>
                )}
              </tbody>
            </CompactRecordTable>
          </div>

          {/* Top 5 / Bottom 5 */}
          {customerRows.length >= 4 && (
            <div className="grid g2" style={{ marginTop: 20 }}>
              <div className="card card-sm">
                <div className="card-title" style={{ marginBottom: 12 }}>Top 5 Customers</div>
                {customerRows.slice().sort((a, b) => b.revenue - a.revenue).slice(0, 5).map((c, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: i < 4 ? '1px solid var(--border)' : 'none', fontSize: 12 }}>
                    <span><span style={{ color: 'var(--text3)', fontFamily: 'var(--mono)', marginRight: 6 }}>#{i + 1}</span>{c.name}</span>
                    <span className="td-mono td-green" style={{ fontWeight: 600 }}>{tzs(c.revenue)}</span>
                  </div>
                ))}
              </div>
              <div className="card card-sm">
                <div className="card-title" style={{ marginBottom: 12 }}>Bottom 5 Customers</div>
                {customerRows.slice().sort((a, b) => a.revenue - b.revenue).slice(0, 5).map((c, i) => (
                  <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '6px 0', borderBottom: i < 4 ? '1px solid var(--border)' : 'none', fontSize: 12 }}>
                    <span><span style={{ color: 'var(--text3)', fontFamily: 'var(--mono)', marginRight: 6 }}>#{i + 1}</span>{c.name}</span>
                    <span className="td-mono" style={{ color: 'var(--text3)' }}>{tzs(c.revenue)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB: SALESPEOPLE LEADERBOARD
         ═══════════════════════════════════════════════════ */}
      {tab === 'salespeople' && (
        <>
          <div className="grid mobile-metric-grid" style={{ gridTemplateColumns: 'repeat(4, 1fr)', gap: 14, marginBottom: 20 }}>
            <div className="stat-card green"><div className="stat-label">Active Salespeople</div><div className="stat-value">{salespersonRows.length}</div><div className="stat-change up">With sales in period</div></div>
            <div className="stat-card amber"><div className="stat-label">Top Performer</div><div className="stat-value" style={{ fontSize: 16 }}>{salespersonRows[0]?.name || '—'}</div><div className="stat-change up">{salespersonRows[0] ? tzs(salespersonRows[0].revenue) : ''}</div></div>
            <div className="stat-card blue"><div className="stat-label">Avg Revenue / Person</div><div className="stat-value">{salespersonRows.length > 0 ? tzs(Math.round(totalRevenue / salespersonRows.length)) : 'TZS 0'}</div><div className="stat-change up">Per salesperson</div></div>
            <div className="stat-card yellow"><div className="stat-label">Avg Ticket</div><div className="stat-value">{filtered.length > 0 ? tzs(Math.round(totalRevenue / filtered.length)) : 'TZS 0'}</div><div className="stat-change up">Across all</div></div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Rank</th>
                  <th onClick={() => { if (spSortCol === 'name') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('name'); setSpSortDir('asc') } }} style={{ cursor: 'pointer' }}>Salesperson{spSortCol === 'name' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (spSortCol === 'txCount') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('txCount'); setSpSortDir('desc') } }} style={{ cursor: 'pointer' }}>Txns{spSortCol === 'txCount' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (spSortCol === 'cashRevenue') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('cashRevenue'); setSpSortDir('desc') } }} style={{ cursor: 'pointer' }}>Cash{spSortCol === 'cashRevenue' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (spSortCol === 'creditRevenue') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('creditRevenue'); setSpSortDir('desc') } }} style={{ cursor: 'pointer' }}>Credit{spSortCol === 'creditRevenue' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (spSortCol === 'revenue') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('revenue'); setSpSortDir('desc') } }} style={{ cursor: 'pointer' }}>Total Revenue{spSortCol === 'revenue' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th className="td-right" onClick={() => { if (spSortCol === 'avgTicket') setSpSortDir(d => d === 'desc' ? 'asc' : 'desc'); else { setSpSortCol('avgTicket'); setSpSortDir('desc') } }} style={{ cursor: 'pointer' }}>Avg Ticket{spSortCol === 'avgTicket' ? (spSortDir === 'desc' ? ' ▼' : ' ▲') : ''}</th>
                  <th>Mix</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : salespersonRows.length === 0 ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No salespeople activity for this period.</td></tr>
                ) : salespersonRows.map((p, i) => {
                  const cashPctP = p.revenue > 0 ? (p.cashRevenue / p.revenue) * 100 : 0
                  return (
                    <tr key={i}>
                      <td className="td-mono" style={{ color: i === 0 ? 'var(--yellow)' : 'var(--text3)', fontWeight: 700 }}>#{i + 1}</td>
                      <td className="td-bold">{p.name}</td>
                      <td className="td-right td-mono">{p.txCount}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{p.cashRevenue > 0 ? p.cashRevenue.toLocaleString() : '—'}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--blue)' }}>{p.creditRevenue > 0 ? p.creditRevenue.toLocaleString() : '—'}</td>
                      <td className="td-right td-mono td-green" style={{ fontWeight: 700 }}>{p.revenue.toLocaleString()}</td>
                      <td className="td-right td-mono">{tzs(p.avgTicket)}</td>
                      <td style={{ width: 140 }}>
                        <div style={{ display: 'flex', height: 6, borderRadius: 3, overflow: 'hidden', background: 'var(--surface3)' }}>
                          <div style={{ width: `${cashPctP}%`, background: 'var(--green)' }}></div>
                          <div style={{ width: `${100 - cashPctP}%`, background: 'var(--blue)' }}></div>
                        </div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>{Math.round(cashPctP)}% retail</div>
                      </td>
                    </tr>
                  )
                })}
                {!loading && salespersonRows.length > 0 && (
                  <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                    <td colSpan={2} className="td-bold">TOTALS</td>
                    <td className="td-right td-mono">{salespersonRows.reduce((s, p) => s + p.txCount, 0)}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{salespersonRows.reduce((s, p) => s + p.cashRevenue, 0).toLocaleString()}</td>
                    <td className="td-right td-mono" style={{ color: 'var(--blue)' }}>{salespersonRows.reduce((s, p) => s + p.creditRevenue, 0).toLocaleString()}</td>
                    <td className="td-right td-mono td-green">{totalRevenue.toLocaleString()}</td>
                    <td colSpan={2}></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB 3: BUNDLE SALES
         ═══════════════════════════════════════════════════ */}
      {tab === 'bundles' && (
        <>
          <div className="grid g4" style={{ marginBottom: 20 }}>
            <div className="stat-card green"><div className="stat-label">Bundles Sold</div><div className="stat-value">{totalBundlesSold}</div><div className="stat-change up">Total</div></div>
            <div className="stat-card amber"><div className="stat-label">Bundle Revenue</div><div className="stat-value">{tzs(bundleRevenue)}</div><div className="stat-change up">From bundles</div></div>
            <div className="stat-card blue"><div className="stat-label">Savings Given</div><div className="stat-value">{tzs(totalSavingsGiven)}</div><div className="stat-change">Customer benefit</div></div>
            <div className="stat-card green"><div className="stat-label">Avg Bundle Value</div><div className="stat-value">{totalBundlesSold > 0 ? tzs(Math.round(bundleRevenue / totalBundlesSold)) : 'TZS 0'}</div><div className="stat-change up">Per sale</div></div>
          </div>

          {Object.keys(byBundle).length > 0 && (
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-title" style={{ marginBottom: 14 }}>Bundle Performance</div>
              {Object.entries(byBundle).sort((a, b) => b[1].revenue - a[1].revenue).map(([id, data]) => {
                const pct = bundleRevenue > 0 ? (data.revenue / bundleRevenue) * 100 : 0
                return (
                  <div key={id} style={{ marginBottom: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                      <span style={{ fontWeight: 600 }}>{data.name}</span>
                      <span style={{ fontFamily: 'var(--mono)' }}>
                        <span style={{ color: 'var(--green)' }}>{tzs(data.revenue)}</span>
                        <span style={{ color: 'var(--text3)', marginLeft: 8 }}>{data.count} sold</span>
                        <span style={{ color: 'var(--yellow)', marginLeft: 8 }}>Saved: {tzs(data.savings)}</span>
                      </span>
                    </div>
                    <div style={{ height: 6, background: 'var(--surface3)', borderRadius: 3 }}>
                      <div style={{ height: '100%', width: `${pct}%`, background: 'var(--accent)', borderRadius: 3, transition: 'width .4s ease' }}></div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          <div className="table-wrap">
            <table>
              <thead><tr>
                <th>Date</th><th>Voucher</th><th>Bundle</th><th>Customer</th>
                <th className="td-right">Price</th><th className="td-right">Savings</th><th>Sold By</th>
              </tr></thead>
              <tbody>
                {bundlesLoading ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : bundleSales.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No bundle sales in this period.</td></tr>
                ) : (
                  bundleSales.map((bs, i) => (
                    <tr key={i}>
                      <td className="td-mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{bs.posting_date}</td>
                      <td className="td-mono td-amber">{bs.voucher_ref}</td>
                      <td className="td-bold">{bs.bundle?.name || '—'}</td>
                      <td style={{ fontSize: 12 }}>{bs.customer_name}</td>
                      <td className="td-right td-mono td-green">{bs.bundle_price.toLocaleString()}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--yellow)' }}>{bs.savings.toLocaleString()}</td>
                      <td style={{ fontSize: 11, color: 'var(--text3)' }}>{bs.sold_by}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB 4: COMPARE PERIODS
         ═══════════════════════════════════════════════════ */}
      {tab === 'monthly' && (
        <div className="card" style={{ padding: '16px 18px' }}>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
            <div className="card-title">Monthly Sales · last {monthlyMonths} months</div>
            <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>
              {lineScoped ? 'Matching lines only · ' : ''}{typeFilter === 'all' ? 'All channels' : typeFilter === 'cash' ? 'Retail only' : 'Wholesale only'}
            </div>
          </div>
          {monthlyError && (
            <div style={{ marginBottom: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(214,84,60,.12)', border: '1px solid var(--red)', color: 'var(--red)', fontSize: 12 }}>
              {monthlyError} — the table below is NOT current.
            </div>
          )}
          {monthlyLoading && monthlyRows.every(r => r.txns === 0) ? (
            <div style={{ color: 'var(--text3)', fontSize: 13, padding: '18px 0' }}>Loading monthly sales…</div>
          ) : (
            <div className="table-wrap">
              <table className="data-table" style={{ width: '100%' }}>
                <thead><tr>
                  <th>Month</th>
                  <th className="td-right">Txns</th>
                  <th className="td-right">Revenue (TZS)</th>
                  <th style={{ width: '26%' }}></th>
                  <th className="td-right">Retail</th>
                  <th className="td-right">Wholesale</th>
                  <th className="td-right">Avg / txn</th>
                </tr></thead>
                <tbody>
                  {(() => {
                    const max = Math.max(1, ...monthlyRows.map(r => r.revenue))
                    return monthlyRows.map(r => (
                      <tr key={r.key}>
                        <td style={{ fontWeight: 600 }}>{r.label}</td>
                        <td className="td-right td-mono">{r.txns}</td>
                        <td className="td-right td-mono td-green" style={{ fontWeight: 700 }}>{r.revenue.toLocaleString()}</td>
                        <td>
                          <div style={{ height: 8, borderRadius: 4, background: 'var(--surface2)', overflow: 'hidden' }}>
                            <div style={{ height: '100%', width: `${(r.revenue / max) * 100}%`, background: 'var(--accent)', borderRadius: 4 }} />
                          </div>
                        </td>
                        <td className="td-right td-mono dim">{r.retail.toLocaleString()}</td>
                        <td className="td-right td-mono dim">{r.wholesale.toLocaleString()}</td>
                        <td className="td-right td-mono dim">{Math.round(r.avg).toLocaleString()}</td>
                      </tr>
                    ))
                  })()}
                </tbody>
              </table>
            </div>
          )}
          {monthlyMonths < 24 && (
            <button className="btn btn-ghost btn-sm" style={{ marginTop: 12 }} disabled={monthlyLoading}
              onClick={() => setMonthlyMonths(m => Math.min(24, m + 3))}>
              {monthlyLoading ? 'Loading…' : 'Show 3 more months'}
            </button>
          )}
        </div>
      )}

      {tab === 'compare' && (
        <>
          <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 16, marginBottom: 20 }}>
            <div style={{ fontSize: 13, fontWeight: 700, fontFamily: 'var(--display)', marginBottom: 12 }}>Period Comparison</div>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Current Period</div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12 }} value={fromDate} onChange={e => setFromDate(e.target.value)} />
                  <span style={{ fontSize: 11, color: 'var(--text3)' }}>to</span>
                  <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12 }} value={toDate} onChange={e => setToDate(e.target.value)} />
                </div>
              </div>
              <div style={{ fontSize: 20, color: 'var(--text3)', fontWeight: 700 }}>vs</div>
              <div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Previous Period</div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12 }} value={compareFrom} onChange={e => setCompareFrom(e.target.value)} />
                  <span style={{ fontSize: 11, color: 'var(--text3)' }}>to</span>
                  <input type="date" className="form-input" style={{ width: 140, padding: '4px 8px', fontSize: 12 }} value={compareTo} onChange={e => setCompareTo(e.target.value)} />
                </div>
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => { loadSales(); loadCompareSales() }}>Compare</button>
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              {[
                { label: 'This Month vs Last Month', cur: [monthStart(), todayStr()], prev: [localIso(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)), localIso(new Date(new Date().getFullYear(), new Date().getMonth(), 0))] },
                { label: 'This Week vs Last Week', cur: [daysAgo(6), todayStr()], prev: [daysAgo(13), daysAgo(7)] },
                { label: 'Last 30 vs Prior 30', cur: [daysAgo(29), todayStr()], prev: [daysAgo(59), daysAgo(30)] },
              ].map((p, i) => (
                <button key={i} className="btn btn-ghost btn-sm" style={{ fontSize: 11 }} onClick={() => {
                  setFromDate(p.cur[0]); setToDate(p.cur[1]); setCompareFrom(p.prev[0]); setCompareTo(p.prev[1])
                  setTimeout(() => { loadSales(p.cur[0], p.cur[1]) }, 50)
                }}>{p.label}</button>
              ))}
              <div style={{ width: 1, height: 18, background: 'var(--border)', margin: '0 4px' }} />
              <span style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 1 }}>To-Date</span>
              {(() => {
                const td = buildToDatePresets()
                return [
                  { label: 'MTD vs Last MTD', cur: td.monthToDate.cur, prev: td.monthToDate.prev },
                  { label: 'QTD vs Last QTD', cur: td.quarterToDate.cur, prev: td.quarterToDate.prev },
                  { label: 'YTD vs Last YTD', cur: td.yearToDate.cur, prev: td.yearToDate.prev },
                ].map((p, i) => (
                  <button key={`td-${i}`} className="btn btn-ghost btn-sm" style={{ fontSize: 11, borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={() => {
                    setFromDate(p.cur[0]); setToDate(p.cur[1]); setCompareFrom(p.prev[0]); setCompareTo(p.prev[1])
                    setTimeout(() => { loadSales(p.cur[0], p.cur[1]) }, 50)
                  }}>{p.label}</button>
                ))
              })()}
            </div>
          </div>

          {/* Summary cards */}
          <div className="grid g3" style={{ marginBottom: 20 }}>
            {(() => {
              const curRev = totalRevenue
              const prevRev = filteredCompare.reduce((sum, v) => sum + scopedAmount(v), 0)
              const revDelta = curRev - prevRev
              const revPct = prevRev > 0 ? Math.round((revDelta / prevRev) * 100) : 0
              const curTx = filtered.length, prevTx = filteredCompare.length, txDelta = curTx - prevTx
              const units = (rows: Sale[]) => rows.reduce((sum, v) => sum + scopedLines(v).reduce((a, l) => a + l.qty, 0), 0)
              const curUnits = units(filtered), prevUnits = units(filteredCompare)
              const unitDelta = curUnits - prevUnits
              return (<>
                <div className={`stat-card ${revDelta >= 0 ? 'green' : 'red'}`}>
                  <div className="stat-label">Revenue Change</div>
                  <div className="stat-value">{revDelta >= 0 ? '+' : ''}{tzs(revDelta)}</div>
                  <div className={`stat-change ${revDelta >= 0 ? 'up' : 'down'}`}>{revDelta >= 0 ? '↑' : '↓'} {Math.abs(revPct)}% vs previous</div>
                </div>
                <div className={`stat-card ${txDelta >= 0 ? 'green' : 'red'}`}>
                  <div className="stat-label">Transactions</div>
                  <div className="stat-value">{curTx} vs {prevTx}</div>
                  <div className={`stat-change ${txDelta >= 0 ? 'up' : 'down'}`}>{txDelta >= 0 ? '+' : ''}{txDelta} transactions</div>
                </div>
                <div className={`stat-card ${unitDelta >= 0 ? 'green' : 'red'}`}>
                  <div className="stat-label">Units Sold</div>
                  <div className="stat-value">{curUnits.toLocaleString()} vs {prevUnits.toLocaleString()}</div>
                  <div className={`stat-change ${unitDelta >= 0 ? 'up' : 'down'}`}>{unitDelta >= 0 ? '+' : ''}{unitDelta} units</div>
                </div>
              </>)
            })()}
          </div>

          {/* Product comparison table */}
          <div className="table-wrap">
            <table>
              <thead><tr>
                <th>Product</th><th>Category</th>
                <th className="td-right">Cur Units</th><th className="td-right">Prev Units</th><th className="td-right">Δ Units</th>
                <th className="td-right">Cur Revenue</th><th className="td-right">Prev Revenue</th><th className="td-right">Δ Revenue</th>
              </tr></thead>
              <tbody>
                {compareLoading || loading ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading...</td></tr>
                ) : compareProductRows.length === 0 ? (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>No data to compare. Adjust dates and click Compare.</td></tr>
                ) : (
                  compareProductRows.map((r, i) => (
                    <tr key={i}>
                      <td className="td-bold" style={{ fontSize: 12 }}>{r.name}</td>
                      <td style={{ fontSize: 11, color: 'var(--text3)' }}>{r.category}</td>
                      <td className="td-right td-mono">{r.curUnits}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{r.prevUnits}</td>
                      <td className="td-right td-mono" style={{ color: r.unitDelta > 0 ? 'var(--green)' : r.unitDelta < 0 ? 'var(--red)' : 'var(--text3)' }}>
                        {r.unitDelta > 0 ? '+' : ''}{r.unitDelta} <span style={{ fontSize: 10 }}>({r.unitDelta > 0 ? '↑' : r.unitDelta < 0 ? '↓' : '='}{Math.abs(r.unitPct)}%)</span>
                      </td>
                      <td className="td-right td-mono td-green">{r.curRevenue.toLocaleString()}</td>
                      <td className="td-right td-mono" style={{ color: 'var(--text3)' }}>{r.prevRevenue.toLocaleString()}</td>
                      <td className="td-right td-mono" style={{ fontWeight: 600, color: r.revDelta > 0 ? 'var(--green)' : r.revDelta < 0 ? 'var(--red)' : 'var(--text3)' }}>
                        {r.revDelta > 0 ? '+' : ''}{r.revDelta.toLocaleString()} <span style={{ fontSize: 10 }}>({r.revDelta > 0 ? '↑' : r.revDelta < 0 ? '↓' : '='}{Math.abs(r.revPct)}%)</span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TAB 5: TARGETS & COUNTDOWN
         ═══════════════════════════════════════════════════ */}
      {tab === 'targets' && (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
            <div style={{ fontSize: 13, color: 'var(--text3)' }}>{targets.filter(t => t.is_active).length} active target{targets.filter(t => t.is_active).length !== 1 ? 's' : ''}</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-ghost btn-sm" onClick={() => { setCmpA(targetProgress[0]?.target.id || ''); setCmpB(targetProgress[1]?.target.id || ''); setShowTargetCompare(true) }} disabled={targetProgress.length < 2} title={targetProgress.length < 2 ? 'Needs at least two targets' : 'Compare two targets side by side'}>Compare</button>
              <button className="btn btn-ghost btn-sm" onClick={exportTargetsPDF} disabled={targetProgress.length === 0}>Export PDF</button>
              <button className="btn btn-ghost btn-sm" onClick={loadTargetProgress}>Refresh Progress</button>
              {canManageTargets && <button className="btn btn-primary" onClick={openNewTarget}>+ New Target</button>}
            </div>
          </div>

          {/* Active target cards */}
          {targetProgress.filter(tp => tp.target.is_active).length > 0 && (
            <div className="mobile-stack-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(360px, 1fr))', gap: 16, marginBottom: 24 }}>
              {targetProgress.filter(tp => tp.target.is_active).map((tp) => {
                const t = tp.target
                // Carton-aware formatting for the whole card when the target's
                // product is carton-packed. Units metric only; revenue stays TZS.
                const cardUpc = t.product_id ? (products.find(p => p.id === t.product_id)?.units_per_carton || 0) : 0
                const qty = (v: number) => cardUpc >= 2 ? fmtDualQty(Math.round(v), cardUpc) : v.toLocaleString() + ' units'
                const rate = (v: number) => cardUpc >= 2 ? `${v.toFixed(1)} pcs (${(v / cardUpc).toFixed(1)} ctn)` : v.toFixed(1)
                const progressColor = tp.percentage >= 100 ? 'var(--green)' : tp.onTrack ? 'var(--accent)' : 'var(--yellow)'
                const statusText = tp.percentage >= 100 ? 'TARGET HIT!' : tp.onTrack ? 'On Track' : 'Behind Pace'
                const statusColor = tp.percentage >= 100 ? 'var(--green)' : tp.onTrack ? 'var(--green)' : 'var(--red)'
                return (
                  <div key={t.id} className="card" style={{ borderLeft: `3px solid ${progressColor}` }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
                      <div>
                        <div style={{ fontSize: 15, fontWeight: 700, fontFamily: 'var(--display)' }}>{t.name}</div>
                        <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                          {periodLabel(t.period_type)} · {t.metric === 'revenue' ? 'Revenue' : 'Units'} · {t.start_date} to {t.end_date}
                        </div>
                        {t.product_id && <div style={{ fontSize: 11, color: 'var(--accent)', marginTop: 2 }}>Product: {products.find(p => p.id === t.product_id)?.name || 'Loading...'}</div>}
                        {t.channel && t.channel !== 'all' && <div style={{ fontSize: 11, color: 'var(--accent)', marginTop: 2 }}>{t.channel === 'retail' ? 'Retail only (cash sales)' : 'Wholesale only (invoices)'}</div>}
                        {t.category && <div style={{ fontSize: 11, color: 'var(--accent)', marginTop: 2 }}>Category: {t.category}</div>}
                      </div>
                      {canManageTargets && (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button className="btn btn-ghost btn-sm" style={{ padding: '4px 8px', fontSize: 10 }} onClick={() => openEditTarget(t)}>Edit</button>
                        <button className="btn btn-ghost btn-sm" style={{ padding: '4px 8px', fontSize: 10 }} title="Create the next period's target from this one" onClick={() => openDuplicateTarget(t)}>Duplicate</button>
                        <button className="btn btn-ghost btn-sm" style={{ padding: '4px 8px', fontSize: 10, color: 'var(--text3)' }} onClick={() => toggleTarget(t.id, false)}>Pause</button>
                        <button className="btn btn-ghost btn-sm" style={{ padding: '4px 8px', fontSize: 10, color: 'var(--red)' }} onClick={async () => {
                          if (confirm('Delete this target?')) { await removeTarget(t.id); setToast({ msg: 'Target deleted', type: 'success' }) }
                        }}>×</button>
                      </div>
                      )}
                    </div>

                    {/* Progress bar */}
                    <div style={{ marginBottom: 14 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
                        <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: progressColor }}>
                          {t.metric === 'revenue' ? tzs(tp.current) : qty(tp.current)}
                        </span>
                        <span style={{ fontFamily: 'var(--mono)', color: 'var(--text3)' }}>
                          {t.metric === 'revenue' ? tzs(t.target_value) : qty(t.target_value)}
                        </span>
                      </div>
                      <div style={{ height: 10, background: 'var(--surface3)', borderRadius: 5, overflow: 'hidden' }}>
                        <div style={{
                          height: '100%', width: `${Math.min(100, tp.percentage)}%`,
                          background: tp.percentage >= 100
                            ? 'linear-gradient(90deg, var(--green), #4ade80)'
                            : progressColor,
                          borderRadius: 5, transition: 'width .6s ease',
                          boxShadow: tp.percentage >= 100 ? '0 0 12px rgba(0,229,160,.5)' : 'none'
                        }}></div>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginTop: 4 }}>
                        <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: progressColor }}>{tp.percentage.toFixed(1)}%</span>
                        <span style={{ color: statusColor, fontWeight: 700 }}>{statusText}</span>
                      </div>
                    {(() => {
                      const fmtV = (v: number) => t.metric === 'revenue' ? tzs(v) : (cardUpc >= 2 ? fmtDualQty(v, cardUpc) : v.toLocaleString())
                      return (tp.allocProgress && tp.allocProgress.length > 0) ? (
                        <div style={{ marginBottom: 14 }}>
                          {tp.allocProgress.map((ap, api) => (
                            <div key={api} style={{ marginBottom: 8, cursor: 'pointer', padding: '4px 6px', margin: '0 -6px 8px', borderRadius: 6, transition: 'background .12s ease' }}
                              title="Click for detail: customers, invoiced, margin"
                              onMouseEnter={e => (e.currentTarget.style.background = 'var(--accent-dim)')}
                              onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}
                              onClick={() => openAllocDrill(t, ap)}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, marginBottom: 3 }}>
                                <span style={{ fontWeight: 600 }}>{ap.name}</span>
                                <span style={{ fontFamily: 'var(--mono)', color: ap.pct >= 100 ? 'var(--green)' : 'var(--text3)' }}>
                                  {fmtV(ap.current)} / {fmtV(ap.target_value)} · {Math.round(ap.pct)}%
                                </span>
                              </div>
                              <div style={{ height: 5, background: 'var(--surface3)', borderRadius: 3, overflow: 'hidden' }}>
                                <div style={{ height: '100%', width: `${Math.min(100, ap.pct)}%`, background: ap.pct >= 100 ? 'var(--green)' : 'var(--accent)', borderRadius: 3, transition: 'width .5s ease' }}></div>
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null
                    })()}
                    </div>

                    {/* Countdown stats */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
                      <div style={{ background: 'var(--surface2)', borderRadius: 8, padding: 10, textAlign: 'center' }}>
                        <div style={{ fontSize: 22, fontWeight: 800, fontFamily: 'var(--display)', color: tp.daysLeft <= 7 ? 'var(--red)' : 'var(--text)' }}>{tp.daysLeft}</div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase' }}>Days Left</div>
                      </div>
                      <div style={{ background: 'var(--surface2)', borderRadius: 8, padding: 10, textAlign: 'center' }}>
                        <div style={{ fontSize: 14, fontWeight: 700, fontFamily: 'var(--mono)', color: 'var(--text)' }}>
                          {t.metric === 'revenue'
                            ? (tp.dailyRunRate >= 1000000 ? (tp.dailyRunRate / 1000000).toFixed(1) + 'M' : (tp.dailyRunRate / 1000).toFixed(0) + 'K')
                            : rate(tp.dailyRunRate)}
                        </div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase' }}>Daily Rate</div>
                      </div>
                      <div style={{ background: 'var(--surface2)', borderRadius: 8, padding: 10, textAlign: 'center' }}>
                        <div style={{ fontSize: 14, fontWeight: 700, fontFamily: 'var(--mono)', color: tp.onTrack ? 'var(--green)' : 'var(--red)' }}>
                          {t.metric === 'revenue'
                            ? (tp.requiredDailyRate === Infinity ? 'Ended' : tp.requiredDailyRate >= 1000000 ? (tp.requiredDailyRate / 1000000).toFixed(1) + 'M' : (tp.requiredDailyRate / 1000).toFixed(0) + 'K')
                            : (tp.requiredDailyRate === Infinity ? 'Ended' : rate(tp.requiredDailyRate))}
                        </div>
                        <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase' }}>Need/Day</div>
                      </div>
                    </div>

                    {tp.remaining > 0 && (
                      <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text3)', fontFamily: 'var(--mono)', textAlign: 'center' }}>
                        Remaining: <span style={{ color: 'var(--text)', fontWeight: 600 }}>{t.metric === 'revenue' ? tzs(tp.remaining) : qty(tp.remaining)}</span>
                        {' · '}Projected: <span style={{ color: tp.onTrack ? 'var(--green)' : 'var(--red)', fontWeight: 600 }}>{t.metric === 'revenue' ? tzs(tp.projectedTotal) : qty(tp.projectedTotal)}</span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}

          {/* Past targets */}
          {targets.filter(t => !t.is_active).length > 0 && (
            <div style={{ marginTop: 20 }}>
              <div style={{ fontSize: 13, fontWeight: 700, fontFamily: 'var(--display)', marginBottom: 12, color: 'var(--text3)' }}>Past / Paused Targets</div>
              <div className="table-wrap">
                <table>
                  <thead><tr>
                    <th>Name</th><th>Period</th><th>Metric</th><th className="td-right">Target</th><th>Dates</th><th style={{ width: 80 }}></th>
                  </tr></thead>
                  <tbody>
                    {targets.filter(t => !t.is_active).map(t => (
                      <tr key={t.id}>
                        <td className="td-bold">{t.name}</td>
                        <td style={{ fontSize: 11 }}>{periodLabel(t.period_type)}</td>
                        <td style={{ fontSize: 11 }}>{t.metric}</td>
                        <td className="td-right td-mono">{t.metric === 'revenue' ? tzs(t.target_value) : t.target_value.toLocaleString()}</td>
                        <td className="td-mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{t.start_date} to {t.end_date}</td>
                        <td>{canManageTargets && <button className="btn btn-ghost btn-sm" style={{ fontSize: 10 }} onClick={() => toggleTarget(t.id, true)}>Reactivate</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {targetsLoading && <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>Loading targets...</div>}
          {!targetsLoading && targets.length === 0 && (
            <div style={{ textAlign: 'center', padding: '60px 0' }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>⚡</div>
              <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 8 }}>No targets set</div>
              <div style={{ fontSize: 13, color: 'var(--text3)', marginBottom: 20 }}>Set revenue or unit targets to track progress with live countdowns.</div>
              <button className="btn btn-primary" onClick={openNewTarget}>+ Create First Target</button>
            </div>
          )}

          {/* Target vs target comparison */}
          {showTargetCompare && (() => {
            const A = targetProgress.find(x => x.target.id === cmpA)
            const B = targetProgress.find(x => x.target.id === cmpB)
            const pick = (v: string, set: (s: string) => void) => (
              <select className="form-input" value={v} onChange={e => set(e.target.value)} style={{ width: '100%', fontSize: 12 }}>
                <option value="">Select target...</option>
                {targetProgress.map(x => (
                  <option key={x.target.id} value={x.target.id}>
                    {x.target.name} ({x.target.start_date} to {x.target.end_date}){x.target.is_active ? '' : ' · paused'}
                  </option>
                ))}
              </select>
            )
            const cell = (label: string, va: any, vb: any) => (
              <div style={{ display: 'grid', gridTemplateColumns: '130px 1fr 1fr', gap: 8, padding: '8px 0', borderBottom: '1px solid var(--border)', fontSize: 12 }}>
                <div style={{ color: 'var(--text3)', fontSize: 10, fontFamily: 'var(--mono)', textTransform: 'uppercase', alignSelf: 'center' }}>{label}</div>
                <div style={{ fontFamily: 'var(--mono)' }}>{va}</div>
                <div style={{ fontFamily: 'var(--mono)' }}>{vb}</div>
              </div>
            )
            const allocNames = A && B ? Array.from(new Set([...(A.allocProgress || []).map(a => a.name), ...(B.allocProgress || []).map(a => a.name)])) : []
            const allocOf = (tp: TargetProgressX | undefined, n: string) => (tp?.allocProgress || []).find(a => a.name === n)
            return (
              <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }} onClick={e => { if (e.target === e.currentTarget) setShowTargetCompare(false) }}>
                <div style={{ background: 'var(--card)', borderRadius: 12, padding: 24, width: '94%', maxWidth: 680, maxHeight: '90vh', overflow: 'auto' }}>
                  <div style={{ fontFamily: 'var(--display)', fontSize: 18, fontWeight: 700, marginBottom: 16 }}>Compare Targets</div>
                  <div style={{ display: 'grid', gridTemplateColumns: '130px 1fr 1fr', gap: 8, marginBottom: 12 }}>
                    <div />
                    {pick(cmpA, setCmpA)}
                    {pick(cmpB, setCmpB)}
                  </div>
                  {A && B && A.target.id !== B.target.id ? (
                    <>
                      {A.target.metric !== B.target.metric && (
                        <div style={{ fontSize: 11, color: 'var(--amber, #d48744)', marginBottom: 8 }}>Different metrics ({A.target.metric} vs {B.target.metric}): compare percentages, not values.</div>
                      )}
                      {cell('Scope', tpScope(A.target), tpScope(B.target))}
                      {cell('Period', `${A.target.start_date} → ${A.target.end_date}`, `${B.target.start_date} → ${B.target.end_date}`)}
                      {cell('Status', tpStatus(A), tpStatus(B))}
                      {cell('Target', tpVal(A.target, A.target.target_value), tpVal(B.target, B.target.target_value))}
                      {cell('Achieved', tpVal(A.target, A.current), tpVal(B.target, B.current))}
                      {cell('Achievement', <b style={{ color: A.percentage >= 100 ? 'var(--green)' : undefined }}>{A.percentage.toFixed(1)}%</b>, <b style={{ color: B.percentage >= 100 ? 'var(--green)' : undefined }}>{B.percentage.toFixed(1)}%</b>)}
                      {cell('Daily rate', tpVal(A.target, A.dailyRunRate), tpVal(B.target, B.dailyRunRate))}
                      {cell('Projected', tpVal(A.target, A.projectedTotal), tpVal(B.target, B.projectedTotal))}
                      {A.target.metric === B.target.metric && cell('Achieved Δ (B−A)', '', tpVal(B.target, B.current - A.current))}
                      {allocNames.length > 0 && (
                        <div style={{ marginTop: 14 }}>
                          <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 4 }}>Allocations</div>
                          {allocNames.map(n => {
                            const a = allocOf(A, n); const b = allocOf(B, n)
                            return cell(n,
                              a ? `${tpVal(A.target, a.current)} · ${a.pct.toFixed(0)}%` : '—',
                              b ? `${tpVal(B.target, b.current)} · ${b.pct.toFixed(0)}%` : '—')
                          })}
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ fontSize: 13, color: 'var(--text3)', padding: '20px 0' }}>Pick two different targets to compare.</div>
                  )}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
                    <button className="btn btn-ghost" onClick={() => setShowTargetCompare(false)}>Close</button>
                  </div>
                </div>
              </div>
            )
          })()}
        </>
      )}

      {/* ═══════════════════════════════════════════════════
          TARGET FORM MODAL
         ═══════════════════════════════════════════════════ */}
      {drill && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }}
          onClick={e => { if (e.target === e.currentTarget) setDrill(null) }}>
          <div className="card" style={{ width: 640, maxWidth: '94vw', maxHeight: '86vh', overflowY: 'auto', padding: 24 }}>
            {(() => {
              const t = drill.target
              const upc = t.product_id ? (products.find(p => p.id === t.product_id)?.units_per_carton || 0) : 0
              const q = (v: number) => upc >= 2 ? fmtDualQty(Math.round(v), upc) : v.toLocaleString()
              const mPct = drill.revenue > 0 ? Math.round((drill.margin / drill.revenue) * 100) : 0
              return (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 4 }}>
                    <div>
                      <div style={{ fontSize: 17, fontWeight: 700, fontFamily: 'var(--display)' }}>{drill.alloc.name}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                        {t.name} · {t.start_date} to {t.end_date}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>
                        {drill.alloc.employee_ids.map(id => salespeople.find(s => s.id === id)?.full_name || '?').join(' · ')}
                      </div>
                    </div>
                    <button onClick={() => setDrill(null)} style={{ background: 'none', border: 'none', fontSize: 20, cursor: 'pointer', color: 'var(--text3)' }}>×</button>
                  </div>

                  <div style={{ margin: '14px 0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 5 }}>
                      <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: drill.alloc.pct >= 100 ? 'var(--green)' : 'var(--accent)' }}>
                        {t.metric === 'revenue' ? tzs(drill.alloc.current) : q(drill.alloc.current)}
                      </span>
                      <span style={{ fontFamily: 'var(--mono)', color: 'var(--text3)' }}>
                        {t.metric === 'revenue' ? tzs(drill.alloc.target_value) : q(drill.alloc.target_value)} · {Math.round(drill.alloc.pct)}%
                      </span>
                    </div>
                    <div style={{ height: 8, background: 'var(--surface3)', borderRadius: 4, overflow: 'hidden' }}>
                      <div style={{ height: '100%', width: `${Math.min(100, drill.alloc.pct)}%`, background: drill.alloc.pct >= 100 ? 'var(--green)' : 'var(--accent)', borderRadius: 4 }}></div>
                    </div>
                  </div>

                  {drillLoading ? (
                    <div style={{ textAlign: 'center', color: 'var(--text3)', padding: '24px 0' }}>Loading…</div>
                  ) : (
                    <>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginBottom: 16 }}>
                        <div className="stat-card"><div className="stat-label">Sold ({t.product_id ? 'this product' : 'in scope'})</div><div className="stat-value" style={{ fontSize: 15 }}>{q(drill.units)}</div><div className="stat-change">{drill.tx} transactions</div></div>
                        <div className="stat-card green"><div className="stat-label">Revenue</div><div className="stat-value" style={{ fontSize: 15 }}>{tzs(drill.revenue)}</div><div className="stat-change">Invoiced {tzs(drill.invoiced)} · Retail {tzs(drill.retail)}</div></div>
                        <div className="stat-card amber"><div className="stat-label">Margin</div><div className="stat-value" style={{ fontSize: 15 }}>{tzs(drill.margin)}</div><div className="stat-change">{mPct}% of revenue</div></div>
                      </div>

                      {drill.members.length > 1 && (
                        <>
                          <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>By member</div>
                          <div className="table-wrap" style={{ marginBottom: 16 }}>
                            <table>
                              <thead><tr><th>Member</th><th className="td-right">Txns</th><th className="td-right">Sold</th><th className="td-right">Revenue</th><th className="td-right">Margin</th></tr></thead>
                              <tbody>
                                {drill.members.map((m, mi) => (
                                  <tr key={mi}>
                                    <td className="td-bold">{m.name}</td>
                                    <td className="td-right td-mono">{m.tx}</td>
                                    <td className="td-right td-mono">{q(m.units)}</td>
                                    <td className="td-right td-mono td-green">{m.revenue.toLocaleString()}</td>
                                    <td className="td-right td-mono">{m.margin.toLocaleString()}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}

                      <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Customers ({drill.customers.length})</div>
                      <div className="table-wrap">
                        <table>
                          <thead><tr><th>Customer</th><th className="td-right">Txns</th><th className="td-right">Sold</th><th className="td-right">Revenue</th><th className="td-right">Margin</th><th>Last</th></tr></thead>
                          <tbody>
                            {drill.customers.length === 0 ? (
                              <tr><td colSpan={6} style={{ textAlign: 'center', color: 'var(--text3)', padding: '16px 0' }}>No posted sales in this window yet. Sales posted before salesperson enforcement carry no salesperson and cannot be attributed here.</td></tr>
                            ) : drill.customers.map((c, ci) => (
                              <tr key={ci}>
                                <td className="td-bold">{c.name}</td>
                                <td className="td-right td-mono">{c.tx}</td>
                                <td className="td-right td-mono">{q(c.units)}</td>
                                <td className="td-right td-mono td-green">{c.revenue.toLocaleString()}</td>
                                <td className="td-right td-mono">{c.margin.toLocaleString()}</td>
                                <td className="td-mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{c.last}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  )}
                </>
              )
            })()}
          </div>
        </div>
      )}

      {showTargetForm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 999 }} onClick={e => { if (e.target === e.currentTarget) { setShowTargetForm(false); resetTargetForm() } }}>
          <div style={{ background: 'var(--card)', borderRadius: 12, padding: 24, width: '90%', maxWidth: 520, maxHeight: '90vh', overflow: 'auto' }}>
            <div style={{ fontFamily: 'var(--display)', fontSize: 18, fontWeight: 700, marginBottom: 20 }}>
              {editingTarget ? 'Edit Target' : 'New Sales Target'}
            </div>

            <div style={{ display: 'grid', gap: 14 }}>
              <div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Target Name *</div>
                <input className="form-input" placeholder="e.g. April Revenue Target" value={targetForm.name} onChange={e => setTargetForm(f => ({ ...f, name: e.target.value }))} />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Period Type</div>
                  <select className="form-input" value={targetForm.period_type} onChange={e => {
                    const pt = e.target.value as SalesTarget['period_type']
                    setTargetForm(f => ({ ...f, period_type: pt, end_date: autoEndDate(f.start_date, pt) }))
                  }}>
                    <option value="monthly">Monthly</option>
                    <option value="quarterly">Quarterly</option>
                    <option value="annual">Annual</option>
                  </select>
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Metric</div>
                  <select className="form-input" value={targetForm.metric} onChange={e => setTargetForm(f => ({ ...f, metric: e.target.value as SalesTarget['metric'] }))}>
                    <option value="revenue">Revenue (TZS)</option>
                    <option value="units">Units Sold</option>
                  </select>
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Channel</div>
                  <select className="form-input" value={targetForm.channel} onChange={e => setTargetForm(f => ({ ...f, channel: e.target.value as SalesTarget['channel'] }))}>
                    <option value="all">All channels</option>
                    <option value="retail">Retail only (cash sales)</option>
                    <option value="wholesale">Wholesale only (invoices)</option>
                  </select>
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Salesperson (optional)</div>
                  <select className="form-input" value={targetForm.salesperson_id} onChange={e => setTargetForm(f => ({ ...f, salesperson_id: e.target.value }))}>
                    <option value="">Whole team</option>
                    {salespeople.map(s => <option key={s.id} value={s.id}>{spLabel(s)}</option>)}
                  </select>
                </div>

                {/* ── Allocations: split this target across people/groups ── */}
                <div style={{ gridColumn: '1 / -1', border: '1px solid var(--border)', borderRadius: 8, padding: 12, background: 'var(--surface)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase' }}>
                      Allocations (optional) — split across individuals or groups
                    </div>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      {/* Quick-add: pick a salesperson, get their allocation row
                          prefilled (name = first name, their chip selected) in
                          one tap, instead of a blank row + chip hunt. People
                          who already have their own single-person row are
                          filtered out. Value is left empty on purpose: it is
                          typed in the selected unit (pcs/ctn), so prefilling
                          converted numbers would silently mis-scale. */}
                      <select className="form-input" value="" style={{ fontSize: 10, padding: '3px 8px', width: 'auto' }}
                        onChange={e => {
                          const sp = salespeople.find(s => s.id === e.target.value)
                          if (!sp) return
                          const first = (sp.full_name || '').trim().split(/\s+/)[0]
                          setAllocDrafts(d => [...d, { name: first, employee_ids: [sp.id], value: '' }])
                        }}>
                        <option value="">+ Add for salesperson…</option>
                        {salespeople
                          .filter(sp => !allocDrafts.some(a => a.employee_ids.length === 1 && a.employee_ids[0] === sp.id))
                          .map(sp => <option key={sp.id} value={sp.id}>{sp.full_name}</option>)}
                      </select>
                      <button className="btn btn-ghost btn-sm" style={{ fontSize: 10, padding: '3px 8px' }}
                        onClick={() => setAllocDrafts(d => [...d, { name: '', employee_ids: [], value: '' }])}>+ Add allocation</button>
                    </div>
                  </div>
                  {allocDrafts.length === 0 && (
                    <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                      No split — the whole target is tracked as one number. Add rows to allocate, e.g. Rahim 100 ctn, Joseph 50 ctn, retail team 50 ctn.
                    </div>
                  )}
                  {allocDrafts.map((a, ai) => (
                    <div key={ai} style={{ borderTop: ai > 0 ? '1px dashed var(--border)' : 'none', paddingTop: ai > 0 ? 10 : 0, marginTop: ai > 0 ? 10 : 0 }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                        <input className="form-input" placeholder="Label — e.g. Rahim / Retail team" value={a.name}
                          onChange={e => setAllocDrafts(d => d.map((x, xi) => xi === ai ? { ...x, name: e.target.value } : x))}
                          style={{ flex: 1, fontSize: 12, padding: '5px 8px' }} />
                        <input className="form-input" type="number" placeholder={cartonEntry ? 'ctn' : targetForm.metric === 'revenue' ? 'TZS' : 'pcs'} value={a.value}
                          onChange={e => setAllocDrafts(d => d.map((x, xi) => xi === ai ? { ...x, value: e.target.value } : x))}
                          style={{ width: 90, fontSize: 12, padding: '5px 8px', textAlign: 'right', fontFamily: 'var(--mono)' }} />
                        <button onClick={() => setAllocDrafts(d => d.filter((_, xi) => xi !== ai))}
                          style={{ background: 'none', border: 'none', color: 'var(--red)', cursor: 'pointer', fontSize: 16 }}>×</button>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {salespeople.map(s => {
                          const on = a.employee_ids.includes(s.id)
                          return (
                            <button key={s.id}
                              onClick={() => setAllocDrafts(d => d.map((x, xi) => xi === ai
                                ? { ...x, employee_ids: on ? x.employee_ids.filter(id => id !== s.id) : [...x.employee_ids, s.id] }
                                : x))}
                              style={{ fontSize: 10, padding: '3px 8px', borderRadius: 12, cursor: 'pointer',
                                background: on ? 'var(--accent)' : 'var(--surface3)', color: on ? '#fff' : 'var(--text3)',
                                border: '1px solid ' + (on ? 'var(--accent)' : 'var(--border)') }}>
                              {s.full_name}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                  {allocDrafts.length > 0 && (() => {
                    const allocated = allocDrafts.reduce((s, a) => s + toPieces(a.value), 0)
                    const parent = toPieces(targetForm.target_value)
                    const diff = parent - allocated
                    return (
                      <div style={{ marginTop: 10, fontSize: 11, fontFamily: 'var(--mono)', color: diff < 0 ? 'var(--yellow)' : 'var(--text3)' }}>
                        Allocated: {allocated.toLocaleString()} of {parent.toLocaleString() || '—'}
                        {diff > 0 && ` · ${diff.toLocaleString()} unallocated`}
                        {diff < 0 && ` · over-allocated by ${(-diff).toLocaleString()} (allowed, but check)`}
                      </div>
                    )
                  })()}
                </div>
              </div>

              <div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>
                  Target Value ({targetForm.metric === 'revenue' ? 'TZS' : cartonEntry ? 'cartons' : 'units'}) *
                  {targetForm.metric === 'units' && targetProdUpc >= 2 && (
                    <button onClick={() => {
                        // Converting the unit converts every value already typed,
                        // so 4800 pcs becomes 200 ctn rather than being reread as
                        // 200 cartons of cartons.
                        const to = targetUnit === 'pcs' ? 'ctn' : 'pcs'
                        const conv = (v: string) => {
                          const n = parseFloat(v)
                          if (!n) return v
                          return to === 'ctn' ? String(n / targetProdUpc) : String(Math.round(n * targetProdUpc))
                        }
                        setTargetForm(f => ({ ...f, target_value: conv(f.target_value) }))
                        setAllocDrafts(d => d.map(a => ({ ...a, value: conv(a.value) })))
                        setTargetUnit(to)
                      }}
                      style={{ marginLeft: 8, fontSize: 9, padding: '1px 6px', borderRadius: 4, background: 'var(--surface3)', border: '1px solid var(--border)', color: 'var(--accent)', cursor: 'pointer', fontFamily: 'var(--mono)' }}>
                      {targetUnit === 'ctn' ? 'CTN' : 'PCS'}
                    </button>
                  )}
                </div>
                <input className="form-input" type="number" placeholder={targetForm.metric === 'revenue' ? 'e.g. 50000000' : cartonEntry ? 'e.g. 200' : 'e.g. 4800'} value={targetForm.target_value} onChange={e => setTargetForm(f => ({ ...f, target_value: e.target.value }))} />
                {cartonEntry && parseFloat(targetForm.target_value) > 0 && (
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 3 }}>= {toPieces(targetForm.target_value).toLocaleString()} pieces</div>
                )}
                {targetForm.target_value && targetForm.metric === 'revenue' && (
                  <div style={{ fontSize: 11, color: 'var(--accent)', marginTop: 4, fontFamily: 'var(--mono)' }}>
                    = {tzs(parseFloat(targetForm.target_value) || 0)}
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Product (optional)</div>
                  <select className="form-input" value={targetForm.product_id} onChange={e => setTargetForm(f => ({ ...f, product_id: e.target.value, category: '' }))}>
                    <option value="">All Products</option>
                    {products.map(p => <option key={p.id} value={p.id}>{p.name} ({p.sku})</option>)}
                  </select>
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Category (optional)</div>
                  <CategoryFilter value={targetForm.category || 'all'} onChange={v => setTargetForm(f => ({ ...f, category: v === 'all' ? '' : v, product_id: '' }))} style={{ width: '100%' }} />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Start Date</div>
                  <input type="date" className="form-input" value={targetForm.start_date} onChange={e => {
                    const sd = e.target.value
                    setTargetForm(f => ({ ...f, start_date: sd, end_date: autoEndDate(sd, f.period_type) }))
                  }} />
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>End Date</div>
                  <input type="date" className="form-input" value={targetForm.end_date || autoEndDate(targetForm.start_date, targetForm.period_type)} onChange={e => setTargetForm(f => ({ ...f, end_date: e.target.value }))} />
                </div>
              </div>

              <div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 6 }}>Notes (optional)</div>
                <textarea className="form-input" style={{ height: 60, resize: 'vertical' }} placeholder="Internal notes..." value={targetForm.notes} onChange={e => setTargetForm(f => ({ ...f, notes: e.target.value }))} />
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10, marginTop: 20, justifyContent: 'flex-end' }}>
              <button className="btn btn-ghost" onClick={() => { setShowTargetForm(false); resetTargetForm() }}>Cancel</button>
              <button className="btn btn-primary" onClick={saveTarget}>{editingTarget ? 'Update Target' : 'Create Target'}</button>
            </div>
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════
          CUSTOMER LEDGER DRAWER
         ═══════════════════════════════════════════════════ */}
      {selectedCustomer && (() => {
        const c = selectedCustomer
        const isWalkIn = c.customerId.startsWith('__walkin_')
        // Compute running balance (oldest → newest)
        const ordered = customerLedger.slice().reverse()
        let running = 0
        const withBalance = ordered.map(e => {
          const isDebit = e.document_type === 'invoice' || e.document_type === 'cash_sale' || e.document_type === 'debit_note'
          const signed = isDebit ? (e.amount || 0) : -(e.amount || 0)
          running += signed
          return { ...e, running_balance: running }
        }).reverse()

        const totalInvoiced = customerLedger.filter(e => e.document_type === 'invoice' || e.document_type === 'cash_sale').reduce((s, e) => s + (e.amount || 0), 0)
        const totalPaid = customerLedger.filter(e => e.document_type === 'payment' || e.document_type === 'receipt').reduce((s, e) => s + (e.amount || 0), 0)
        const totalOpen = customerLedger.filter(e => e.is_open).reduce((s, e) => s + (e.remaining_amount || 0), 0)
        const today = new Date()

        return (
          <>
            {/* Backdrop */}
            <div onClick={closeCustomerLedger} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 998, animation: 'fadeIn .15s ease' }} />
            {/* Drawer */}
            <div style={{ position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(920px, 95vw)', background: 'var(--bg)', zIndex: 999, boxShadow: '-8px 0 32px rgba(0,0,0,0.25)', display: 'flex', flexDirection: 'column', animation: 'slideInRight .25s ease' }}>
              {/* Drawer header */}
              <div style={{ padding: '18px 24px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexShrink: 0 }}>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
                    <div style={{ width: 36, height: 36, borderRadius: 10, background: 'rgba(133,194,190,.15)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <svg width="18" height="18" fill="none" stroke="var(--accent)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
                    </div>
                    <div>
                      <div style={{ fontFamily: 'var(--display)', fontSize: 18, fontWeight: 800 }}>{c.name}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                        {c.whatsapp || '—'} · <span className="pill pill-gray" style={{ fontSize: 9 }}>{c.segment}</span>
                        {c.txCount > 1 && <span style={{ color: 'var(--green)', marginLeft: 8, fontWeight: 600 }}>● REPEAT</span>}
                        {isWalkIn && <span style={{ color: 'var(--text3)', marginLeft: 8 }}>Walk-in contact</span>}
                      </div>
                    </div>
                  </div>
                </div>
                <button onClick={closeCustomerLedger} className="btn btn-ghost btn-sm" style={{ padding: '6px 10px' }}>
                  <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
              </div>

              {/* KPI strip — period summary */}
              <div style={{ padding: '16px 24px', borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 10 }}>Period summary · {fromDate} to {toDate}</div>
                <div className="mobile-metric-grid" style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 10 }}>
                  <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 10 }}>
                    <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 4 }}>Transactions</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700 }}>{c.txCount}</div>
                  </div>
                  <div style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 10 }}>
                    <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 4 }}>Units Sold</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700 }}>{c.unitsSold.toLocaleString()}</div>
                  </div>
                  <div style={{ background: 'var(--surface)', border: '1px solid rgba(0,229,160,.2)', borderRadius: 'var(--r)', padding: 10 }}>
                    <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 4 }}>Cash</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 14, fontWeight: 700, color: 'var(--green)' }}>{tzs(c.cashRevenue)}</div>
                  </div>
                  <div style={{ background: 'var(--surface)', border: '1px solid rgba(38,100,235,.2)', borderRadius: 'var(--r)', padding: 10 }}>
                    <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 4 }}>Credit</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 14, fontWeight: 700, color: 'var(--blue)' }}>{tzs(c.creditRevenue)}</div>
                  </div>
                  <div style={{ background: 'var(--surface)', border: '1px solid rgba(255,211,42,.2)', borderRadius: 'var(--r)', padding: 10 }}>
                    <div style={{ fontSize: 9, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', marginBottom: 4 }}>Revenue</div>
                    <div style={{ fontFamily: 'var(--mono)', fontSize: 14, fontWeight: 700, color: 'var(--yellow)' }}>{tzs(c.revenue)}</div>
                  </div>
                </div>
                {/* Lifetime stats */}
                {!isWalkIn && !ledgerLoading && customerLedger.length > 0 && (
                  <div style={{ marginTop: 10, display: 'flex', gap: 16, fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', paddingTop: 10, borderTop: '1px dashed var(--border)' }}>
                    <span>LIFETIME: <span style={{ color: 'var(--text)', fontWeight: 600 }}>{customerLedger.length}</span> entries</span>
                    <span>Invoiced: <span style={{ color: 'var(--text)', fontWeight: 600 }}>{tzs(totalInvoiced)}</span></span>
                    <span>Paid: <span style={{ color: 'var(--green)', fontWeight: 600 }}>{tzs(totalPaid)}</span></span>
                    <span style={{ marginLeft: 'auto' }}>Outstanding: <span style={{ color: totalOpen > 0 ? 'var(--red)' : 'var(--green)', fontWeight: 700 }}>{tzs(totalOpen)}</span></span>
                  </div>
                )}
              </div>

              {/* Ledger body */}
              <div style={{ flex: 1, overflowY: 'auto', padding: '16px 24px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                  <div>
                    <div style={{ fontFamily: 'var(--display)', fontSize: 14, fontWeight: 700 }}>Customer Ledger</div>
                    <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>Credit sales, payments &amp; cash purchases · sorted newest first</div>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>
                    {ledgerLoading ? 'Loading…' : isWalkIn ? 'No ledger for walk-in contacts' : `${customerLedger.length} entries`}
                  </div>
                </div>

                {isWalkIn ? (
                  <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)', background: 'var(--surface)', border: '1px dashed var(--border)', borderRadius: 'var(--r)' }}>
                    <div style={{ fontSize: 13, marginBottom: 6 }}>Walk-in contacts don't have a ledger</div>
                    <div style={{ fontSize: 11 }}>Only registered customers have accounting entries tracked in the ledger</div>
                  </div>
                ) : ledgerLoading ? (
                  <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>Loading ledger…</div>
                ) : customerLedger.length === 0 ? (
                  <div style={{ textAlign: 'center', padding: '40px 0', color: 'var(--text3)' }}>No ledger entries for this customer.</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Date</th>
                          <th>Type</th>
                          <th>Document</th>
                          <th>Description</th>
                          <th className="td-right">Debit</th>
                          <th className="td-right">Credit</th>
                          <th className="td-right">Balance</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {withBalance.map((e, i) => {
                          const isDebit = e.document_type === 'invoice' || e.document_type === 'cash_sale' || e.document_type === 'debit_note'
                          const isPaymentLike = e.document_type === 'payment' || e.document_type === 'receipt' || e.document_type === 'credit_note'
                          const overdue = e.is_open && e.due_date && new Date(e.due_date) < today
                          const daysOverdue = overdue ? Math.floor((today.getTime() - new Date(e.due_date).getTime()) / 86400000) : 0
                          const docLabel = e.document_type?.replace('_', ' ').replace(/\b\w/g, l => l.toUpperCase())
                          const clickable = !!onEdit && e.document_type === 'cash_sale'
                          const onEditCash = () => { if (onEdit && e.source_voucher_id) { onEdit('cash-sale', e.source_voucher_id); closeCustomerLedger() } }
                          const onEditInvoice = () => { if (onEdit && e.source_voucher_id) { onEdit('sales-invoice', e.source_voucher_id); closeCustomerLedger() } }
                          return (
                            <tr key={e.id || i}>
                              <td className="td-mono" style={{ fontSize: 11, color: 'var(--text3)' }}>{e.posting_date}</td>
                              <td>
                                <span className={`pill ${e.document_type === 'invoice' ? 'pill-amber' : e.document_type === 'payment' || e.document_type === 'receipt' ? 'pill-green' : e.document_type === 'cash_sale' ? 'pill-blue' : e.document_type === 'credit_note' ? 'pill-red' : 'pill-gray'}`} style={{ fontSize: 9 }}>
                                  {docLabel}
                                </span>
                              </td>
                              <td className="td-mono td-amber" onClick={clickable ? onEditCash : (e.document_type === 'invoice' && onEdit ? onEditInvoice : undefined)} style={{ cursor: (clickable || (e.document_type === 'invoice' && onEdit)) ? 'pointer' : 'default', textDecoration: (clickable || (e.document_type === 'invoice' && onEdit)) ? 'underline' : 'none' }}>{e.document_ref}</td>
                              <td style={{ fontSize: 11 }}>{e.description || '—'}</td>
                              <td className="td-right td-mono" style={{ color: isDebit ? 'var(--red)' : 'var(--text3)' }}>{isDebit ? (e.amount || 0).toLocaleString() : '—'}</td>
                              <td className="td-right td-mono" style={{ color: isPaymentLike ? 'var(--green)' : 'var(--text3)' }}>{isPaymentLike ? (e.amount || 0).toLocaleString() : '—'}</td>
                              <td className="td-right td-mono" style={{ fontWeight: 700, color: (e.running_balance || 0) > 0 ? 'var(--red)' : (e.running_balance || 0) < 0 ? 'var(--green)' : 'var(--text)' }}>{Math.abs(e.running_balance || 0).toLocaleString()}{(e.running_balance || 0) < 0 ? ' Cr' : ''}</td>
                              <td>
                                {e.is_open ? (
                                  <span className={`pill ${overdue ? (daysOverdue > 30 ? 'pill-red' : 'pill-yellow') : 'pill-amber'}`} style={{ fontSize: 9 }}>
                                    {overdue ? `Overdue ${daysOverdue}d` : `Open · ${(e.remaining_amount || 0).toLocaleString()}`}
                                  </span>
                                ) : (
                                  <span className="pill pill-green" style={{ fontSize: 9 }}>Settled</span>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                      <tfoot>
                        <tr style={{ background: 'var(--surface2)', fontWeight: 700 }}>
                          <td colSpan={4} className="td-bold" style={{ padding: '10px 14px' }}>LIFETIME TOTALS</td>
                          <td className="td-right td-mono" style={{ color: 'var(--red)' }}>{totalInvoiced.toLocaleString()}</td>
                          <td className="td-right td-mono" style={{ color: 'var(--green)' }}>{totalPaid.toLocaleString()}</td>
                          <td className="td-right td-mono" style={{ color: totalOpen > 0 ? 'var(--red)' : 'var(--green)' }}>{totalOpen.toLocaleString()}</td>
                          <td></td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                )}
              </div>

              {/* Drawer footer actions */}
              {!isWalkIn && customerLedger.length > 0 && (
                <div style={{ padding: '12px 24px', borderTop: '1px solid var(--border)', background: 'var(--surface)', display: 'flex', gap: 10, justifyContent: 'space-between', alignItems: 'center', flexShrink: 0 }}>
                  <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>
                    Current balance: <span style={{ color: totalOpen > 0 ? 'var(--red)' : 'var(--green)', fontWeight: 700, fontSize: 13 }}>{tzs(totalOpen)}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {c.whatsapp && (
                      <a href={`https://wa.me/${c.whatsapp.replace(/[^0-9]/g, '')}`} target="_blank" rel="noreferrer" className="btn btn-ghost btn-sm" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
                        Message
                      </a>
                    )}
                    <button onClick={closeCustomerLedger} className="btn btn-primary btn-sm">Close</button>
                  </div>
                </div>
              )}
            </div>
            <style>{`
              @keyframes slideInRight { from { transform: translateX(100%); } to { transform: translateX(0); } }
              @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
            `}</style>
          </>
        )
      })()}

      {toast && <Toast message={toast.msg} type={toast.type} onClose={() => setToast(null)} />}
    </div>
  )
}
