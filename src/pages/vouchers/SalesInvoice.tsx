import { useState, useEffect, useId, useMemo, useRef, lazy, Suspense } from 'react'
import { SERVICE_LINES_SELECT, addServiceLines } from '../../lib/serviceLines'
import { useSalespeople } from '../../lib/useSalespeople'
import { salespersonCodeFor } from '../../lib/salespersonCode'
import { invoiceFileName } from '../../lib/invoiceFileName'
import { cartonsToPieces, fmtCartonHint } from '../../lib/uom'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import Toast from '../../components/Toast'
import DraftBanner from '../../components/DraftBanner'
import { nextRef } from '../../lib/refs'
import { today, tzs, getPostedBy, localIso } from '../../lib/utils'
import { useVoucherDraft } from '../../lib/useVoucherDraft'
import type { Page } from '../../lib/types'
import { MalkiaInvoice } from '../InvoiceTemplate'
import { sendWhatsAppInvoicePdf } from '../../lib/wa'
import { useCategories } from '../../lib/useCategories'
import { useUserLocation } from '../../lib/useUserLocation'
import { useAuth } from '../../lib/useAuth'
import { useSettings } from '../../lib/settingsLoader'
import { printHtmlDocument } from '../../lib/printDocument'
import { useInvoicePrints, stampedInvoiceHtml, stampForImage, printSummary } from '../../lib/invoicePrints'
import './SalesInvoice.css'
import { useIsMobile } from '../../lib/useIsMobile'
import { creditDaysOf, invoiceDueDate } from '../../lib/dueDate'
import { rememberToast } from '../../lib/postedNotice'

// Loaded only when someone opens them from the invoice.
const CustomerStatementPeek = lazy(() => import('../CustomerStatement'))
const CustomersPeek = lazy(() => import('../Customers'))

interface Props {
  onNav: (p: Page) => void
  // When set, the page loads this voucher in read-only view/reprint mode.
  // Used when coming from Sales Day Book or Invoices List.
  editVoucherId?: string
  // Callback to clear the edit ID in App state when the user closes
  // the view modal. Prevents the same invoice from re-opening on next nav.
  onClearEdit?: () => void
}

interface DBCustomer {
  id: string; name: string; company: string; contact_person: string
  whatsapp: string; balance: number; credit_limit: number
  payment_terms: string; customer_number: string
  credit_days?: number | null; credit_tier?: string | null
  tin_number?: string
  assigned_salesperson_id?: string | null
}

interface DBProduct {
  id: string; sku: string; name: string; category: string
  cost_price: number; selling_price: number; wholesale_price: number; qty_on_hand: number
  units_per_carton?: number | null
  // A service (e.g. Delivery) shown in the same picker. It is not stock: no
  // stock check, no price ceiling, and it posts to its own account.
  isService?: boolean
  passThrough?: boolean   // money that is not sales income (Delivery float)
}

// Services live in their own table. In the form their id carries this prefix
// so a line is always told apart from a product line.
const SVC = 'svc:'
const isSvcId = (id: string) => !!id && id.startsWith(SVC)

// Wholesale invoices price at the product's wholesale_price (set on the
// Pricing page) and may never exceed it. Discounts below it are fine.
// Products with no wholesale price set fall back to retail selling_price
// as both default and ceiling, and the UI flags them so they get fixed.
const hasWholesale = (p: DBProduct) => (Number(p.wholesale_price) || 0) > 0
const priceCap = (p: DBProduct) => p.isService ? Infinity : hasWholesale(p) ? Number(p.wholesale_price) : (Number(p.selling_price) || 0)

interface InvLine {
  // qty is ALWAYS pieces — the item ledger, stock checks and posting all
  // consume it unchanged. entryUnit only changes what the qty INPUT shows.
  productId: string; name: string; qty: number
  price: number; discount: number; amount: number
  // How to interpret `discount`: 'percent' means 0-100 %, 'absolute' means TZS
  // off per line (before qty). Defaults to 'percent' for backward compat.
  discountMode?: 'percent' | 'absolute'
  entryUnit?: 'pcs' | 'ctn'
}

const TERMS = ['COD', 'NET7', 'NET14', 'NET30', 'NET45', 'NET60', 'NET90']

// Derive the payment method from a Cash & Bank account code/name.
// Mirrors the logic in CashReceipt — single source of truth for "what kind
// of money is this?" so the journal narrative and voucher.payment_method
// stay consistent across the system.
// Name-first detection — the account name is the source of truth.
// Code-prefix is only a fallback when the name is generic. See
// CustomerReceiptBatchInner.tsx for the matching helper.
const deriveMethod = (code: string, name: string): string => {
  const n = (name || '').toLowerCase()
  const c = (code || '').trim()

  if (n.includes('mpesa') || n.includes('m-pesa')) return 'mpesa'
  if (n.includes('mixx') || n.includes('tigo'))    return 'mixx'
  if (n.includes('airtel'))                        return 'airtel'
  if (n.includes('halopesa') || n.includes('halo pesa')) return 'mpesa'
  const banks = ['nmb', 'crdb', 'nbc', 'stanbic', 'absa', 'dtb', 'exim', 'access', 'i&m', 'kcb', 'azania', 'amana', 'equity', 'tcb', 'mkombozi', 'tib', 'twiga', 'ecobank', 'bank']
  if (banks.some(b => n.includes(b))) return 'rtgs'
  if (n.includes('cash') || n.includes('till') || n.includes('petty')) return 'cash'

  if (c.startsWith('101') || c === '1040') return 'cash'
  if (c.startsWith('103')) return 'rtgs'
  return 'cash'
}

// Small section-header used above each step in the new SI layout. Provides
// a visual progress cue (numbered circle) + title + optional helper text.
function StepHeader({ title, helper }: { num?: number; title: string; helper?: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ width: 3, height: 15, borderRadius: 2, background: 'var(--accent)', flexShrink: 0 }} />
        <div style={{ fontFamily: 'var(--display)', fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>{title}</div>
      </div>
      {helper && <div className="si-step-helper" style={{ fontSize: 11, color: 'var(--text3)', marginTop: 3, marginLeft: 11 }}>{helper}</div>}
    </div>
  )
}

