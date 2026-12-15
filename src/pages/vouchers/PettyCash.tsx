import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import { FG } from '../../components/FormHelpers'
import Toast from '../../components/Toast'
import { today, tzs } from '../../lib/utils'
import { validatePostingDate } from '../../lib/dateValidation'
import { useAuth } from '../../lib/useAuth'
import {
  loadNegativeCashPolicy, computeCashShortfall, evaluateCashPolicy,
  cashShortfallMessage, cashOverridePrompt, NEGATIVE_CASH_PERMISSION,
  type NegativeCashPolicy,
} from '../../lib/cashPolicy'
import { nextRef, insertJournalWithRetry } from '../../lib/refs'
import { checkApprovalRequired, submitForApproval, formatApprovalNotice, type ApprovalCheckResult } from '../../lib/useApproval'
import type { Page } from '../../lib/types'
import { getPettyCashCeiling, getExpenseVendorRules } from '../../lib/expenseSettings'
import { consumeExpensePrefill } from '../../lib/expensePrefill'
import CategorySelect from '../../components/CategorySelect'
import { rememberToast } from '../../lib/postedNotice'

interface Props { onNav: (p: Page) => void }
interface ExpLine { desc: string; amount: number; accountId: string }

export default function PettyCash({ onNav }: Props) {
  const { user, can, isSuperAdmin } = useAuth()
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success'|'error'>('success')
  const [posting, setPosting] = useState(false)
  const [expAccounts, setExpAccounts] = useState<{id:string;code:string;name:string}[]>([])
  const [pettyCashId, setPettyCashId] = useState('')
  const [pettyCashBal, setPettyCashBal] = useState(0)
  const [lines, setLines] = useState<ExpLine[]>([{ desc: '', amount: 0, accountId: '' }])
  const [form, setForm] = useState({ date: today(), ref: '', paidTo: '', notes: '' })
  const [ceiling, setCeiling] = useState<number | null>(null)
  const [suppliers, setSuppliers] = useState<{ id: string; name: string }[]>([])
  const [supplierId, setSupplierId] = useState('')
  const [requireVendor, setRequireVendor] = useState(false)
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  useEffect(() => { loadData() }, [])

  const [cashPolicy, setCashPolicy] = useState<NegativeCashPolicy>('allow')
  useEffect(() => { loadNegativeCashPolicy().then(setCashPolicy) }, [])

  const loadData = async () => {
    const [{ data: accts }, { data: petty }, newRef] = await Promise.all([
      // Liabilities included alongside expenses so petty cash can PAY DOWN a
      // liability — above all 2085 Delivery & Shipping Float for rider
      // payouts. Delivery money collected on sales sits in 2085 as a
      // liability (it is the riders' money, not income); paying it out as an
      // expense would leave the float permanently inflated and overstate
      // costs. CategorySelect groups them under their liability mains.
      supabase.from('accounts').select('id, code, name, category, parent_id, allow_direct_posting, sort_order').in('type', ['expense', 'liability']).eq('is_active', true).order('sort_order', { nullsFirst: false }).order('code'),
      supabase.from('accounts').select('id, balance').eq('code', '1040').single(),
      nextRef('petty_cash'),
    ])
    if (accts) setExpAccounts(accts)
    if (petty) { setPettyCashId(petty.id); setPettyCashBal(petty.balance || 0) }
    setForm(f => ({ ...f, ref: newRef }))
    getPettyCashCeiling().then(setCeiling)
    getExpenseVendorRules().then(r => setRequireVendor(r.pettyCash))
    supabase.from('suppliers').select('id, name').eq('is_active', true).order('name').then(({ data }) => data && setSuppliers(data))

    // Recurring "Pay now" hands off here. Prefill the first line + payee.
    const pre = consumeExpensePrefill()
    if (pre) {
      setForm(f => ({ ...f, paidTo: pre.payTo || f.paidTo }))
      if (pre.supplierId) setSupplierId(pre.supplierId)
      setLines([{ desc: pre.narration || pre.payTo || '', amount: pre.amount || 0, accountId: pre.expenseAccountId || '' }])
    }
  }

  const updateLine = (i: number, k: keyof ExpLine, v: string | number) => {
    const nl = [...lines]; nl[i] = { ...nl[i], [k]: v as never }; setLines(nl)
  }

  // Delivery & Shipping payouts from petty cash debit the SAME float account
  // (2085) the CashPayment chip locks to: this is riders' money we withheld
  // from delivery fees, not an expense. The per-line toggle exists because a
  // single petty cash voucher legitimately mixes a rider payout with soda
  // and stationery — a page-level chip could not.
  const floatAccount = expAccounts.find((a: any) => a.code === '2085')
  const toggleDeliveryLine = (i: number) => {
    if (!floatAccount) return
    const nl = [...lines]
    const isLocked = nl[i].accountId === floatAccount.id
    nl[i] = { ...nl[i], accountId: isLocked ? '' : floatAccount.id }
    setLines(nl)
  }
  const total = lines.reduce((s, l) => s + (l.amount || 0), 0)
  const vendorMissing = requireVendor && !supplierId
  const showToast = (msg: string, type: 'success'|'error' = 'success') => { rememberToast(msg, type); setToast(msg); setToastType(type) }

  // ─── Live approval pre-check ──────────────────────────────────────────
  // Run checkApprovalRequired whenever the total changes so the UI can
  // tell the cashier ahead of time that this expense will need approval.
  // The check is cheap (single Supabase row lookup) and debounced via a
  // 250ms timer to avoid hammering the DB while she's still typing.
  // Result drives the pre-submit banner + the button label below — no
  // surprise "Access Denied"-feel padlock at posting time.
  const [approvalCheck, setApprovalCheck] = useState<ApprovalCheckResult | null>(null)
  useEffect(() => {
    if (total <= 0) { setApprovalCheck(null); return }
    let cancelled = false
    const t = setTimeout(async () => {
      const res = await checkApprovalRequired('petty_cash', { value: total })
      if (!cancelled) setApprovalCheck(res)
    }, 250)
    return () => { cancelled = true; clearTimeout(t) }
  }, [total])

  const canBypassApproval = (approvalCheck?.superAdminBypass ?? false) && isSuperAdmin()
  const needsApproval = !!approvalCheck?.requiresApproval && !!approvalCheck?.blockPosting && !canBypassApproval
  const approvalNotice = approvalCheck ? formatApprovalNotice(approvalCheck) : ''

  // Reset the form after a successful post or submission — keeps the
  // cashier on the same page with a fresh ref, ready to log the next
  // expense. Replaces the old onNav('approvals') redirect which sent
  // her to an approver-only page she couldn't access.
  const resetForm = async () => {
    const newRef = await nextRef('petty_cash')
    setForm({ date: today(), ref: newRef, paidTo: '', notes: '' })
    setLines([{ desc: '', amount: 0, accountId: '' }])
    setApprovalCheck(null)
  }

  const post = async () => {
    if (!form.paidTo.trim()) { showToast('Paid to is required', 'error'); return }
    if (requireVendor && !supplierId) { showToast('A vendor is required for petty cash. Select a supplier.', 'error'); return }
    if (lines.every(l => !l.desc || !l.amount)) { showToast('Add at least one expense line', 'error'); return }
    if (lines.some(l => l.amount > 0 && !l.accountId)) { showToast('Select expense account for each line', 'error'); return }
    if (ceiling != null && total > ceiling) {
      showToast(`Over ${total.toLocaleString()} exceeds the petty cash ceiling of ${ceiling.toLocaleString()}. Use Cash Payment instead.`, 'error')
      return
    }
    if (!pettyCashId) { showToast('Petty Cash account (1040) not found', 'error'); return }
    if (!form.ref) { showToast('Reference number not generated', 'error'); return }
    if (!user) { showToast('You must be signed in', 'error'); return }
    const dateCheck = await validatePostingDate(form.date, isSuperAdmin())
    if (!dateCheck.allowed) { showToast(dateCheck.error || 'Date not allowed', 'error'); return }

    // ─── Approval gate ─────────────────────────────────────────────────
    // We already have a cached approval pre-check from the live useEffect
    // above. Re-run it here as a safety net (in case approval rules
    // changed mid-session) so we never submit something that no longer
    // needs approval, or vice versa.
    const check = await checkApprovalRequired('petty_cash', { value: total })
    const canBypass = check.superAdminBypass && isSuperAdmin()
    if (check.requiresApproval && check.blockPosting && !canBypass) {
      await submitPettyCashForApproval(check.reason || 'Approval required')
      return
    }


    // ─── Overdraw gate ─────────────────────────────────────────────────
    // 1040 is the account that once reached minus fifteen million because
    // nothing ever said no. Now something says no, or asks for the override.
    {
      const shortfall = computeCashShortfall({ id: pettyCashId!, code: '1040', name: 'Petty Cash', balance: pettyCashBal }, total)
      const canOverride = can(NEGATIVE_CASH_PERMISSION) || isSuperAdmin()
      const verdict = evaluateCashPolicy(shortfall, cashPolicy, canOverride, false)
      if (verdict === 'blocked' && shortfall) { showToast(cashShortfallMessage(shortfall, cashPolicy, canOverride), 'error'); return }
      if (verdict === 'needs_override' && shortfall) { if (!window.confirm(cashOverridePrompt(shortfall))) return }
    }
    setPosting(true)
    try {
      const { data: jRaw, error: jErr } = await insertJournalWithRetry({
        ref: form.ref, posting_date: form.date,
        description: `Petty Cash — ${form.paidTo}`,
        journal_type: 'petty_cash', source_type: 'petty_cash', source_ref: form.ref,
        posted_by: user.full_name, status: 'posted',
      })  
      if (jErr || !jRaw) throw new Error(jErr?.message || "Journal insert failed")
      const j = jRaw

      const jLines: any[] = []
      let ln = 1
      for (const line of lines) {
        if (!line.amount || !line.accountId) continue
        jLines.push({ journal_id: j.id, line_number: ln++, account_id: line.accountId, description: line.desc, debit: line.amount, credit: 0 })
      }
      jLines.push({ journal_id: j.id, line_number: ln, account_id: pettyCashId, description: `Petty cash out — ${form.paidTo}`, debit: 0, credit: total })

      const { error: jlErr } = await supabase.from('journal_lines').insert(jLines)
      if (jlErr) throw new Error(jlErr.message)

      await Promise.all(jLines.map(l => supabase.rpc('update_account_balance', { p_account_id: l.account_id, p_debit: l.debit, p_credit: l.credit })))

      await supabase.from('vouchers').insert({
        ref: form.ref, type: 'petty_cash', posting_date: form.date,
        description: `Petty Cash — ${form.paidTo}`, total_amount: total,
        status: 'posted', journal_id: j.id, posted_by: user.full_name, notes: form.notes, supplier_id: supplierId || null,
      })

      showToast(`${form.ref} posted · Dr Expense / Cr Petty Cash (1040) · TZS ${total.toLocaleString()}`)
      setTimeout(() => onNav('vouchers'), 1500)
    } catch (err: any) {
      console.error(err); showToast(err.message || 'Something went wrong', 'error')
    } finally { setPosting(false) }
  }

  // ─── Approval submission ───────────────────────────────────────────────
  const submitPettyCashForApproval = async (reason: string) => {
    if (!user) return
    setPosting(true)
    try {
      const { data: voucher, error: vErr } = await supabase.from('vouchers').insert({
        ref: form.ref, type: 'petty_cash', posting_date: form.date,
        description: `Petty Cash — ${form.paidTo}`, total_amount: total,
        status: 'pending_approval', posted_by: user.full_name, notes: form.notes, supplier_id: supplierId || null,
      }).select('id').single()
      if (vErr) throw new Error('Pending voucher: ' + vErr.message)

      const snapshot = {
        form: { date: form.date, ref: form.ref, paidTo: form.paidTo, notes: form.notes },
        lines: lines
          .filter(l => l.amount > 0 && l.accountId)
          .map(l => ({ desc: l.desc, amount: l.amount, accountId: l.accountId })),
        total,
      }

      const res = await submitForApproval({
        typeCode: 'petty_cash',
        referenceType: 'voucher',
        referenceId: voucher!.id,
        referenceNumber: form.ref,
        summary: `Petty cash to ${form.paidTo} · ${snapshot.lines.length} line(s)`,
        requestedValue: total,
        payload: snapshot,
        requestedBy: user.id,
      })
      if (!res.success) {
        await supabase.from('vouchers').delete().eq('id', voucher!.id)
        throw new Error(res.error || 'Submission failed')
      }

      // Success toast: name the approver if we know them so the cashier
      // knows exactly who to chase. Stay on the page (clean form) so she
      // can immediately log another expense — DO NOT redirect to the
      // /approvals page, which is approver-only and would slap her with
      // an Access Denied screen.
      const approverPhrase = res.assignedToName
        ? ` · Sent to ${res.assignedToName}`
        : ''
      showToast(`Submitted for approval · ${reason}${approverPhrase}`, 'success')
      setTimeout(() => resetForm(), 1500)
    } catch (e: any) {
      showToast(e.message || 'Submission failed', 'error')
    } finally {
      setPosting(false)
    }
  }

  return (
    <VoucherPage title="Petty Cash Expense" icon="" subtitle="Small office expenses from petty cash float" color="rgba(255,211,42,.12)"
      onPost={post}
      postDisabled={(ceiling != null && total > ceiling) || vendorMissing}
      postDisabledReason={ceiling != null && total > ceiling ? `Over the ${ceiling.toLocaleString()} petty cash ceiling — use Cash Payment` : vendorMissing ? 'A vendor is required — select one' : undefined}
      postLabel={
        posting
          ? (needsApproval ? 'Submitting…' : 'Posting…')
          : needsApproval ? 'Submit for Approval' : 'Post Expense'
      }
      journalNote="Dr Expense Account(s) · Cr Petty Cash (1040)">

      {ceiling != null && total > ceiling && (
        <div style={{ marginBottom: 16, padding: '10px 12px', borderRadius: 10, fontSize: 12, background: 'rgba(255,71,87,.10)', border: '1px solid rgba(255,71,87,.4)', color: 'var(--red, #dc2626)' }}>
          {total.toLocaleString()} exceeds the petty cash ceiling of {ceiling.toLocaleString()}. This must be a Cash Payment.
        </div>
      )}
      {vendorMissing && (
        <div style={{ marginBottom: 16, padding: '10px 12px', borderRadius: 10, fontSize: 12, background: 'rgba(255,71,87,.10)', border: '1px solid rgba(255,71,87,.4)', color: 'var(--red, #dc2626)' }}>
          A vendor is required for petty cash. Select one above.
        </div>
      )}

      {/* Pre-submit approval notice — appears whenever the entered total
          crosses a configured threshold. Tells the cashier ahead of time
          what will happen on post, so the workflow feels intentional
          instead of "I tried something and the system shouted at me." */}
      {needsApproval && approvalNotice && (
        <div style={{
          background: 'rgba(255,211,42,.08)',
          border: '1px solid rgba(255,211,42,.4)',
          borderRadius: 'var(--r)', padding: '12px 14px',
          marginBottom: 16,
          display: 'flex', alignItems: 'flex-start', gap: 10,
        }}>
          <svg width="18" height="18" fill="none" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" style={{ flexShrink: 0, marginTop: 1 }}>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
            <line x1="12" y1="9" x2="12" y2="13"/>
            <line x1="12" y1="17" x2="12.01" y2="17"/>
          </svg>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', marginBottom: 4 }}>
              This expense needs approval
            </div>
            <div style={{ fontSize: 12, color: 'var(--text2)', lineHeight: 1.5 }}>
              {approvalNotice} Click <strong>Submit for Approval</strong> below — your manager will be notified and the
              entry will appear in your voucher list once they approve it.
            </div>
          </div>
        </div>
      )}

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row">
          <FG label="Ref"><input className="form-input" value={form.ref} readOnly style={{ fontFamily: 'var(--mono)', fontWeight: 700, background: 'var(--surface2)', cursor: 'default', color: 'var(--accent)' }} /></FG>
          <FG label="Date" req><input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} /></FG>
        </div>
        <div className="form-row">
          <FG label="Paid To" req><input className="form-input" placeholder="e.g. Office supplies shop" value={form.paidTo} onChange={e => set('paidTo', e.target.value)} /></FG>
          <FG label={requireVendor ? 'Vendor' : 'Vendor (optional)'} req={requireVendor}>
            <select className="form-input" value={supplierId} onChange={e => setSupplierId(e.target.value)} style={vendorMissing ? { borderColor: 'var(--red)' } : undefined}>
              <option value="">{requireVendor ? '— Select a vendor —' : '— None —'}</option>
              {suppliers.map(sp => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
            </select>
          </FG>
        </div>
        <div className="form-row">
          <FG label="Submitted By">
            <input className="form-input" readOnly value={user?.full_name || ''} style={{ background: 'var(--surface2)', cursor: 'default' }} />
          </FG>
        </div>
        <FG label="Notes"><input className="form-input" placeholder="Purpose of expense" value={form.notes} onChange={e => set('notes', e.target.value)} /></FG>
      </div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
          <div className="card-title">Expense Lines</div>
          <div style={{ background: 'var(--surface2)', border: `1px solid ${pettyCashBal < total ? 'var(--red)' : 'var(--green)'}`, borderRadius: 'var(--r)', padding: '6px 14px', fontFamily: 'var(--mono)', fontSize: 12 }}>
            Petty Cash Balance: <span style={{ color: pettyCashBal < total ? 'var(--red)' : 'var(--green)', fontWeight: 700 }}>{tzs(pettyCashBal)}</span>
          </div>
        </div>
        {lines.map((line, i) => (
          <div className="mobile-line-grid" key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 140px auto', gap: 8, marginBottom: 8, alignItems: 'center' }}>
            <label className="mobile-voucher-field mobile-full-field"><span className="mobile-field-caption">Description</span><input className="form-input" style={{ fontSize: 12 }} placeholder={floatAccount && line.accountId === floatAccount.id ? 'Rider / shipping company name' : 'Description'} value={line.desc} onChange={e => updateLine(i, 'desc', e.target.value)} /></label>
            <div className="mobile-voucher-field"><span className="mobile-field-caption">Account</span><div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              {floatAccount && line.accountId === floatAccount.id ? (
                <input className="form-input" value="2085 — Delivery & Shipping Float" readOnly
                  style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)', flex: 1 }} />
              ) : (
                <CategorySelect accounts={expAccounts} value={line.accountId} onChange={v => updateLine(i, 'accountId', v)} placeholder="— Expense / liability —" className="form-input" style={{ fontSize: 12, flex: 1 }} />
              )}
              {floatAccount && (
                <button type="button" title={line.accountId === floatAccount.id ? 'Unlock — pick a different account' : 'Rider payout — lock this line to the Delivery & Shipping Float'}
                  className={`btn btn-sm ${line.accountId === floatAccount.id ? 'btn-primary' : 'btn-ghost'}`}
                  style={{ whiteSpace: 'nowrap', fontSize: 11, padding: '4px 8px' }}
                  onClick={() => toggleDeliveryLine(i)}>D&S</button>
              )}
            </div></div>
            <label className="mobile-voucher-field"><span className="mobile-field-caption">Amount (TZS)</span><input type="number" className="form-input" style={{ fontFamily: 'var(--mono)', textAlign: 'right' }} placeholder="Amount" value={line.amount || ''} onChange={e => updateLine(i, 'amount', parseFloat(e.target.value) || 0)} /></label>
            {lines.length > 1 && <button onClick={() => setLines(lines.filter((_, idx) => idx !== i))} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)', fontSize: 16 }}>×</button>}
          </div>
        ))}
        <button className="btn btn-ghost btn-sm" onClick={() => setLines([...lines, { desc: '', amount: 0, accountId: '' }])}>+ Add line</button>
        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 0 0', borderTop: '1px solid var(--border)', marginTop: 12 }}>
          <span style={{ fontWeight: 600 }}>Total</span>
          <span style={{ fontFamily: 'var(--mono)', fontWeight: 700, color: pettyCashBal < total ? 'var(--red)' : 'var(--green)' }}>{tzs(total)}</span>
        </div>
        {pettyCashBal < total && <div style={{ fontSize: 11, color: 'var(--red)', marginTop: 6 }}>Exceeds petty cash balance. Replenishment required after posting.</div>}
      </div>
      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>
  )
}