export default function SalesInvoice({ onNav, editVoucherId, onClearEdit }: Props) {
  const userLoc = useUserLocation()
  // Phone screens get shorter hint text so it is not cut off mid-word.
  const isMobile = useIsMobile()
  const { user, isSuperAdmin, can } = useAuth()
  // The picked customer's statement or card, shown as a layer over the invoice
  // so the invoice being written is not lost by leaving the page. Each button
  // appears only for staff who can already open that screen from the menu.
  const [peek, setPeekRaw] = useState<null | 'statement' | 'card'>(null)
  // Which customer's card the layer is showing. Starts as the picked customer;
  // "Back to Customers" inside the layer clears it, which shows the whole list.
  const [peekLedgerId, setPeekLedgerId] = useState<string | null>(null)
  const setPeek = (p: null | 'statement' | 'card') => { if (p === 'card') setPeekLedgerId(selectedCust?.id ?? null); setPeekRaw(p) }
  const canPeekStatement = isSuperAdmin() || can('accounting.view')
  const canPeekCard = isSuperAdmin() || can('customers.view')
  const peekNav = (p: Page) => {
    if (p === 'customers') { setPeek(null); return }
    if (window.confirm('This leaves the invoice you are working on. Continue?')) { setPeek(null); onNav(p) }
  }
  // Registering a wholesale customer is manager-only (super admin or
  // 'customers.create'). Non-managers are told to ask a manager instead.
  const canManageCustomers = isSuperAdmin() || can('customers.create')
  const { settings } = useSettings()
  const vatEnabled = settings.tax?.vat_enabled ?? false
  const vatRate = settings.tax?.default_vat_rate ?? 18
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success' | 'error'>('success')
  const [posting, setPosting] = useState(false)
  const [showInvoice, setShowInvoice] = useState(false)
  const [lastInvoice, setLastInvoice] = useState<any>(null)
  // Print history of the invoice on screen: a reprint is stamped as a copy and recorded.
  const prints = useInvoicePrints(lastInvoice?.ref)
  const [invoiceSettings, setInvoiceSettings] = useState<any>(null)
  const [sending, setSending] = useState(false)
  const [waSent, setWaSent] = useState(false)
  const [products, setProducts] = useState<DBProduct[]>([])
  const [services, setServices] = useState<DBProduct[]>([])
  // Everything that can go on a line: stock products first, then services.
  const pickItems = useMemo(() => [...products, ...services], [products, services])
  const [filterCat, setFilterCat] = useState('all')
  const { groups, catsByGroup } = useCategories()
  const [allCustomers, setAllCustomers] = useState<DBCustomer[] | null>(null)
  const [customerSkipped, setCustomerSkipped] = useState(false)
  const customerNoticeId = useId()
  // Cash/M-Pesa/Bank accounts for the optional "Payment received at issue"
  // block. Loaded once on mount; same source as Cash Receipt's deposit picker.
  const [cashAccounts, setCashAccounts] = useState<{ id: string; code: string; name: string }[]>([])
  const [selectedCust, setSelectedCust] = useState<DBCustomer | null>(null)
  const [pastDueWarn, setPastDueWarn] = useState('')
  const [showDrop, setShowDrop] = useState(false)
  const [locations, setLocations] = useState<{id:string;code:string;name:string}[]>([])
  const [locationCode, setLocationCode] = useState('1001')
  const [invSettings, setInvSettings] = useState<any>(null)
  // Salesperson = an HRM employee (required to post; may differ from logger).
  const { salespeople, label: spLabel } = useSalespeople()
  const [salespersonId, setSalespersonId] = useState('')
  // When the chosen customer has assigned_salesperson_id, the picker locks.
  const [spLocked, setSpLocked] = useState(false)
  // Per-line search query for the inline searchable product picker. Keyed
  // by line index. `null` = picker closed, string = picker open with query.
  const [productSearch, setProductSearch] = useState<Record<number, string | null>>({})
  const [lines, setLines] = useState<InvLine[]>([{ productId: '', name: '', qty: 1, price: 0, discount: 0, amount: 0, discountMode: 'percent' }])
  // Progressive disclosure: keep the default form short. Advanced terms and the
  // optional "payment at issue" block stay collapsed until the user opts in.
  const [showMore, setShowMore] = useState(false)
  const [payingNow, setPayingNow] = useState(false)
  const [form, setForm] = useState({
    requestId: crypto.randomUUID(), date: today(), dueDate: '', ref: '',
    customer: '', wa: '', paymentTerms: 'NET30', notes: '', salesperson: '',
    poRef: '',                // Customer's PO number (B2B)
    deliveryAddress: '',      // Cargo / delivery details for the dispatcher (bus, destination, drop point)
    deliveryPhone: '',        // Who to call about the delivery; starts as the customer's number
    dueManual: '',            // '1' once someone types a due date by hand; then it is left alone
    // ── Optional advance payment captured at issue time ────────────────
    // For wholesale customers who pay (fully or partially) in cash at the
    // moment of invoicing — they still get a proper Sales Invoice (their
    // ledger and AR aging show it) but we capture the receipt in the same
    // post so the books stay tight. Different from Cash Sale, which is
    // reserved for retail walk-ins (CASH001 etc.).
    paidNow: '',              // TZS string; 0 / empty = no advance payment
    paidDepositAccountId: '', // cash/bank account to debit
    paidTransactionId: '',    // M-Pesa code / cheque no / TT ref (optional)
    holdForApproval: false,   // "paid in advance" — hold dispatch until CEO/admin confirms funds
  })
  const dropRef = useRef<HTMLDivElement>(null)
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  // Due date = invoice date + the customer's credit days (see dueDate.ts).
  // Recomputed whenever the customer, their credit days or the invoice date
  // changes, including after a draft is restored, so a stale date cannot be
  // posted. A date typed by hand under More options is respected until the
  // customer changes.
  useEffect(() => {
    if (editVoucherId || !selectedCust || form.dueManual) return
    const next = invoiceDueDate(form.date, creditDaysOf(selectedCust))
    if (next !== form.dueDate) setForm(f => ({ ...f, dueDate: next }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCust?.id, selectedCust?.credit_days, selectedCust?.payment_terms, form.date, form.dueManual, form.dueDate, editVoucherId])

  // If a restored draft or an edited invoice already carries an advance amount,
  // reveal the payment-at-issue block so the value is never hidden from view.
  useEffect(() => {
    if (parseFloat(form.paidNow || '0') > 0) setPayingNow(true)
  }, [form.paidNow])

  // ─── Draft persistence ──────────────────────────────────────────────────
  // Snapshot of everything the user typed, so we can restore it after a
  // navigation accident or refresh. Disabled in view mode — we don't want
  // to draft while someone is just reprinting an existing invoice.
  type DraftSnapshot = {
    form: typeof form
    lines: InvLine[]
    selectedCust: DBCustomer | null
    locationCode: string
    salespersonId?: string
  }
  const {
    availableDraft, draftAgeMs,
    saveDraft, clearDraft, acknowledgeResume, discardDraft,
  } = useVoucherDraft<DraftSnapshot>('sales-invoice', !!editVoucherId)

  const resumeDraft = async () => {
    if (!availableDraft) return
    // Apply each slice back into its respective state
    // A draft saved before the delivery phone existed has no such field; give
    // it the customer's number so the form never holds an undefined value.
    setForm({ ...availableDraft.form, requestId: availableDraft.form.requestId || crypto.randomUUID(),
      deliveryPhone: availableDraft.form.deliveryPhone ?? availableDraft.selectedCust?.whatsapp ?? '',
      dueManual: availableDraft.form.dueManual ?? '' })
    setLines(availableDraft.lines)
    setSelectedCust(availableDraft.selectedCust)
    setLocationCode(availableDraft.locationCode)
    // Salesperson comes back too (old drafts predate the field: fall back to
    // empty, same as before). Then the customer lock is RE-DERIVED from the
    // customers table as it is NOW, not from the draft snapshot: assignments
    // can change while a draft sits, and a stale snapshot must never weaken
    // the lock. This was the hole where a resumed draft showed an empty,
    // editable salesperson for a locked customer and the post then hit the
    // enforce_sales_salesperson trigger error.
    setSalespersonId(availableDraft.salespersonId || '')
    setSpLocked(false)
    const cid = availableDraft.selectedCust?.id
    if (cid) {
      const { data: fresh } = await supabase.from('customers').select('*').eq('id', cid).single()
      const c = (fresh as DBCustomer | null) || availableDraft.selectedCust
      if (fresh) setSelectedCust(fresh as DBCustomer)
      if (c?.assigned_salesperson_id) {
        setSalespersonId(c.assigned_salesperson_id)
        setSpLocked(true)
      }
    }
    acknowledgeResume()
  }

  useEffect(() => {
    loadProducts(); loadSettings(); loadAllCustomers(); loadCashAccounts()
    supabase.from('stock_locations').select('id,code,name').eq('is_active', true).order('code')
      .then(({ data }) => {
        if (data) {
          setLocations(data)
          // Prefer the user's locked location if available; otherwise first.
          const initial = userLoc.defaultLocationCode && data.find((l: any) => l.code === userLoc.defaultLocationCode)
            ? userLoc.defaultLocationCode
            : (data[0]?.code ?? '')
          if (initial) setLocationCode(initial)
        }
      })
    const close = (e: MouseEvent) => {
      if (dropRef.current && !dropRef.current.contains(e.target as Node)) setShowDrop(false)
    }
    document.addEventListener('mousedown', close)

    // View mode: load existing invoice for reprint. Otherwise: fresh form.
    if (editVoucherId) {
      loadExistingInvoice(editVoucherId)
    } else {
      loadNextRef()
    }

    return () => document.removeEventListener('mousedown', close)
  }, [editVoucherId])


  // Default invoicing location (set in Inventory Settings). When present and
  // valid, the location is fixed and the picker is read-only.
  const invoiceLocCode: string | undefined = invSettings?.invoice_location_code
  const invoiceLocLocked = !!(invoiceLocCode && locations.some(l => l.code === invoiceLocCode))

  // File base for downloads/prints: customer name first, then invoice ref.
  const invoiceFileBase = () =>
    invoiceFileName(lastInvoice?.customers?.company || lastInvoice?.customers?.name, lastInvoice?.ref)

  // Default the salesperson to the logged-in user (not a hardcoded name).
  // Only fills when empty, so editing/reprint and manual choices are kept.
  useEffect(() => {
    if (user?.full_name && !form.salesperson) {
      setForm(f => (f.salesperson ? f : { ...f, salesperson: user.full_name }))
    }
  }, [user, form.salesperson])

  // Default invoicing location: if an admin has set one in Inventory Settings,
  // every sales invoice deducts stock from THAT location. We force it here once
  // settings + locations are loaded, instead of letting the user pick freely.
  useEffect(() => {
    const code = invSettings?.invoice_location_code
    if (code && locations.some(l => l.code === code)) {
      setLocationCode(code)
    }
  }, [invSettings, locations])

  // Auto-save draft on any meaningful form change. Hook debounces internally
  // so this is cheap — effectively one localStorage write per ~0.5s of typing.
  useEffect(() => {
    if (editVoucherId) return    // view mode: never draft
    // Skip while form is still initializing (no ref yet)
    if (!form.ref) return
    // Skip if the form looks truly empty (only the default single blank line,
    // no customer, no meaningful input). Avoids creating a "draft" for a
    // page the user just opened and never touched.
    const hasAnything =
      !!selectedCust ||
      form.customer.trim().length > 0 ||
      form.notes.trim().length > 0 ||
      form.deliveryAddress.trim().length > 0 ||
      lines.some(l => l.productId || l.qty !== 1 || l.price > 0)
    if (!hasAnything) return
    saveDraft({ form, lines, selectedCust, locationCode, salespersonId })
  }, [form, lines, selectedCust, locationCode, salespersonId, editVoucherId, saveDraft])

  // Ctrl+Enter (or Cmd+Enter on Mac) posts the invoice from anywhere on the
  // page. Escape closes the product-search dropdowns if any are open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        // Only fire when we're on this page — if a modal is open (showInvoice),
        // leave that in charge of its own key handling.
        if (showInvoice) return
        e.preventDefault()
        post()
      }
      if (e.key === 'Escape') {
        setProductSearch({})
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCust, lines, form, showInvoice])

  // Load a previously posted sales invoice into the preview modal for
  // reprint. Does NOT populate the form — posted invoices are read-only
  // by design (edit them by issuing a Credit Note then a new Invoice).
  const loadExistingInvoice = async (voucherId: string) => {
    const { data: voucher, error } = await supabase
      .from('vouchers')
      .select(`
        *,
        customers (id, name, company, contact_person, whatsapp, address, balance, credit_limit, credit_days, payment_terms, customer_number, tin_number),
        voucher_lines (id, product_id, qty, unit_price, unit_cost, total, products (id, sku, name, category)),
        ${SERVICE_LINES_SELECT}
      `)
      .eq('id', voucherId)
      .single()

    addServiceLines(voucher)   // services (e.g. Delivery) print after the products
    if (error || !voucher) {
      console.error('[sales-invoice] view-mode load failed:', error?.message, error?.details)
      showToast(`Failed to load invoice${error?.message ? ': ' + error.message : ''}`, 'error')
      return
    }

    // Pull live figures: the ledger remaining_amount for THIS invoice and
    // the customer's current balance. This lets the template show the
    // account state "as of today" instead of frozen at posting time.
    const { data: ledger } = await supabase
      .from('customer_ledger_entries')
      .select('remaining_amount, is_open')
      .eq('document_ref', voucher.ref)
      .eq('document_type', 'invoice')
      .maybeSingle()

    const enriched = {
      ...voucher,
      _viewMode: true,
      _invoiceRemaining: ledger?.remaining_amount ?? voucher.total_amount,
      _invoicePaid: (voucher.total_amount || 0) - (ledger?.remaining_amount ?? voucher.total_amount),
      _statementDate: localIso(new Date()),
    }

    setLastInvoice(enriched)
    setShowInvoice(true)
  }

  const loadSettings = () => {
    supabase.from('system_settings').select('value').eq('key', 'invoice_template').single()
      .then(({ data }) => { if (data?.value) try { setInvoiceSettings(JSON.parse(data.value)) } catch {} })
    supabase.from('system_settings').select('value').eq('key', 'inventory_settings').single()
      .then(({ data }) => { if (data?.value) try { setInvSettings(JSON.parse(data.value)) } catch {} })
  }

  const loadProducts = () => {
    supabase.from('products').select('id, sku, name, category, cost_price, selling_price, wholesale_price, qty_on_hand, units_per_carton')
      .eq('is_active', true).order('name').then(({ data }) => { if (data) setProducts(data) })
    supabase.from('service_items').select('id, code, name, default_price, accounts(type)')
      .eq('is_active', true).order('name').then(({ data }) => {
        if (data) setServices((data as any[]).map(sv => ({
          id: SVC + sv.id, sku: sv.code, name: sv.name, category: 'Service',
          cost_price: 0, selling_price: Number(sv.default_price) || 0, wholesale_price: 0,
          qty_on_hand: 0, units_per_carton: null, isService: true,
          passThrough: (sv.accounts?.type || '') !== 'revenue',
        })))
      })
  }

  // Pull the full list of active wholesale contacts once on mount. This
  // lets the user browse without typing, and filter instantly client-side
  // as they type (faster than a round-trip on every keystroke). We
  // accept both the canonical 'wholesale' label and legacy 'debtor' rows,
  // and we exclude soft-hidden contacts (kept in reports but not pickers).
  const loadAllCustomers = () => {
    supabase.from('customers')
      .select('*')
      .in('customer_type', ['wholesale', 'debtor'])
      .eq('is_active', true)
      .eq('is_hidden', false)
      .eq('approval_status', 'approved')   // not yet approved by the super admin = not usable
      .order('name')
      .then(({ data }) => { if (data) setAllCustomers(data) })
  }

  // Pull active Cash & Bank accounts for the optional "Payment received at
  // issue" picker. Filtered to category='Cash & Bank' so we don't show
  // revenue/expense accounts in the deposit dropdown.
  const loadCashAccounts = () => {
    supabase.from('accounts')
      .select('id, code, name, category')
      .eq('is_active', true)
      .eq('category', 'Cash & Bank')
      .order('code')
      .then(({ data }) => { if (data) setCashAccounts(data) })
  }

  const loadNextRef = async () => {
    const ref = await nextRef('sales_invoice')
    setForm(f => ({ ...f, ref }))
  }

  const customerQuery = form.customer.trim().toLowerCase()
  const custResults = useMemo(() => (allCustomers ?? []).filter(customer =>
    [customer.name, customer.company, customer.contact_person, customer.customer_number]
      .some(value => (value || '').toLowerCase().includes(customerQuery))
  ).slice(0, 50), [allCustomers, customerQuery])
  const noCustomerMatch = !!customerQuery && allCustomers !== null && custResults.length === 0
  const showCustomerNotice = !selectedCust && (noCustomerMatch || customerSkipped)
  const customerCount = allCustomers?.length ?? 0

  const markCustomerSkipped = () => {
    if (!selectedCust) setCustomerSkipped(true)
  }

  const searchCustomer = (value: string) => {
    set('customer', value)
    setSelectedCust(null)
    setCustomerSkipped(false)
    setShowDrop(true)
  }

  const selectCust = (c: DBCustomer) => {
    setSelectedCust(c)
    // The delivery contact starts as the customer's own number. It is replaced
    // when the customer changes, and stays editable for when someone else
    // collects the cargo.
    set('deliveryPhone', c.whatsapp || '')
    setCustomerSkipped(false)
    // Customer-locked salesperson: when the customer has an assigned
    // salesperson, it is hardcoded here AND enforced by a DB trigger — the
    // picker locks and the voucher cannot post with anyone else.
    if (c.assigned_salesperson_id) {
      setSalespersonId(c.assigned_salesperson_id)
      setSpLocked(true)
    } else {
      setSpLocked(false)
    }
    set('customer', c.company || c.name)
    set('wa', c.whatsapp || '')
    if (c.payment_terms) set('paymentTerms', c.payment_terms)
    // Credit policy (24 Sep 2026): the tier's credit_days drives the due
    // date; derive from payment_terms as the fallback for anyone the policy
    // has not graded. Based on the invoice date, not today's clock.
    // The due date itself is kept in step by the effect below (customer,
    // invoice date). Picking a customer drops any hand-typed due date, which
    // belonged to the previous customer.
    set('dueManual', '')
    // Past-due check, warn never block ("former invoices collected
    // slowly"): post-policy invoices already past due for this customer.
    setPastDueWarn('')
    ;(async () => {
      try {
        const { data: pd } = await supabase.from('vouchers')
          .select('ref').eq('type', 'sales_invoice').eq('status', 'posted')
          .eq('customer_id', c.id)
          .gte('posting_date', '2026-09-24')
          .lt('due_date', localIso(new Date()))
          .limit(3)
        if (pd && pd.length > 0 && (c.balance || 0) > 0) {
          setPastDueWarn(`${c.company || c.name} has ${pd.length === 3 ? '3+' : pd.length} post-policy invoice${pd.length === 1 ? '' : 's'} past due (balance TZS ${(c.balance || 0).toLocaleString()}). Posting is allowed — send them a nudge from Payment Reminders.`)
        }
      } catch { /* warning is best-effort */ }
    })()
    setShowDrop(false)
  }

  const updateLine = (i: number, field: keyof InvLine, val: string | number) => {
    const nl = [...lines]; nl[i] = { ...nl[i], [field]: val } as InvLine
    if (field === 'productId') {
      const p = pickItems.find(p => p.id === val)
      if (p) { nl[i].name = p.name; nl[i].price = p.isService ? (Number(p.selling_price) || 0) : priceCap(p) }
    }
    if (field === 'price') {
      // Ceiling is the wholesale price. Typing above it snaps back to it.
      const p = products.find(p => p.id === nl[i].productId)
      if (p && Number(val) > priceCap(p)) {
        nl[i].price = priceCap(p)
        showToast(`${p.name}: capped at ${hasWholesale(p) ? 'wholesale' : 'retail'} price ${tzs(priceCap(p))}. Wholesale invoices cannot exceed set prices.`, 'error')
      }
    }
    const price = Number(nl[i].price) || 0
    const qty = field === 'qty' ? Number(val) : nl[i].qty
    const disc = field === 'discount' ? Number(val) : nl[i].discount
    const mode = field === 'discountMode' ? (val as 'percent' | 'absolute') : (nl[i].discountMode || 'percent')
    // Discount: percent = % off unit price, absolute = TZS off per unit
    const lineGross = price * qty
    const lineDiscount = mode === 'percent'
      ? lineGross * (disc / 100)
      : disc * qty
    nl[i].amount = Math.max(0, Math.round(lineGross - lineDiscount))
    setLines(nl)
  }

  const subtotal = lines.reduce((s, l) => s + l.amount, 0)
  // VAT only applies when org is VAT-registered. When disabled, the line price
  // IS the revenue (no VAT split). Toggle lives in Settings → Tax.
  // Pass-through services (Delivery) carry no VAT: that money is not a sale.
  const passThroughTotal = lines.reduce((s, l) =>
    s + (isSvcId(l.productId) && services.find(x => x.id === l.productId)?.passThrough ? l.amount : 0), 0)
  const vat = vatEnabled ? Math.round((subtotal - passThroughTotal) * vatRate / (100 + vatRate)) : 0
  const netRevenue = subtotal - vat
  const showToast = (msg: string, type: 'success' | 'error' = 'success') => { rememberToast(msg, type); setToast(msg); setToastType(type) }

  const post = async () => {
    // A due date before the invoice date is always a mistake (a mistyped year,
    // or a date left over from another day). Refuse it before anything posts.
    if (form.dueDate && form.date && form.dueDate < form.date) {
      showToast(`The due date (${form.dueDate}) is before the invoice date (${form.date}). Correct it under More options.`, 'error'); return
    }
    // The customer's assignment overrides whatever the picker holds, no
    // matter how this form was reached (fresh, draft, future paths). The
    // enforce_sales_salesperson trigger is the backstop; this keeps any
    // mismatch from ever reaching it.
    const salespersonIdFinal = selectedCust?.assigned_salesperson_id || salespersonId
    if (selectedCust?.assigned_salesperson_id && salespersonId !== selectedCust.assigned_salesperson_id) {
      setSalespersonId(selectedCust.assigned_salesperson_id); setSpLocked(true)
    }
    if (!selectedCust) {
      markCustomerSkipped()
      showToast('Select a registered customer before posting', 'error')
      return
    }
    if (!salespersonIdFinal) { showToast('Select a salesperson before posting', 'error'); return }
    if (lines.every(l => !l.productId)) { showToast('Add at least one product or service', 'error'); return }
    const zeroSvc = lines.find(l => isSvcId(l.productId) && !(l.amount > 0))
    if (zeroSvc) { showToast(`Enter an amount for ${zeroSvc.name}`, 'error'); return }
    if (subtotal <= 0) { showToast('Invoice total must be greater than zero', 'error'); return }

    // ─── CREDIT GATE (migration 056, option B / flavor 2b) ──────────────────
    // Block posting when the customer is over limit or holds an overdue invoice.
    // A super admin posts through freely. For everyone else: evaluate live
    // status, respect a prior release unless the situation has materially
    // worsened past the release markers, and if still blocked, set the hold on
    // the customer and refuse. Only a super admin clears it from Customers.
    // editVoucherId => view/reprint of an existing invoice, never re-gate.
    if (!editVoucherId && !isSuperAdmin) {
      try {
        const { data: gateRow } = await supabase.from('system_settings').select('value').eq('key', 'credit_gate').single()
        const g = gateRow ? (typeof gateRow.value === 'string' ? JSON.parse(gateRow.value) : gateRow.value) : { block_over_limit: true, block_overdue: true, overdue_days: 1, rearm_amount_margin: 0, rearm_days_margin: 0 }
        const { data: csRows } = await supabase.rpc('credit_status', { p_customer: selectedCust.id })
        const cs = Array.isArray(csRows) ? csRows[0] : csRows
        if (cs) {
          const overLimitNow = (g.block_over_limit !== false) && Number(cs.over_limit_amount || 0) > 0
          const overdueNow = (g.block_overdue !== false) && Number(cs.worst_overdue_days || 0) >= Number(g.overdue_days ?? 1)
          // This invoice would push them further over limit — count it too.
          const projectedOver = (g.block_over_limit !== false) && Number(selectedCust.credit_limit || 0) > 0 &&
            ((Number(selectedCust.balance || 0) + subtotal) - Number(selectedCust.credit_limit || 0)) > 0
          let blocked = overLimitNow || overdueNow || projectedOver
          // 2b: a prior release stands UNLESS things got materially worse.
          if (blocked && (selectedCust as any).credit_hold_released_at) {
            const relBal = Number((selectedCust as any).credit_hold_released_balance || 0)
            const relDays = Number((selectedCust as any).credit_hold_released_overdue_days || 0)
            const worseByAmount = (Number(selectedCust.balance || 0) + subtotal) > (relBal + Number(g.rearm_amount_margin || 0))
            const worseByDays = Number(cs.worst_overdue_days || 0) > (relDays + Number(g.rearm_days_margin || 0))
            if (!worseByAmount && !worseByDays) blocked = false   // release still covers them
          }
          if (blocked) {
            const reasons: string[] = []
            if (overLimitNow) reasons.push(`over credit limit by ${tzs(Number(cs.over_limit_amount))}`)
            else if (projectedOver) reasons.push(`this invoice exceeds available credit`)
            if (overdueNow) reasons.push(`invoice overdue ${cs.worst_overdue_days} day${cs.worst_overdue_days === 1 ? '' : 's'}`)
            const reasonText = reasons.join(' · ')
            // Set/refresh the hold on the customer so it surfaces on their page.
            await supabase.from('customers').update({
              credit_hold: true,
              credit_hold_reason: reasonText,
              credit_hold_at: new Date().toISOString(),
            }).eq('id', selectedCust.id)
            showToast(`Posting blocked — ${selectedCust.company || selectedCust.name} is on credit hold (${reasonText}). A manager must release it on the customer's page before invoicing.`, 'error')
            return
          }
        }
      } catch (e: any) {
        // Fail safe: if the gate itself errors, do NOT silently let a risky
        // invoice through — block and ask for a manager.
        showToast(`Credit check could not complete (${e?.message || 'unknown'}). Ask a manager to post this invoice.`, 'error')
        return
      }
    }

    // Ceiling check at post time too: updateLine clamps live typing, but a
    // restored draft can carry a price saved before this rule existed.
    const overCap = lines.filter(l => l.productId).find(l => {
      const p = products.find(x => x.id === l.productId)
      return p && Number(l.price) > priceCap(p) + 0.5
    })
    if (overCap) {
      const p = products.find(x => x.id === overCap.productId)!
      showToast(`${p.name}: unit price ${tzs(Number(overCap.price))} is above the ${hasWholesale(p) ? 'wholesale' : 'retail'} price ${tzs(priceCap(p))}. Lower it before posting.`, 'error'); return
    }

    // Optional advance payment validation. If the user typed an amount in
    // the "Payment received at issue" block we need a deposit account and
    // the amount can't exceed the invoice total — any overpayment should
    // be entered later via a normal Cash Receipt so it becomes credit on
    // the customer's account, separate from this invoice.
    const paidNow = parseFloat(form.paidNow) || 0
    if (paidNow < 0) { showToast('Advance payment cannot be negative', 'error'); return }
    if (paidNow > 0 && !form.paidDepositAccountId) {
      showToast('Select where the cash was deposited (cash / M-Pesa / bank account)', 'error'); return
    }
    if (paidNow > subtotal + 0.5) {
      showToast(`Advance payment (${paidNow.toLocaleString()}) is more than the invoice total. Post the invoice first, then receive the extra via Cash Receipt.`, 'error'); return
    }

    // Defence in depth: even if the UI is bypassed, a locked user cannot
    // post an invoice that deducts from someone else's location.
    if (!userLoc.canPostFrom(locationCode)) {
      showToast(`You are locked to location ${userLoc.defaultLocationCode}. You cannot invoice from ${locationCode}.`, 'error')
      return
    }

    // NOTE: The old "wrong-location" confirm dialog was removed. The invoicing
    // location is now fixed by the admin (Inventory Settings → invoice_location_code)
    // and is no longer user-selectable, so there is no stray selection to guard
    // against. The canPostFrom() check above remains as the hard defence in depth.
    // Stock check — UNCONDITIONAL. Previously this was gated on
    // invSettings?.block_negative_stock, which meant invoices could post
    // for items we didn't have (and during the brief async window before
    // invSettings loads, the check was always skipped). A sales invoice
    // posting unbacked stock corrupts the COGS journal line (cost basis
    // becomes wrong) and creates negative product_locations rows that
    // poison downstream stock valuation. Always block.
    //
    // We check against BOTH the selected location's qty AND the global qty.
    // The location check is the operationally correct one (we can't pick
    // stock that isn't physically in that bin), and the global check is a
    // safety net for products that haven't been allocated to locations yet.
    const selectedLocForCheck = locations.find(l => l.code === locationCode)
    if (selectedLocForCheck) {
      const productIds = lines.filter(l => l.productId && !isSvcId(l.productId)).map(l => l.productId)
      const { data: locStocks } = await supabase
        .from('product_locations')
        .select('product_id, qty_on_hand')
        .eq('location_id', selectedLocForCheck.id)
        .in('product_id', productIds)
      const locStockMap = new Map((locStocks || []).map(r => [r.product_id, r.qty_on_hand || 0]))

      for (const line of lines) {
        if (!line.productId) continue
        const prod = products.find(p => p.id === line.productId)
        if (!prod) continue
        const locQty = locStockMap.get(line.productId) ?? 0
        if (locQty < line.qty) {
          showToast(
            `Insufficient stock at ${selectedLocForCheck.code} (${selectedLocForCheck.name}): ${prod.name} · Available: ${locQty} · Needed: ${line.qty}. Transfer stock first or change location.`,
            'error'
          )
          return
        }
        // Global safety net — should never trip if location check passed,
        // but catches the rare case where the master qty_on_hand has drifted.
        if (prod.qty_on_hand < line.qty) {
          showToast(`Insufficient global stock: ${prod.name} · Available: ${prod.qty_on_hand} · Needed: ${line.qty}`, 'error')
          return
        }
      }
    } else {
      // No location selected at all — fall back to the global check so we
      // still never post unbacked stock.
      for (const line of lines) {
        if (!line.productId) continue
        const prod = products.find(p => p.id === line.productId)
        if (prod && prod.qty_on_hand < line.qty) {
          showToast(`Insufficient stock: ${prod.name} · Available: ${prod.qty_on_hand}`, 'error'); return
        }
      }
    }
    setPosting(true)
    try {
      const customerId = selectedCust.id
      const depositAcc = cashAccounts.find(a => a.id === form.paidDepositAccountId)
      const { data: posted, error: postErr } = await supabase.rpc('post_sales_invoice', { p: {
        request_id: form.requestId, ref: form.ref, date: form.date, due_date: form.dueDate || null,
        payment_terms: form.paymentTerms || null, notes: form.notes || null,
        po_reference: form.poRef.trim() || null, delivery_address: form.deliveryAddress.trim() || null,
        // Sent only with cargo details: on its own it is just the customer's number again.
        delivery_phone: form.deliveryAddress.trim() ? (form.deliveryPhone.trim() || null) : null,
        customer_id: customerId, salesperson_id: salespersonIdFinal, location_code: locationCode || null,
        posted_by: getPostedBy(), vat_enabled: vatEnabled, vat_rate: vatRate, subtotal,
        hold_for_approval: !!form.holdForApproval,
        requested_by: user?.id || null, requested_by_name: user?.full_name || null,
        paid_now: paidNow, paid_deposit_account_id: paidNow > 0 ? form.paidDepositAccountId : null,
        pay_method: depositAcc ? deriveMethod(depositAcc.code, depositAcc.name) : 'cash',
        paid_transaction_id: form.paidTransactionId || null,
        services: lines.map((line, i) => ({ line, i })).filter(x => isSvcId(x.line.productId)).map(({ line, i }) => ({
          line_number: i + 1, service_item_id: line.productId.slice(SVC.length), name: line.name,
          qty: line.qty, price: line.price, amount: line.amount,
        })),
        lines: lines.map((line, i) => ({ line, i })).filter(x => x.line.productId && !isSvcId(x.line.productId)).map(({ line, i }) => ({
          line_number: i + 1, product_id: line.productId, name: line.name, qty: line.qty,
          price: line.price, amount: line.amount,
          discount_pct: (line.discountMode === 'absolute' && line.price > 0)
            ? Math.round((line.discount / line.price) * 100 * 100) / 100
            : line.discount,
        })),
      } })
      // Nothing was saved if this failed: the whole posting is undone.
      if (postErr) throw new Error(postErr.message)
      if (!posted?.ref) throw new Error('Posting returned no invoice number. Nothing was saved; please try again.')
      const finalRef = posted.ref as string
      const netBalanceChange = subtotal - paidNow


      // Post-update balance: what the customer now owes after this invoice
      // (and after the optional advance receipt, if any). InvoiceTemplate in
      // view mode reads this as the live current balance and derives prior
      // debt from it. Reusing the same value the DB update wrote keeps the
      // first print and the sidebar reprint perfectly in sync.
      const newCustomerBalance = (selectedCust.balance || 0) + netBalanceChange
      const thisInvoiceRemaining = Math.max(0, subtotal - paidNow)

      const invoiceData = {
        ref: finalRef, posting_date: form.date, due_date: form.dueDate,
        payment_terms: form.paymentTerms, notes: form.notes,
        delivery_address: form.deliveryAddress.trim(),
        delivery_phone: form.deliveryAddress.trim() ? form.deliveryPhone.trim() : '',
        total_amount: subtotal, vat_amount: vat, subtotal: netRevenue,
        // Two separate fields, matching the DB row (posted_by vs
        // salesperson_id). This used to overwrite posted_by with the
        // salesperson's name for the print, which made the template's
        // "Invoiced by" line show the seller — and made a fresh print and a
        // reprint of the same invoice show different names, since the reprint
        // path reads the real posted_by from the vouchers table.
        posted_by: getPostedBy(),
        salesperson: (salespeople.find(s => s.id === salespersonIdFinal)?.full_name) || form.salesperson || '',
        salesperson_code: salespersonCodeFor(salespeople,
          (salespeople.find(s => s.id === salespersonIdFinal)?.full_name) || form.salesperson || ''),
        customers: {
          name: selectedCust.name, company: selectedCust.company || '',
          contact_person: selectedCust.contact_person || '',
          whatsapp: selectedCust.whatsapp || '', address: '',
          tin_number: selectedCust.tin_number || '',
          balance: newCustomerBalance,
        },
        voucher_lines: lines.filter(l => l.productId).map(l => ({
          qty: l.qty, unit_price: l.price, total: l.amount,
          discount_pct: l.discount, description: l.name,
          products: { name: l.name, sku: pickItems.find(p => p.id === l.productId)?.sku || '' }
        })),
        // Always enter view mode for the post-save preview. Previously this
        // was conditional on paidNow > 0, which meant pure credit invoices
        // fell into the template's "posting mode" branch — that branch adds
        // total_amount on top of cust.balance to compute totalNowOwed, and
        // since cust.balance was already the post-update figure, the
        // outstanding shown on screen was doubled. View mode (matching the
        // reprint path) reads cust.balance as the live current AR and
        // derives this invoice's status from _invoiceRemaining.
        _viewMode: true,
        _invoicePaid: paidNow,
        _invoiceRemaining: thisInvoiceRemaining,
        _statementDate: form.date,
      }
      setLastInvoice(invoiceData)
      setShowInvoice(true)
      // Status-aware toast: tells the user at a glance whether the invoice
      // was fully settled, partially paid, or left fully open.
      const paidLabel = paidNow >= subtotal - 0.5
        ? ' · PAID IN FULL'
        : paidNow > 0
          ? ` · Paid TZS ${paidNow.toLocaleString()} (balance ${(subtotal - paidNow).toLocaleString()})`
          : ''
      showToast(`${finalRef} posted · TZS ${subtotal.toLocaleString()}${paidLabel}`)
      // Branded Ankara PDF via the Twilio pipeline; fire-and-forget so a
      // messaging hiccup never blocks or scares the posting flow.
      if (selectedCust?.whatsapp && !posted.replayed) sendWhatsAppInvoicePdf(finalRef).catch(() => {})
      clearDraft()  // posted successfully — no draft to recover
    } catch (err: any) {
      showToast(err.message || 'Something went wrong', 'error')
    } finally { setPosting(false) }
  }

  const creditUsedPct = selectedCust && selectedCust.credit_limit > 0
    ? Math.min(100, Math.round(((selectedCust.balance || 0) / selectedCust.credit_limit) * 100)) : 0
  const availableCredit = selectedCust && selectedCust.credit_limit > 0
    ? Math.max(0, selectedCust.credit_limit - (selectedCust.balance || 0)) : null

  const salespersonSelect = (
    <select aria-label="Salesperson" className="form-input" value={salespersonId} disabled={spLocked}
      onChange={e => setSalespersonId(e.target.value)}
      style={{ borderColor: salespersonId ? undefined : 'var(--red)' }}
      title={spLocked ? 'This customer is locked to their assigned salesperson' : 'Required to post'}>
      <option value="">— Required —</option>
      {salespeople.map(s => <option key={s.id} value={s.id}>{spLabel(s)}</option>)}
    </select>
  )

  return (
    <>
    <VoucherPage className="sales-invoice-page" mobilePostInBody title="Sales Invoice" icon="" subtitle="Credit sale — creates open AR · Stock deducted · Customer ledger updated"
      color="rgba(0,229,160,.12)" onPost={post}
      onDraft={editVoucherId || !form.ref ? undefined : () => saveDraft({ form, lines, selectedCust, locationCode, salespersonId })}
      postLabel={posting ? 'Posting…' : 'Post Invoice'}
      postDisabled={!selectedCust || posting}
      postDisabledReason={!selectedCust ? 'Select a registered customer before posting. Walk-in or typed names are not accepted on wholesale invoices.' : undefined}
      journalNote={vatEnabled
        ? 'Dr AR (1050) · Cr Revenue (4011) · Cr VAT (2020) · Dr COGS (5010) · Cr Inventory (1110)'
        : 'Dr AR (1050) · Cr Revenue (4011) · Dr COGS (5010) · Cr Inventory (1110)'}>

      {/* Draft resume banner — only shows if we found a saved draft on mount */}
      {availableDraft && draftAgeMs !== null && (
        <DraftBanner
          draftAgeMs={draftAgeMs}
          onResume={resumeDraft}
          onDiscard={discardDraft}
        />
      )}

      {/* The invoice builder and summary sit side by side on wide screens. */}
      <div className="si-2pane">
        <div style={{ minWidth: 0 }}>

      {peek && selectedCust && (
        <div role="dialog" aria-modal="true" aria-label={peek === 'statement' ? 'Customer statement' : 'Customer card'}
          style={{ position: 'fixed', inset: 0, zIndex: 1200, background: 'var(--bg)', display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--surface)' }}>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setPeek(null)}>← Back to invoice</button>
            <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--text3)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {selectedCust.company || selectedCust.name} · your invoice is kept as you left it
            </div>
            {peek === 'card' && canPeekStatement && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPeek('statement')}>Statement</button>}
            {peek === 'statement' && canPeekCard && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPeek('card')}>Customer card</button>}
          </div>
          <div style={{ flex: 1, overflow: 'auto' }}>
            <Suspense fallback={<div style={{ padding: 40, textAlign: 'center', color: 'var(--text3)' }}>Loading…</div>}>
              {peek === 'statement'
                ? <CustomerStatementPeek customerId={selectedCust.id} onNav={peekNav} />
                : <CustomersPeek key={selectedCust.id} openLedgerId={peekLedgerId ?? undefined} onLedgerChange={setPeekLedgerId} onNav={peekNav}
                    initialTab={(selectedCust as { customer_type?: string }).customer_type === 'cash' ? 'cash' : 'wholesale'}
                    onViewStatement={canPeekStatement ? () => setPeek('statement') : undefined} />}
            </Suspense>
          </div>
        </div>
      )}

      {/* ── CUSTOMER SELECTION (full width hero) ─────────────────────────── */}
      <div className="card" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
          <div className="card-title si-customer-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            Bill To
            {selectedCust?.credit_tier && (
              <span style={{ fontSize: 9.5, fontFamily: 'var(--mono)', padding: '2px 7px', borderRadius: 5, background: 'var(--accent-dim)', color: 'var(--accent)' }}>
                Tier {selectedCust.credit_tier} · {selectedCust.credit_days ?? '?'} days
              </span>
            )}
          </div>
          {selectedCust && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {canPeekStatement && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPeek('statement')}
                  title="Open this customer's statement without leaving the invoice">Statement</button>
              )}
              {canPeekCard && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPeek('card')}
                  title="Open this customer's card (invoices, payments, credit) without leaving the invoice">Customer card</button>
              )}
              <button onClick={() => { setSelectedCust(null); setCustomerSkipped(false); set('customer', ''); set('wa', '') }}
                style={{ fontSize: 11, color: 'var(--text3)', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
                Change customer
              </button>
            </div>
          )}
        </div>

        {pastDueWarn && (
          <div style={{ marginBottom: 10, padding: '8px 12px', borderRadius: 8, background: 'rgba(230,180,60,.12)', border: '1px solid var(--yellow)', color: 'var(--yellow)', fontSize: 12, display: 'flex', alignItems: 'center', gap: 8 }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 8v5"/><path d="M12 17h.01"/><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/></svg>
            {pastDueWarn}
          </div>
        )}

        {!selectedCust ? (
          /* Customer search */
          <div ref={dropRef} onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) markCustomerSkipped()
          }} style={{ position: 'relative' }}>
            <div style={{ position: 'relative' }}>
              {/* Clickable person icon — opens the full debtor list on click.
                  Keeps focus from auto-opening so clicking near the input or
                  tabbing in doesn't trigger an unwanted dropdown. */}
              <button
                type="button"
                onClick={() => setShowDrop(open => !open)}
                aria-expanded={showDrop && custResults.length > 0}
                title={showDrop ? 'Close list' : 'Browse all wholesale contacts'}
                style={{
                  position: 'absolute', left: 6, top: '50%',
                  transform: 'translateY(-50%)',
                  background: showDrop ? 'var(--accent-dim)' : 'transparent',
                  border: 'none', borderRadius: 6,
                  width: 32, height: 32,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  cursor: 'pointer', zIndex: 2,
                  color: showDrop ? 'var(--accent)' : 'var(--text3)',
                  transition: 'background .15s, color .15s',
                }}
                onMouseEnter={e => { if (!showDrop) (e.currentTarget as HTMLElement).style.color = 'var(--accent)' }}
                onMouseLeave={e => { if (!showDrop) (e.currentTarget as HTMLElement).style.color = 'var(--text3)' }}
              >
                <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>
                </svg>
              </button>
              <input className="form-input" style={{ paddingLeft: 44, fontSize: 14, height: 48 }}
                aria-label="Search customers by name, company, or customer number"
                placeholder="Search customers"
                aria-invalid={showCustomerNotice || undefined}
                aria-describedby={showCustomerNotice ? customerNoticeId : undefined}
                value={form.customer}
                onChange={e => searchCustomer(e.target.value)}
              />
              {showDrop && custResults.length > 0 && (
                <div style={{
                  position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0,
                  background: 'var(--surface)', border: '1px solid var(--accent)',
                  borderRadius: 10, zIndex: 50, boxShadow: '0 12px 40px rgba(0,0,0,.4)',
                  overflow: 'hidden', maxHeight: 420, overflowY: 'auto'
                }}>
                  {/* Dropdown header — tells the user what they're seeing */}
                  <div style={{
                    padding: '8px 16px', background: 'var(--surface2)',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)',
                    textTransform: 'uppercase', letterSpacing: 0.5,
                    display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                    position: 'sticky', top: 0, zIndex: 1,
                  }}>
                    <span>
                      {form.customer.trim().length > 0
                        ? `${custResults.length} match${custResults.length === 1 ? '' : 'es'}`
                        : `All wholesale contacts${customerCount > 50 ? ` (showing 50 of ${customerCount})` : ` (${customerCount})`}`}
                    </span>
                    <span style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--text3)' }}>
                      {form.customer.trim().length === 0 && customerCount > 50 && 'Type to filter…'}
                    </span>
                  </div>
                  {custResults.map(c => (
                    <button key={c.id} type="button" onClick={() => selectCust(c)}
                      style={{ width: '100%', color: 'inherit', textAlign: 'left', background: 'transparent', padding: '12px 16px', cursor: 'pointer', border: 0, borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
                      onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--surface2)'}
                      onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                      <span>
                        <span style={{ display: 'block', fontWeight: 700, fontSize: 14 }}>{c.company || c.name}</span>
                        <span style={{ display: 'block', fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>
                          {c.contact_person && `Attn: ${c.contact_person} · `}{c.customer_number} · {c.payment_terms || 'COD'}
                          {c.whatsapp && ` · ${c.whatsapp}`}
                        </span>
                      </span>
                      <span style={{ display: 'block', textAlign: 'right', flexShrink: 0, marginLeft: 16 }}>
                        {(c.balance || 0) > 0 && (
                          <span style={{ display: 'block', fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 700, color: 'var(--red)' }}>
                            AR: {(c.balance || 0).toLocaleString()}
                          </span>
                        )}
                        <span style={{ display: 'block', fontSize: 10, color: 'var(--text3)', marginTop: 1 }}>
                          {c.credit_limit > 0 ? `Limit: ${c.credit_limit.toLocaleString()}` : 'Unlimited credit'}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {showCustomerNotice && (
              <div className="si-customer-notice">
                <div id={customerNoticeId} role="status">
                  {noCustomerMatch && <strong>No customer matches “{form.customer.trim()}”. </strong>}
                  Choose a registered customer from the list. For walk-ins, use Cash Sale.
                </div>
                {noCustomerMatch && (canManageCustomers ? (
                  <button type="button" onClick={() => onNav('customers')} className="btn btn-ghost btn-sm">
                    Register new customer
                  </button>
                ) : <div>Ask a manager to register this customer.</div>)}
              </div>
            )}
          </div>
        ) : (
          /* Selected customer card */
          <div style={{ background: 'var(--surface2)', borderRadius: 10, padding: '14px 18px' }}>
            <div className="si-selected-customer">
              <div>
                <div style={{ fontFamily: 'var(--display)', fontSize: 18, fontWeight: 800, color: 'var(--text)', marginBottom: 2 }}>
                  {selectedCust.company || selectedCust.name}
                </div>
                {selectedCust.contact_person && (
                  <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 4 }}>Attn: {selectedCust.contact_person}</div>
                )}
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4 }}>
                  <span style={{ fontFamily: 'var(--mono)', fontSize: 11, color: 'var(--accent)', background: 'var(--accent-dim)', padding: '2px 8px', borderRadius: 4 }}>
                    {selectedCust.customer_number}
                  </span>
                  {selectedCust.whatsapp && (
                    <span style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{selectedCust.whatsapp}</span>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--text3)' }}>{selectedCust.payment_terms || 'COD'}</span>
                </div>
              </div>

              {/* Credit info panel */}
              <div className="si-customer-credit">
                <div className="si-credit-grid">
                  {[
                    { label: 'Outstanding AR', val: tzs(selectedCust.balance || 0), color: (selectedCust.balance||0) > 0 ? 'var(--red)' : 'var(--green)' },
                    { label: 'Credit Limit', val: selectedCust.credit_limit > 0 ? tzs(selectedCust.credit_limit) : 'Unlimited' },
                    { label: 'Credit Period', val: (selectedCust.credit_days||0) > 0 ? ` days` : 'COD' },
                    { label: 'Available', val: availableCredit !== null ? tzs(availableCredit) : 'Unlimited', color: 'var(--green)' },
                  ].map(item => (
                    <div key={item.label} style={{ padding: '4px 0' }}>
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>{item.label}</div>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 700, color: item.color || 'var(--text)' }}>{item.val}</div>
                    </div>
                  ))}
                </div>
                {selectedCust.credit_limit > 0 && (
                  <div style={{ height: 4, background: 'var(--surface3)', borderRadius: 2, overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${creditUsedPct}%`, background: creditUsedPct > 80 ? 'var(--red)' : creditUsedPct > 60 ? 'var(--yellow)' : 'var(--green)', borderRadius: 2, transition: 'width .3s' }} />
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ═══ STEP 1: INVOICE LINES ══════════════════════════════════════════ */}
      <div className="card si-products" style={{ marginBottom: 14 }}
        onFocusCapture={markCustomerSkipped} onClickCapture={markCustomerSkipped}>
        <StepHeader num={1} title="Add Products" helper={
          lines.filter(l => l.productId).length === 0
            ? 'Search a product below, click to add. You can add as many as you need.'
            : `${lines.filter(l => l.productId).length} item${lines.filter(l => l.productId).length === 1 ? '' : 's'} in this invoice`
        } />

        {/* Category filter pills */}
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 10 }}>
          <button onClick={() => setFilterCat('all')} style={{
            fontSize: 10, padding: '4px 10px', borderRadius: 12,
            border: `1px solid ${filterCat === 'all' ? 'var(--accent)' : 'var(--border)'}`,
            background: filterCat === 'all' ? 'var(--accent)' : 'transparent',
            color: filterCat === 'all' ? '#fff' : 'var(--text3)',
            cursor: 'pointer', fontWeight: 600,
          }}>All</button>
          {groups.map((g: string) => (
            <button key={g} onClick={() => setFilterCat(`group:${g}`)} style={{
              fontSize: 10, padding: '4px 10px', borderRadius: 12,
              border: `1px solid ${filterCat === `group:${g}` ? 'var(--accent)' : 'var(--border)'}`,
              background: filterCat === `group:${g}` ? 'var(--accent-dim)' : 'transparent',
              color: filterCat === `group:${g}` ? 'var(--accent)' : 'var(--text3)',
              cursor: 'pointer', fontWeight: 600,
            }}>{g}</button>
          ))}
        </div>

        {/* Line item rows */}
        <div>
          {lines.map((line, i) => {
            // Services are offered whatever category filter is on.
            const visibleProducts = [...(filterCat === 'all' ? products
              : filterCat.startsWith('group:') ? products.filter(p => {
                  const grp = filterCat.slice(6)
                  return (catsByGroup[grp] || []).some((c: {name:string}) => c.name === p.category)
                })
              : products.filter(p => p.category === filterCat)), ...services]
            const selectedProd = pickItems.find(p => p.id === line.productId)
            const search = productSearch[i] ?? null
            const searchMatches = search !== null && search.length > 0
              ? visibleProducts.filter(p =>
                  p.name.toLowerCase().includes(search.toLowerCase()) ||
                  p.sku.toLowerCase().includes(search.toLowerCase())
                ).slice(0, 8)
              : []
            const lowStock = selectedProd && !selectedProd.isService && selectedProd.qty_on_hand < line.qty
            const discountMode = line.discountMode || 'percent'
            return (
              <div key={i} style={{
                background: 'var(--surface2)', border: `1px solid ${lowStock ? 'var(--red)' : 'var(--border)'}`,
                borderRadius: 10, padding: 12, marginBottom: 8,
                position: 'relative',
              }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                  {/* Line number */}
                  <div style={{
                    width: 22, height: 22, borderRadius: '50%',
                    background: line.productId ? 'var(--accent)' : 'var(--surface3)',
                    color: line.productId ? '#fff' : 'var(--text3)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    fontSize: 11, fontWeight: 700, flexShrink: 0, marginTop: 4,
                  }}>{i + 1}</div>

                  {/* Product picker / selected display */}
                  <div style={{ flex: 1, minWidth: 0, position: 'relative' }}>
                    {!selectedProd ? (
                      <>
                        <input
                          className="form-input"
                          aria-label="Search products by name or SKU"
                          placeholder="Search product, SKU or service"
                          value={search ?? ''}
                          onChange={e => setProductSearch(s => ({ ...s, [i]: e.target.value }))}
                          onFocus={() => setProductSearch(s => ({ ...s, [i]: s[i] ?? '' }))}
                          style={{ fontSize: 13 }}
                        />
                        {searchMatches.length > 0 && (
                          <div style={{
                            position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0,
                            background: 'var(--surface)', border: '1px solid var(--accent)',
                            borderRadius: 8, zIndex: 40, maxHeight: 260, overflowY: 'auto',
                            boxShadow: '0 10px 30px rgba(0,0,0,.35)',
                          }}>
                            {searchMatches.map(p => (
                              <div key={p.id}
                                onClick={() => {
                                  updateLine(i, 'productId', p.id)
                                  setProductSearch(s => ({ ...s, [i]: null }))
                                }}
                                onMouseDown={e => e.preventDefault()}
                                style={{
                                  padding: '8px 12px', cursor: 'pointer',
                                  borderBottom: '1px solid var(--border)',
                                  display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                                }}
                                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--surface2)'}
                                onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div style={{ fontSize: 13, fontWeight: 600 }}>{p.name}</div>
                                  <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                                    {p.isService
                                      ? <>{p.sku} · <span style={{ color: 'var(--accent)' }}>Service · no stock</span></>
                                      : <>{p.sku} · Stock: <span style={{ color: p.qty_on_hand > 0 ? 'var(--green)' : 'var(--red)' }}>{p.qty_on_hand}</span></>}
                                  </div>
                                </div>
                                <div style={{ fontFamily: 'var(--mono)', fontSize: 12, fontWeight: 700, color: 'var(--accent)', marginLeft: 12, textAlign: 'right' }}>
                                  {p.isService ? (Number(p.selling_price) > 0 ? tzs(Number(p.selling_price)) : 'Enter amount') : tzs(priceCap(p))}
                                  {!p.isService && !hasWholesale(p) && <div style={{ fontSize: 9, fontWeight: 500, color: 'var(--amber, #d48744)' }}>no wholesale price · retail</div>}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                        {search !== null && search.length > 0 && searchMatches.length === 0 && (
                          <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6, fontStyle: 'italic' }}>
                            No products match "{search}"
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>{selectedProd.name}</div>
                          <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2, display: 'flex', gap: 10 }}>
                            <span>{selectedProd.sku}</span>
                            {selectedProd.isService
                              ? <span style={{ color: 'var(--accent)' }}>Service · no stock taken</span>
                              : <span style={{ color: lowStock ? 'var(--red)' : 'var(--text3)' }}>
                                  Stock: {selectedProd.qty_on_hand} {lowStock && '⚠'}
                                </span>}
                          </div>
                        </div>
                        <button
                          onClick={() => {
                            const nl = [...lines]
                            nl[i] = { productId: '', name: '', qty: 1, price: 0, discount: 0, amount: 0, discountMode: 'percent' }
                            setLines(nl)
                            setProductSearch(s => ({ ...s, [i]: '' }))
                          }}
                          style={{ fontSize: 10, color: 'var(--text3)', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
                          Change
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Line delete */}
                  {lines.length > 1 && (
                    <button onClick={() => setLines(lines.filter((_, idx) => idx !== i))}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)', fontSize: 18, lineHeight: 1, marginTop: 2, flexShrink: 0 }}>×</button>
                  )}
                </div>

                {/* Qty / price / discount row — only when a product is picked */}
                {selectedProd && (
                  <div className="si-line-amounts">
                    <div>
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center', marginBottom: 4 }}>
                        <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase' }}>Qty</div>
                        {(selectedProd.units_per_carton || 0) >= 2 && (
                          <button
                            onClick={() => {
                              const nl = [...lines]
                              nl[i] = { ...nl[i], entryUnit: (nl[i].entryUnit || 'pcs') === 'pcs' ? 'ctn' : 'pcs' }
                              setLines(nl)
                            }}
                            title={`1 carton = ${selectedProd.units_per_carton} pcs`}
                            style={{ fontSize: 9, padding: '0 6px', borderRadius: 4, background: 'var(--surface3)', border: '1px solid var(--border)', color: 'var(--accent)', cursor: 'pointer', fontFamily: 'var(--mono)' }}>
                            {(line.entryUnit || 'pcs') === 'ctn' ? 'CTN' : 'PCS'}
                          </button>
                        )}
                      </div>
                      {(line.entryUnit || 'pcs') === 'ctn' && (selectedProd.units_per_carton || 0) >= 2 ? (
                        <>
                          <input type="number" className="form-input" min={0.5} step={0.5}
                            value={line.qty / selectedProd.units_per_carton!}
                            onChange={e => updateLine(i, 'qty', cartonsToPieces(parseFloat(e.target.value) || 0, selectedProd.units_per_carton!) || 1)}
                            style={{ width: 72, textAlign: 'center', fontSize: 14, fontWeight: 700 }} />
                          <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', marginTop: 2, textAlign: 'center' }}>= {line.qty.toLocaleString()} pcs</div>
                        </>
                      ) : (
                        <>
                          <input type="number" className="form-input" min={1}
                            value={line.qty} onChange={e => updateLine(i, 'qty', parseInt(e.target.value) || 1)}
                            style={{ width: 72, textAlign: 'center', fontSize: 14, fontWeight: 700 }} />
                          {(selectedProd.units_per_carton || 0) >= 2 && (
                            <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', marginTop: 2, textAlign: 'center' }}>{fmtCartonHint(line.qty, selectedProd.units_per_carton)}</div>
                          )}
                        </>
                      )}
                    </div>
                    <div>
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 4 }}>Unit Price</div>
                      <input type="number" className="form-input"
                        value={line.price} max={selectedProd && !selectedProd.isService ? priceCap(selectedProd) : undefined}
                        onChange={e => updateLine(i, 'price', parseFloat(e.target.value) || 0)}
                        style={{ fontFamily: 'var(--mono)', fontSize: 13, textAlign: 'right' }} />
                      {selectedProd && !selectedProd.isService && (
                        <div style={{ fontSize: 9, fontFamily: 'var(--mono)', marginTop: 3, color: hasWholesale(selectedProd) ? 'var(--text3)' : 'var(--amber, #d48744)' }}>
                          {hasWholesale(selectedProd)
                            ? `Max ${tzs(priceCap(selectedProd))} (wholesale)`
                            : `No wholesale price set · max ${tzs(priceCap(selectedProd))} (retail)`}
                        </div>
                      )}
                    </div>
                    <div>
                      <div style={{ display: 'flex', gap: 4, marginBottom: 4 }}>
                        <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase' }}>Discount</div>
                        {/* % / TZS toggle */}
                        <button
                          onClick={() => updateLine(i, 'discountMode', discountMode === 'percent' ? 'absolute' : 'percent')}
                          style={{
                            fontSize: 9, padding: '0 6px', borderRadius: 4,
                            background: 'var(--surface3)', border: '1px solid var(--border)',
                            color: 'var(--accent)', cursor: 'pointer', fontFamily: 'var(--mono)',
                          }}>
                          {discountMode === 'percent' ? '%' : 'TZS'}
                        </button>
                      </div>
                      <input type="number" className="form-input" min={0}
                        value={line.discount} onChange={e => updateLine(i, 'discount', parseFloat(e.target.value) || 0)}
                        placeholder="0"
                        style={{ fontFamily: 'var(--mono)', fontSize: 13, textAlign: 'right' }} />
                    </div>
                    <div className="si-line-equals" aria-hidden="true" style={{ alignSelf: 'end', marginBottom: 10, fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>=</div>
                    <div className="si-line-total">
                      <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 2 }}>Line Total</div>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 15, fontWeight: 700, color: 'var(--green)' }}>
                        {tzs(line.amount)}
                      </div>
                    </div>
                  </div>
                )}

                {lowStock && (
                  <div style={{ marginTop: 8, padding: '6px 10px', background: 'rgba(239,68,68,.08)', border: '1px solid rgba(239,68,68,.3)', borderRadius: 6, fontSize: 11, color: 'var(--red)' }}>
                    Requested qty exceeds stock. {invSettings?.block_negative_stock ? 'Posting will be blocked.' : 'Stock will go negative.'}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        <button className="btn btn-ghost btn-sm" style={{ marginTop: 6 }}
          onClick={() => setLines([...lines, { productId: '', name: '', qty: 1, price: 0, discount: 0, amount: 0, discountMode: 'percent' }])}>
          + Add another product
        </button>
      </div>

      {/* ── DELIVERY DETAILS (optional) ────────────────────────────────────
          For the dispatcher: where the cargo goes and who to call. Used to be
          one "Delivery Address" box hidden under More options, with no phone,
          and it was never printed. Both print in small type on the invoice
          and show on the Dispatch page. Leaving it blank changes nothing. */}
      <div className="card" style={{ marginBottom: 14 }}>
        <StepHeader title="Delivery Details" helper="Optional. For the dispatcher: printed in small type on the invoice." />
        <div className="si-fields si-delivery-fields">
          <div>
            <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Cargo / delivery details</div>
            <textarea className="form-input" rows={2} maxLength={300} style={{ resize: 'none', fontSize: 13 }}
              placeholder="e.g. Abood bus to Mbeya, drop at Mwanjelwa office"
              value={form.deliveryAddress} onChange={e => set('deliveryAddress', e.target.value)} />
          </div>
          <div>
            <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Receiver phone</div>
            <input className="form-input" type="tel" inputMode="tel" maxLength={40} style={{ fontFamily: 'var(--mono)', fontSize: 13 }}
              placeholder="Who the dispatcher should call"
              value={form.deliveryPhone} onChange={e => set('deliveryPhone', e.target.value)} />
            <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 4 }}>Starts as the customer's number. Change it if someone else collects.</div>
          </div>
        </div>
      </div>

        </div>{/* /left build pane */}
        <div style={{ minWidth: 0 }} onFocusCapture={markCustomerSkipped} onClickCapture={markCustomerSkipped}>

      {/* ═══ STEP 2: TERMS & EXTRAS ═════════════════════════════════════════ */}
      <div className="card si-desktop-terms" style={{ marginBottom: 14 }}>
        <StepHeader title="Invoice Terms" />

        {/* Essentials — the only fields most invoices ever need */}
        <div className="si-fields si-terms-fields">
          {[
            { label: 'Invoice No', content: <input className="form-input" value={form.ref} readOnly style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: 'var(--accent)', background: 'var(--surface2)', cursor: 'default' }} /> },
            { label: 'Date', content: <input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} /> },
            { label: 'Payment Terms', content: (
              <select className="form-input" value={form.paymentTerms} onChange={e => set('paymentTerms', e.target.value)}>
                {TERMS.map(t => <option key={t}>{t}</option>)}
              </select>
            )},
          ].map(item => (
            <label key={item.label} style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
              <span style={{ display: 'block', fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{item.label}</span>
              {item.content}
            </label>
          ))}
        </div>

        {/* Fixed stock location — compact, read-only, admin-controlled */}
        {locations.length > 0 && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Stock from</span>
            <span style={{ padding: '4px 10px', border: '1.5px solid var(--accent)', borderRadius: 6, background: 'var(--accent-dim)', fontSize: 11, fontWeight: 600, color: 'var(--accent)' }}>
              {(() => { const l = locations.find(x => x.code === locationCode); return l ? `${l.code} — ${l.name}` : (locationCode || '—') })()}
            </span>
            {invoiceLocLocked ? (
              <span style={{ fontSize: 10, color: 'var(--text3)' }}>fixed by admin</span>
            ) : (
              <span style={{ fontSize: 10, color: '#f59e0b' }}>no default set — Inventory Settings → Default Invoicing Location</span>
            )}
          </div>
        )}

        {/* More options — due date, salesperson, PO, payment notes. Delivery has its own card. */}
        <button
          type="button"
          className="si-more-options"
          onClick={() => setShowMore(v => !v)}
          aria-expanded={showMore}>
          <span style={{ fontSize: 15, lineHeight: 1, width: 12, textAlign: 'center' }}>{showMore ? '−' : '+'}</span>
          {showMore ? 'Hide options' : 'More options'}
          <span style={{ fontSize: 10, color: 'var(--text3)', fontWeight: 400 }}>due date · salesperson · PO · payment notes</span>
        </button>

        {showMore && (
          <div style={{ marginTop: 12 }}>
            <div className="si-fields si-extra-fields">
              <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>Due Date</div>
                <input type="date" className="form-input" value={form.dueDate} min={form.date || undefined}
                  onChange={e => setForm(f => ({ ...f, dueDate: e.target.value, dueManual: e.target.value ? '1' : '' }))} />
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 3 }}>
                  {form.dueManual ? 'Set by hand. Clear it to go back to the customer\'s credit period.'
                    : selectedCust ? (creditDaysOf(selectedCust) > 0 ? `Invoice date + ${creditDaysOf(selectedCust)} days, from the customer page.` : 'COD customer: due on the invoice date.') : 'Follows the customer\'s credit period.'}
                </div>
              </div>
              <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>Salesperson</div>
                {salespersonSelect}
                {spLocked && <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 3 }}>Locked to this customer's assigned salesperson</div>}
              </div>
            </div>

            <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px', marginBottom: 12 }}>
              <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
                Customer PO Reference <span style={{ color: 'var(--text3)', textTransform: 'none', letterSpacing: 0 }}>(optional)</span>
              </div>
              <input className="form-input" placeholder="e.g. PO-2026-0044"
                value={form.poRef} onChange={e => set('poRef', e.target.value)}
                style={{ fontFamily: 'var(--mono)' }} />
            </div>

            <div>
              <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 6 }}>Notes / Payment Instructions</div>
              <textarea className="form-input" rows={2} style={{ resize: 'none', fontSize: 12 }}
                placeholder="Bank details, payment reference…"
                value={form.notes} onChange={e => set('notes', e.target.value)} />
            </div>
          </div>
        )}
      </div>

      {/* ═══ STEP 3: PAYMENT RECEIVED AT ISSUE (OPTIONAL) ═════════════════ */}
      {/*
        Wholesale customers occasionally pay cash up-front. They are NOT
        cash sale walk-ins (Cash Sale is reserved for retail, CASH001 etc.)
        so the document still has to be a Sales Invoice — they're on the
        debtor list with credit terms and they want it on their statement.
        Capturing the receipt right here in the same posting means:
          • The PnL and bank balance reflect the money immediately
          • The invoice shows on the customer statement as PAID or PARTIAL
          • No "post invoice, then go to Cash Receipt, then search again"
            workflow that's easy to forget halfway through.
        Leave blank for normal credit invoices — this is purely additive.
      */}
      <div className="card" style={{ marginBottom: 14 }}>
        {/* Payment at issue is opt-in. Default credit invoices never see these
            fields — the checkbox reveals them only when money changes hands now. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div style={{ width: 3, height: 15, borderRadius: 2, background: 'var(--accent)', flexShrink: 0 }} />
            <div style={{ fontFamily: 'var(--display)', fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>Payment at Issue</div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 12, color: 'var(--text2)' }}>
            <input
              type="checkbox"
              checked={payingNow}
              onChange={e => {
                setPayingNow(e.target.checked)
                if (!e.target.checked) { set('paidNow', ''); set('paidDepositAccountId', ''); set('paidTransactionId', '') }
              }}
            />
            Customer is paying now (cash / M-Pesa / bank)
          </label>
        </div>

        {payingNow && (<div style={{ marginTop: 14 }}>

        <div style={{
          display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12,
          padding: '10px 12px', background: 'rgba(0,229,160,.06)',
          border: '1px solid rgba(0,229,160,.2)', borderRadius: 8,
          fontSize: 12, color: 'var(--text2)',
        }}>
          <svg width="14" height="14" fill="none" stroke="var(--green)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" style={{ flexShrink: 0, marginTop: 2 }}>
            <circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>
          </svg>
          <span>
            Leave the amount blank for a normal credit invoice. If the customer
            is paying now, type the amount — a matching <strong>Cash Receipt</strong> is
            posted automatically and the invoice shows as <strong>Paid</strong> or <strong>Partially Paid</strong>.
          </span>
        </div>

        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 12, padding: '10px 12px', background: 'rgba(217,119,6,.08)', border: '1px solid rgba(217,119,6,.3)', borderRadius: 8, fontSize: 12, color: 'var(--text2)', cursor: 'pointer' }}>
          <input type="checkbox" checked={form.holdForApproval} onChange={e => setForm(f => ({ ...f, holdForApproval: e.target.checked }))} style={{ marginTop: 2 }} />
          <span><strong>Paid in advance — hold for approval.</strong> The invoice still posts and deducts stock, but it will not appear in Dispatch until a CEO or admin confirms the money has hit the bank.</span>
        </label>

        <div className="si-fields si-payment-fields">
          <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
              Amount Paid Now (TZS)
            </div>
            <input
              type="number"
              className="form-input"
              placeholder={isMobile ? "0 = full credit" : "0 — leave blank for full credit"}
              value={form.paidNow}
              onChange={e => set('paidNow', e.target.value)}
              style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700 }}
              min={0}
              max={subtotal}
            />
            {/* Quick-fill buttons let the user pop common amounts without
                fiddly typing — "Full" is the typical wholesaler upfront case. */}
            {subtotal > 0 && (
              <div style={{ display: 'flex', gap: 4, marginTop: 6 }}>
                <button
                  type="button"
                  onClick={() => set('paidNow', subtotal.toString())}
                  style={{
                    fontSize: 10, padding: '3px 8px', borderRadius: 4,
                    border: '1px solid var(--accent)', background: 'var(--accent-dim)',
                    color: 'var(--accent)', cursor: 'pointer', fontWeight: 600,
                  }}>
                  Full ({tzs(subtotal)})
                </button>
                <button
                  type="button"
                  onClick={() => set('paidNow', Math.round(subtotal / 2).toString())}
                  style={{
                    fontSize: 10, padding: '3px 8px', borderRadius: 4,
                    border: '1px solid var(--border)', background: 'var(--surface)',
                    color: 'var(--text3)', cursor: 'pointer',
                  }}>
                  50%
                </button>
                <button
                  type="button"
                  onClick={() => { set('paidNow', ''); set('paidTransactionId', '') }}
                  style={{
                    fontSize: 10, padding: '3px 8px', borderRadius: 4,
                    border: '1px solid var(--border)', background: 'var(--surface)',
                    color: 'var(--text3)', cursor: 'pointer',
                  }}>
                  Clear
                </button>
              </div>
            )}
          </div>

          {/* On a phone, where the money goes and its reference only open once
              an amount is entered: before that both boxes are disabled anyway.
              Desktop keeps the three boxes side by side. */}
          {(!isMobile || parseFloat(form.paidNow || '0') > 0) && <>
          <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
              Deposit To {parseFloat(form.paidNow || '0') > 0 && <span style={{ color: 'var(--red)', textTransform: 'none', letterSpacing: 0 }}>*</span>}
            </div>
            <select
              className="form-input"
              value={form.paidDepositAccountId}
              onChange={e => set('paidDepositAccountId', e.target.value)}
              disabled={!(parseFloat(form.paidNow || '0') > 0)}
            >
              <option value="">{isMobile ? "— Select account —" : "— Select cash / M-Pesa / bank account —"}</option>
              {cashAccounts.map(a => (
                <option key={a.id} value={a.id}>{a.code} — {a.name}</option>
              ))}
            </select>
            {form.paidDepositAccountId && parseFloat(form.paidNow || '0') > 0 && (() => {
              const acc = cashAccounts.find(a => a.id === form.paidDepositAccountId)
              if (!acc) return null
              const method = deriveMethod(acc.code, acc.name)
              return (
                <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 4, fontFamily: 'var(--mono)' }}>
                  Method: <span style={{ color: 'var(--accent)' }}>{method.toUpperCase()}</span> (auto-detected)
                </div>
              )
            })()}
          </div>

          <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>
              Reference <span style={{ textTransform: 'none', letterSpacing: 0, color: 'var(--text3)' }}>(M-Pesa / cheque / TT no.)</span>
            </div>
            <input
              className="form-input"
              placeholder="e.g. QTA1BCD2EFG"
              value={form.paidTransactionId}
              onChange={e => set('paidTransactionId', e.target.value)}
              disabled={!(parseFloat(form.paidNow || '0') > 0)}
              style={{ fontFamily: 'var(--mono)', fontSize: 12 }}
            />
          </div>
          </>}
        </div>

        {/* Live status strip — tells the user exactly what will happen on post */}
        {parseFloat(form.paidNow || '0') > 0 && (() => {
          const paid = parseFloat(form.paidNow) || 0
          const balance = Math.max(0, subtotal - paid)
          const isFull = paid >= subtotal - 0.5
          const over = paid > subtotal + 0.5
          return (
            <div style={{
              marginTop: 12, padding: '10px 14px',
              background: over ? 'rgba(239,68,68,.08)' : isFull ? 'rgba(0,229,160,.08)' : 'rgba(234,179,8,.08)',
              border: `1px solid ${over ? 'var(--red)' : isFull ? 'var(--green)' : 'var(--yellow)'}`,
              borderRadius: 8, fontSize: 12, color: 'var(--text2)',
            }}>
              {over ? (
                <span style={{ color: 'var(--red)', fontWeight: 600 }}>
                  ⚠ Amount paid ({tzs(paid)}) exceeds invoice total ({tzs(subtotal)}). Reduce it, or post the invoice first then receive the extra via Cash Receipt as a credit on account.
                </span>
              ) : isFull ? (
                <span>
                  <span style={{ color: 'var(--green)', fontWeight: 700 }}>✓ Invoice will be marked PAID IN FULL.</span> A Cash Receipt for {tzs(paid)} will post alongside the invoice, both journals settle the AR.
                </span>
              ) : (
                <span>
                  <span style={{ color: 'var(--yellow)', fontWeight: 700 }}>Partial payment.</span> {tzs(paid)} will be received now; {tzs(balance)} remains as open AR on the customer's statement.
                </span>
              )}
            </div>
          )
        })()}
        </div>)}
      </div>

      {/* ═══ STEP 4: REVIEW & POST ══════════════════════════════════════════ */}
      <div className="card si-review voucher-review">
        <StepHeader num={4} title="Review & Post" helper="Check totals, then post to create the invoice, update AR, and deduct stock" />

        {selectedCust && !spLocked && (
          <label className="si-mobile-salesperson">
            <span>Salesperson</span>
            {salespersonSelect}
          </label>
        )}

        {/* Totals — right-aligned block */}
        <div style={{ maxWidth: 420, marginLeft: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '6px 0', color: 'var(--text2)' }}>
            <span>{vatEnabled ? 'Subtotal (ex VAT)' : 'Subtotal'}</span>
            <span style={{ fontFamily: 'var(--mono)' }}>{netRevenue.toLocaleString()}</span>
          </div>
          {vatEnabled && (
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '6px 0', color: 'var(--text2)' }}>
              <span>VAT {vatRate}%</span>
              <span style={{ fontFamily: 'var(--mono)' }}>{vat.toLocaleString()}</span>
            </div>
          )}
          <div className="si-review-total" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 8, paddingTop: 10, borderTop: '2px solid var(--accent)' }}>
            <span style={{ fontSize: 14, fontWeight: 800, textTransform: 'uppercase', letterSpacing: 0.5 }}>Total Due</span>
            <span style={{ fontFamily: 'var(--mono)', fontSize: 24, fontWeight: 800, color: 'var(--green)' }}>TZS {subtotal.toLocaleString()}</span>
          </div>

          {/* Paid-now summary appears whenever an advance payment is entered.
              Shows total → paid now → balance for a quick sanity check. */}
          {parseFloat(form.paidNow || '0') > 0 && (() => {
            const paid = parseFloat(form.paidNow) || 0
            const balance = Math.max(0, subtotal - paid)
            return (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, padding: '6px 0', color: 'var(--text2)', marginTop: 6 }}>
                  <span>Paid at issue</span>
                  <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)' }}>− {paid.toLocaleString()}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginTop: 4, paddingTop: 6, borderTop: '1px dashed var(--border)' }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: balance > 0.5 ? 'var(--yellow)' : 'var(--green)' }}>
                    {balance > 0.5 ? 'Balance Outstanding' : 'PAID IN FULL'}
                  </span>
                  <span style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700, color: balance > 0.5 ? 'var(--yellow)' : 'var(--green)' }}>
                    TZS {balance.toLocaleString()}
                  </span>
                </div>
              </>
            )
          })()}

          {/* Credit impact warning if applicable */}
          {selectedCust && selectedCust.credit_limit > 0 && availableCredit !== null && subtotal > availableCredit && (
            <div style={{ marginTop: 12, padding: '10px 12px', background: 'rgba(239,68,68,.08)', border: '1px solid var(--red)', borderRadius: 8, fontSize: 12 }}>
              <div style={{ fontWeight: 700, color: 'var(--red)', marginBottom: 4 }}>⚠ Credit limit exceeded</div>
              <div style={{ color: 'var(--text2)' }}>
                This invoice is {tzs(subtotal - availableCredit)} over the available credit. Posting will still succeed, but consider collecting an upfront payment or raising the credit limit first.
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Fixed on desktop, in the review flow on phones. */}
      <div className="si-post-bar voucher-post-bar">
        <div className="si-post-summary">
          <div>
            <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Invoice Total</div>
            <div style={{ fontFamily: 'var(--mono)', fontSize: 20, fontWeight: 800, color: 'var(--green)' }}>
              TZS {subtotal.toLocaleString()}
            </div>
          </div>
          {/* Show "Paid now / Balance" splits in the footer when an advance is entered */}
          {parseFloat(form.paidNow || '0') > 0 && (() => {
            const paid = parseFloat(form.paidNow) || 0
            const balance = Math.max(0, subtotal - paid)
            const isFull = balance <= 0.5
            return (
              <>
                <div className="si-post-divider" aria-hidden="true" />
                <div>
                  <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Paid Now</div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700, color: 'var(--accent)' }}>
                    {paid.toLocaleString()}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 9, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5 }}>
                    {isFull ? 'Status' : 'Balance'}
                  </div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700, color: isFull ? 'var(--green)' : 'var(--yellow)' }}>
                    {isFull ? 'PAID' : balance.toLocaleString()}
                  </div>
                </div>
              </>
            )
          })()}
          <div className="si-post-divider" aria-hidden="true" />
          <div className="si-post-status">
            {!selectedCust ? (
              <span style={{ color: 'var(--yellow)' }}>⚠ Pick a customer first</span>
            ) : lines.every(l => !l.productId) ? (
              <span style={{ color: 'var(--yellow)' }}>⚠ Add at least one product</span>
            ) : subtotal <= 0 ? (
              <span style={{ color: 'var(--yellow)' }}>⚠ Invoice total must be &gt; 0</span>
            ) : parseFloat(form.paidNow || '0') > subtotal + 0.5 ? (
              <span style={{ color: 'var(--red)' }}>⚠ Paid amount exceeds invoice total</span>
            ) : parseFloat(form.paidNow || '0') > 0 && !form.paidDepositAccountId ? (
              <span style={{ color: 'var(--yellow)' }}>⚠ Pick where the cash was deposited</span>
            ) : (
              <>
                <span style={{ color: 'var(--green)' }}>✓ Ready to post</span>
                <span style={{ color: 'var(--text3)', marginLeft: 8 }}>· {lines.filter(l => l.productId).length} line{lines.filter(l => l.productId).length === 1 ? '' : 's'}</span>
              </>
            )}
          </div>
        </div>
        <div className="si-post-action">
          <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', display: 'none' }} className="kbd-hint">
            Ctrl+Enter
          </div>
          <button
            className="btn btn-primary"
            onClick={post}
            disabled={!selectedCust || posting}
            style={{
              padding: '12px 24px', fontSize: 14, fontWeight: 800,
              opacity: (!selectedCust || posting) ? 0.5 : 1,
              cursor: (!selectedCust || posting) ? 'not-allowed' : 'pointer',
            }}>
            {posting
              ? 'Posting…'
              : parseFloat(form.paidNow || '0') >= subtotal - 0.5 && parseFloat(form.paidNow || '0') > 0
                ? 'Post Invoice + Receipt'
                : parseFloat(form.paidNow || '0') > 0
                  ? 'Post Invoice + Part Receipt'
                  : 'Post Invoice'}
          </button>
        </div>
      </div>
        </div>{/* /right summary rail */}
      </div>{/* /two-pane grid */}

      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>

    {/* ── INVOICE MODAL ────────────────────────────────────────────────── */}
    {showInvoice && lastInvoice && (
      <div className="voucher-modal-overlay voucher-document" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.88)', display: 'flex', flexDirection: 'column', zIndex: 9999 }}>
        <div className="voucher-mobile-toolbar" style={{ background: 'var(--surface)', borderBottom: '1px solid var(--border)', padding: '12px 24px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }}>
          <div style={{ fontFamily: 'var(--display)', fontSize: 14, fontWeight: 700 }}>
            Invoice — {lastInvoice.ref}
            {prints.info && prints.info.prints > 0 && (
              <span style={{ marginLeft: 12, fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--red)', fontWeight: 700 }}>
                {printSummary(prints.info.history)}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-primary" onClick={() => {
              const el = document.getElementById('malkia-invoice')
              if (!el) return
              // Read the active brand color so print CSS can flatten the
              // 3-color bottom gradient to this solid value.
              const brandColor = invoiceSettings?.primary_color || '#85c2be'
              const printRes = printHtmlDocument(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${invoiceFileBase()}</title>
                <link href="https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Mono:wght@500&family=Instrument+Sans:wght@600&display=swap" rel="stylesheet">
                <style>
                  /* Core reset */
                  *,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
                  body{display:flex;justify-content:center;padding:20px;background:#f0f0f0}

                  /* Force background colors to print in Chrome/Edge/Safari.
                     Without these, the teal hero banner and cream Account
                     Statement panel would render as plain white in the PDF. */
                  *{
                    -webkit-print-color-adjust:exact !important;
                    print-color-adjust:exact !important;
                    color-adjust:exact !important;
                  }

                  @media print{
                    body{background:#fff;padding:0;display:block}

                    /* PDF SIZE OPTIMIZATIONS:
                       Chrome rasterizes pages with complex patterns/gradients
                       into images, which explodes the PDF size from ~80KB
                       (vector) to ~500KB+ (raster). Stripping decorative
                       non-essentials lets Chrome keep the vector path. */

                    /* Hide the diagonal stripe overlay on the hero banner.
                       It's a repeating-linear-gradient Chrome embeds as an
                       image; invisible loss in PDF, major size drop. */
                    .no-print{display:none !important}

                    /* Flatten the 3-color gradient bottom bar to solid teal.
                       Uses the current brand color from invoice settings. */
                    .print-solid-bar{background:${brandColor} !important}

                    /* Remove Chrome's browser-inserted URL / date / page-number
                       headers and footers by zeroing page margin. The invoice
                       has its own internal padding so this still looks good. */
                    @page{size:A4;margin:0}
                  }
                </style>
              </head><body>${stampedInvoiceHtml(el.outerHTML, prints.info)}</body></html>`)
    if (!printRes.ok && printRes.error) alert(printRes.error)
    if (printRes.ok) prints.recordPrint()
            }} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
              {prints.info && prints.info.prints > 0 ? `Print copy ${prints.info.prints + 1}` : 'Print / PDF'}
            </button>

            {/* Save as PNG — generates a crisp image of the invoice for easy
                sharing on WhatsApp, social, or slide decks. Uses html2canvas
                loaded lazily from CDN (same pattern as ProformaInvoice). */}
            <button className="btn btn-ghost btn-sm" onClick={() => {
              const el = document.getElementById('malkia-invoice')
              if (!el) return
              showToast('Generating image…')
              const existing = (window as any).html2canvas
              const generate = () => {
                // Scroll the container to the top and pass explicit width+height
                // so html2canvas captures the ENTIRE invoice, not just the
                // viewport-visible portion. Without these options, if the
                // modal's scroll container has cropped the invoice, the
                // captured image only contains the top ~800px.
                const fullWidth = el.scrollWidth || el.offsetWidth
                const fullHeight = el.scrollHeight || el.offsetHeight
                const unstamp = stampForImage(el as HTMLElement, prints.info)
                ;(window as any).html2canvas(el, {
                  scale: 1.5,
                  useCORS: true,
                  backgroundColor: '#ffffff',
                  width: fullWidth,
                  height: fullHeight,
                  windowWidth: fullWidth,
                  windowHeight: fullHeight,
                  scrollX: 0,
                  scrollY: 0,
                })
                  .then((canvas: HTMLCanvasElement) => {
                    unstamp(); prints.recordPrint()
                    const link = document.createElement('a')
                    link.download = `${invoiceFileBase()}.png`
                    link.href = canvas.toDataURL('image/png')
                    link.click()
                    showToast('Image downloaded')
                  })
                  .catch(() => { unstamp(); showToast('Image generation failed', 'error') })
              }
              if (existing) {
                generate()
              } else {
                const script = document.createElement('script')
                script.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js'
                script.onload = generate
                script.onerror = () => showToast('Could not load image library', 'error')
                document.body.appendChild(script)
              }
            }} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                <circle cx="8.5" cy="8.5" r="1.5"/>
                <polyline points="21 15 16 10 5 21"/>
              </svg>
              Save PNG
            </button>
            {lastInvoice.customers?.whatsapp && (
              <button className="btn btn-ghost btn-sm" disabled={sending || waSent}
                style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#25D366', border: '1px solid rgba(37,211,102,.3)' }}
                onClick={async () => {
                  if (!lastInvoice) return
                  setSending(true)
                  try { await sendWhatsAppInvoicePdf(lastInvoice.ref); setWaSent(true) }
                  catch (e: any) { showToast(e?.message || 'WhatsApp send failed', 'error') }
                  finally { setSending(false) }
                }}>
                <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
                {sending ? 'Sending…' : waSent ? 'Sent ✓' : 'WhatsApp'}
              </button>
            )}
            <button className="btn btn-ghost" onClick={() => {
              setShowInvoice(false)
              setWaSent(false)
              // If we loaded this invoice in view mode, go back to the list we came from.
              // Otherwise (post-success modal), go to the vouchers hub.
              if (editVoucherId) {
                onClearEdit?.()
                onNav('sales-day-book')
              } else {
                onNav('vouchers')
              }
            }}>Close</button>
          </div>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', display: 'flex', justifyContent: 'center', alignItems: 'flex-start', padding: '32px 20px' }}>
          <div id="malkia-invoice">
            <MalkiaInvoice voucher={lastInvoice} settings={invoiceSettings || {
              company_name: 'Malkia Wellness Group Ltd', tagline: 'Reimagining Motherhood',
              address: 'Dar es Salaam, Tanzania', city: 'Dar es Salaam',
              phone: '+255 745 555999', email: 'support@malkia.co.tz', website: 'www.malkia.co.tz',
              tin: '174-205-078', vrn: '—', primary_color: '#85c2be',
              bank_name: 'NMB Bank', bank_account_name: 'Malkia Wellness Group Ltd',
              bank_account_number: '22510074972', bank_branch: 'Dar es Salaam Branch',
              show_bank_details: true, show_salesperson: true, show_vat_breakdown: true,
              show_outstanding_balance: true, show_payment_terms: true, show_notes: true,
              footer_note: 'Thank you for your business. Payment is due by the date shown above.',
              payment_note: 'Please quote the invoice number as payment reference.',
            }} />
          </div>
        </div>
      </div>
    )}
    </>
  )
}
