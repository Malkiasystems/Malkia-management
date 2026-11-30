/**
 * CashSale posting logic
 * Extracted from CashSale.tsx — contains post() and updateVoucher()
 * These are pure async functions that receive all data as arguments
 *
 * EDIT BEHAVIOUR (important):
 * Editing a cash sale follows the "reverse + repost" pattern.
 * On every update we:
 *   1. Reverse the old journal lines (subtract their balance impact)
 *   2. Delete the old journal_lines and voucher_lines
 *   3. Restore old stock, then re-deduct based on new lines
 *   4. Update the voucher header — payment_method AND payment_split together
 *   5. Re-post fresh journal_lines and re-roll account balances
 * This keeps the trial balance, payment_split, and the displayed
 * payment_method label permanently in sync — none of them can drift
 * independently when a cashier edits a voucher.
 */

import { supabase } from './supabase'
import { today } from './utils'
import { PAYMENT_METHODS } from './cashSaleTypes'
import type { DBProduct, SaleLine, SplitLine, PaymentMethod } from './cashSaleTypes'
import type { Bundle } from './useBundles'
import { checkReference, learnRefShape } from './refGuard'

// ─── Shared helpers (single source of truth for create + edit) ─────────────

/**
 * Build the payment_method display label.
 * Used by both create and edit so the label is computed identically.
 */
function buildPaymentLabel(
  isSplit: boolean,
  splitLines: SplitLine[],
  currentMethod: PaymentMethod
): string {
  if (!isSplit) return currentMethod.label
  const parts = splitLines
    .map(l => PAYMENT_METHODS.find(m => m.id === l.methodId)?.label || l.methodId)
  return [...parts, currentMethod.label].join(' + ')
}

/**
 * Build the payment_split JSONB { methodLabel: amount }.
 * Used by both create and edit. Never call inline — always use this
 * so that payment_split and payment_method can never desync.
 */
function buildPaymentSplit(
  isSplit: boolean,
  total: number,
  totalSplitPaid: number,
  splitLines: SplitLine[],
  currentMethod: PaymentMethod
): Record<string, number> {
  const result: Record<string, number> = {}
  if (isSplit) {
    const primaryAmount = total - totalSplitPaid
    if (primaryAmount > 0) result[currentMethod.label] = primaryAmount
    for (const sl of splitLines) {
      if (!sl.amount) continue
      const m = PAYMENT_METHODS.find(pm => pm.id === sl.methodId)
      const label = m?.label || sl.methodId
      result[label] = (result[label] || 0) + sl.amount
    }
  } else {
    result[currentMethod.label] = total
  }
  return result
}

/**
 * Build the cash-receipt journal lines for a sale (debits to cash/bank/M-Pesa).
 * Excludes revenue, COGS, inventory — those are appended by the caller.
 */
function buildReceiptJournalLines(args: {
  journalId: string
  startLineNumber: number
  isPOD: boolean
  autoReceipt: boolean
  isSplit: boolean
  total: number
  totalSplitPaid: number
  splitLines: SplitLine[]
  currentMethod: PaymentMethod
  accountMap: Record<string, string>
  paymentRef: string
  custName: string
  ref: string
  deliveryTotal: number
  delivFloatId: string | null | undefined
  arId: string | undefined
}): { lines: any[]; nextLineNumber: number } {
  const lines: any[] = []
  let ln = args.startLineNumber

  if (!args.isPOD && args.autoReceipt) {
    const primaryAcctId = args.accountMap[args.currentMethod.accountCode]
    if (!primaryAcctId) {
      throw new Error(
        `Payment account not found for ${args.currentMethod.label} (code: ${args.currentMethod.accountCode}). Check Chart of Accounts.`
      )
    }

    // primaryAmount = what the PRIMARY payment method actually received.
    // Non-split  → the whole total goes to the primary method.
    // Split      → total minus what the secondary split lines collected.
    //
    // IMPORTANT: args.total already includes deliveryTotal (computed upstream
    // as `subtotal + deliveryTotal`). The credit side of this journal posts a
    // separate `Delivery float (2085)` line for deliveryTotal, which exactly
    // balances the delivery portion already inside `total` on the debit side.
    // We must NOT push an additional delivery debit line here — doing so was
    // the bug that left every cash sale with a delivery fee out of balance by
    // exactly `deliveryTotal`.
    const primaryAmount = args.isSplit ? args.total - args.totalSplitPaid : args.total

    // Only push a primary-method debit if it actually received money.
    // Previously the fallback `primaryAmount > 0 ? primaryAmount : args.total`
    // re-debited the full total when a split fully allocated to secondary
    // methods (primaryAmount === 0), producing a debit side that was double
    // the credit side. We now skip the line entirely in that case.
    if (primaryAmount > 0) {
      lines.push({
        journal_id: args.journalId, line_number: ln++,
        account_id: primaryAcctId,
        description: `${args.currentMethod.label}${args.paymentRef ? ' · ' + args.paymentRef : ''} — ${args.custName}`,
        debit: primaryAmount, credit: 0,
      })
    }

    for (const sl of args.splitLines) {
      if (!sl.accountId || !sl.amount) continue
      const m = PAYMENT_METHODS.find(pm => pm.id === sl.methodId)
      lines.push({
        journal_id: args.journalId, line_number: ln++,
        account_id: sl.accountId,
        description: `${m?.label || sl.methodId}${sl.ref ? ' · ' + sl.ref : ''} — ${args.custName}`,
        debit: sl.amount, credit: 0,
      })
    }
  } else if (args.isPOD && args.arId) {
    lines.push({
      journal_id: args.journalId, line_number: ln++,
      account_id: args.arId,
      description: `POD — ${args.custName} — ${args.ref}`,
      debit: args.total, credit: 0,
    })
  }

  return { lines, nextLineNumber: ln }
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface PostParams {
  requestId?: string
  // Salesperson (hrm_employees.id). Required by the DB trigger to post; may
  // differ from the logged-in user (userName/userId stay the LOGGER).
  salespersonId: string | null
  // Form state
  newCustName: string
  waInput: string
  lines: SaleLine[]
  dbProducts: DBProduct[]
  selectedCust: { id: string; crown_points: number; balance: number; whatsapp: string; pregnancy_stage: string; name: string } | null
  // Cashier ticked "mteja hataki ujumbe": sets customers.no_contact=true.
  // Undefined leaves the column untouched; it is never un-set from the till.
  noContact?: boolean
  // Payment
  isPOD: boolean
  autoReceipt: boolean
  selectedMethod: string
  isSplit: boolean
  splitLines: SplitLine[]
  paymentRef: string
  accountMap: Record<string, string>
  // Delivery
  townDelivery: string
  upcountryShipping: string
  deliveryAccountId: string
  // Location
  locationCode: string
  locations: { id: string; code: string; name: string }[]
  // Settings
  invSettings: any
  // Auth
  userName: string
  userId?: string
  // Bundle
  appliedBundle: Bundle | null
  // Computed
  subtotal: number
  total: number
  crownPoints: number
  deliveryTotal: number
  riderId?: string | null
  riderName?: string | null
  deliveryDestination?: string | null
  upcountryBus?: string | null
  // 19 Oct: when the ref guard says 'warn', posting stops with
  // needsRefReview so the UI can ask the cashier; a retry with
  // refWarnAccepted=true posts and records the override on the voucher.
  refWarnAccepted?: boolean
  totalSplitPaid: number
  // Optional customer context (TTC / pregnancy / postpartum) captured at till.
  // Skipped fields are not written; not provided = no change to existing.
  customerContext?: {
    stage_path?:    'ttc' | 'pregnant' | 'postpartum' | null
    ttc_duration?:  string | null
    edd?:           string | null
    delivery_date?: string | null
    notes?:         string | null
  }
  // Optional Malkia Ambassador referral applied at the till.
  // referralCode is the trimmed/uppercased code; referralBenefit is the
  // preview returned by apply_referral_code (shape + amount + referrer).
  // When present, cashSalePost will:
  //   - add a discount journal line (Dr 4040 Sales Discounts) for percent/flat
  //   - add a giveaway voucher_line + Dr 5081 Marketing Expense for free-item
  //   - call record_referral_use(...) after the voucher posts to:
  //       atomically increment uses_count, create the credited referrals row,
  //       and award Crown points to the referrer
  referralCode?: string | null
  referralBenefit?: {
    referrer_id: string
    referrer_name: string
    benefit_shape: 'discount_pct' | 'discount_tzs' | 'free_item'
    benefit_amount?: number
    benefit_percent?: number
    free_product_id?: string
    free_product_name?: string
  } | null
}

export interface PostResult {
  success: boolean
  ref?: string
  error?: string
  replayed?: boolean
  receiptData?: any
  isPOD?: boolean
}

// ─── CREATE ────────────────────────────────────────────────────────────────

export async function postCashSale(params: PostParams): Promise<PostResult> {
  const {
    salespersonId,
    newCustName, waInput, lines, dbProducts, selectedCust, noContact,
    isPOD, selectedMethod, isSplit, splitLines, paymentRef, accountMap,
    deliveryAccountId,
    locationCode, invSettings, userName, userId, appliedBundle,
    subtotal, total, crownPoints, deliveryTotal, totalSplitPaid, riderId, riderName, deliveryDestination, upcountryBus, refWarnAccepted,
    customerContext,
    referralCode, referralBenefit,
  } = params

  const currentMethod = PAYMENT_METHODS.find(m => m.id === selectedMethod)!

  // Validations
  if (!newCustName.trim()) return { success: false, error: 'Customer name required' }
  if (!salespersonId) return { success: false, error: 'Select a salesperson before posting' }
  if (lines.every(l => !l.productId)) return { success: false, error: 'Add at least one product' }

  if (invSettings?.block_sell_below_cost) {
    for (const line of lines) {
      if (!line.productId || !line.price) continue
      const prod = dbProducts.find(p => p.id === line.productId)
      // Effective price = net amount per unit AFTER any line-level discount.
      // We check this rather than line.price so a deep discount that pushes
      // the unit price below cost is also caught.
      const effectivePrice = line.qty > 0 ? line.amount / line.qty : line.price
      if (prod && effectivePrice < prod.cost_price) return { success: false, error: `Selling ${prod.name} below cost price (effective TZS ${Math.round(effectivePrice).toLocaleString()} vs cost TZS ${prod.cost_price.toLocaleString()}). Adjust price/discount or change settings.` }
    }
  }
  if (invSettings?.warn_below_min_margin) {
    for (const line of lines) {
      if (!line.productId || !line.price) continue
      const prod = dbProducts.find(p => p.id === line.productId)
      if (prod && prod.selling_price > 0) {
        // Same reasoning — check the effective unit price after discount.
        const effectivePrice = line.qty > 0 ? line.amount / line.qty : line.price
        const margin = effectivePrice > 0 ? ((effectivePrice - prod.cost_price) / effectivePrice) * 100 : 0
        if (margin < (invSettings.global_min_margin || 0)) return { success: false, error: `Warning: ${prod.name} margin is ${Math.round(margin)}% — below minimum ${invSettings.global_min_margin}%` }
      }
    }
  }
  if (!isPOD && !isSplit && currentMethod.showRef && !paymentRef.trim()) {
    return { success: false, error: `Please enter the ${currentMethod.label} transaction reference number` }
  }

  const postingDate = today()

  // Reference guard on the money-in side of a cash sale (M-Pesa / bank /
  // POS references). Since 19 Oct a 'warn' is a question, not a wall: the
  // UI asks the cashier, and an accepted override is stamped into the
  // voucher notes below. 'deny' (true duplicates) still blocks absolutely.
  let refOverrideNote = ''
  if (!isPOD && !isSplit && currentMethod.showRef && paymentRef.trim()) {
    const guardAcctId = accountMap[currentMethod.accountCode]
    if (guardAcctId) {
      const g = await checkReference({
        depositAccountId: guardAcctId, paymentRef: paymentRef.trim(),
        amount: total, postingDate,
        // The customer row is upserted later in this function, so the
        // same-customer-same-day twin check is skipped here; the ref
        // checks themselves don't need it.
        customerId: selectedCust?.id || null,
      })
      if (g.verdict === 'deny') return { success: false, error: g.reasons[0] }
      if (g.verdict === 'warn' && !refWarnAccepted) {
        // Warn means "a human must decide", not "the sale is impossible".
        return { success: false, needsRefReview: true, error: `NEEDS REVIEW: ${g.reasons[0]}` } as any
      }
      if (g.verdict === 'warn' && refWarnAccepted) {
        refOverrideNote = `Ref accepted by cashier despite review: ${g.reasons[0]}`
      }
    }
  }

  try {
    // Build context fields if cashier captured anything this sale.
    // Stage_path null/undefined = nothing captured; leave existing fields as-is.
    const ctxPayload: Record<string, any> = {}
    if (customerContext?.stage_path) {
      // Mark as captured + stamp who/when
      ctxPayload.context_status      = 'captured'
      if (userId) ctxPayload.context_captured_by = userId

      if (customerContext.stage_path === 'ttc' && customerContext.ttc_duration) {
        ctxPayload.ttc_duration  = customerContext.ttc_duration
        ctxPayload.edd           = null
        ctxPayload.delivery_date = null
      } else if (customerContext.stage_path === 'pregnant' && customerContext.edd) {
        ctxPayload.edd               = customerContext.edd
        ctxPayload.edd_source        = 'first_purchase'
        ctxPayload.ttc_duration      = null
        ctxPayload.delivery_date     = null
      } else if (customerContext.stage_path === 'postpartum' && customerContext.delivery_date) {
        ctxPayload.delivery_date = customerContext.delivery_date
        ctxPayload.ttc_duration  = null
        // Don't clear edd — historical EDD has audit value even after birth
      }

      // Notes only carried for the edit view (per Joe's preference: notes are
      // back-office responsibility for first-time captures)
      if (customerContext.notes !== undefined) {
        ctxPayload.internal_notes = customerContext.notes
      }
    }

    const discount = referralCode && referralBenefit
      ? Math.min(subtotal + deliveryTotal, referralBenefit.benefit_shape === 'discount_pct'
        ? Math.round((subtotal + deliveryTotal) * (referralBenefit.benefit_percent || 0) / 100)
        : referralBenefit.benefit_shape === 'discount_tzs' ? referralBenefit.benefit_amount || 0 : 0)
      : 0
    const items = lines.filter(l => l.productId).map(l => ({
      product_id: l.productId, qty: l.qty, price: l.price, amount: l.amount, gift: false,
    }))
    if (referralCode && referralBenefit?.benefit_shape === 'free_item' && referralBenefit.free_product_id) {
      items.push({ product_id: referralBenefit.free_product_id, qty: 1, price: 0, amount: 0, gift: true })
    }
    const primaryPaid = isSplit ? total - totalSplitPaid : total
    const payments = isPOD ? [] : [
      ...(primaryPaid > 0 ? [{ account_id: accountMap[currentMethod.accountCode], amount: primaryPaid, label: currentMethod.label + (paymentRef ? ' · ' + paymentRef : '') }] : []),
      ...(isSplit ? splitLines.filter(l => l.amount > 0).map(l => ({
        account_id: l.accountId, amount: l.amount, label: (PAYMENT_METHODS.find(m => m.id === l.methodId)?.label || l.methodId) + (l.ref ? ' · ' + l.ref : ''),
      })) : []),
    ]
    const notes = [
      deliveryTotal > 0 ? `Delivery: TZS ${deliveryTotal.toLocaleString()}` : '',
      deliveryDestination ? 'To: ' + deliveryDestination : '', upcountryBus ? 'Bus: ' + upcountryBus : '',
      riderName ? 'Rider: ' + riderName : '', refOverrideNote, currentMethod.id === 'pos' ? 'POS Card payment' : '',
      paymentRef ? 'Ref: ' + paymentRef : '',
    ].filter(Boolean).join(' · ')
    const { data: posted, error } = await supabase.rpc('post_cash_sale', { p: {
      request_id: params.requestId || crypto.randomUUID(), date: postingDate, customer_name: newCustName.trim(),
      customer_id: selectedCust?.id || null, phone: waInput.replace(/[\s+\-()]/g, ''), points: crownPoints,
      no_contact: !!noContact, context: ctxPayload, salesperson_id: salespersonId, location_code: locationCode,
      subtotal, total, posted_by: userName, discount, pod: isPOD, lines: items, payments,
      payment_label: buildPaymentLabel(isSplit, splitLines, currentMethod),
      payment_split: buildPaymentSplit(isSplit, total, totalSplitPaid, splitLines, currentMethod),
      deposit_account_id: !isPOD && currentMethod.showRef ? accountMap[currentMethod.accountCode] : null,
      payment_ref: paymentRef || null, ref_override: !!refWarnAccepted, delivery_fee: deliveryTotal,
      delivery_account_id: deliveryAccountId || null, rider_id: riderId || null, rider_name: riderName || null,
      destination: deliveryDestination || null, bus: upcountryBus || null, notes, bundle_id: appliedBundle?.id || null,
      referral_code: referralBenefit ? referralCode || null : null, referral_shape: referralBenefit?.benefit_shape || null,
    } })
    if (error || !posted?.ref) throw new Error(error?.message || 'Could not confirm the sale. Retry this same sale.')
    const ref: string = posted.ref
    if (!posted.replayed && !isPOD) {
      if (!isSplit && currentMethod.showRef && accountMap[currentMethod.accountCode] && paymentRef.trim()) {
        learnRefShape(accountMap[currentMethod.accountCode], paymentRef.trim())
      }
      supabase.rpc('schedule_feedback_followups', { p_voucher_id: posted.voucher_id }).then(({ error }) => {
        if (error) console.warn('schedule_feedback_followups failed:', error.message)
      })
    }

    // Build receipt data
    if (!isPOD) {
      const receiptData = {
        ref, posting_date: postingDate,
        description: `Cash Sale — ${newCustName}`,
        total_amount: total, subtotal,
        payment_method: currentMethod.label, notes: '', posted_by: userName,
        customer_id: posted.customer_id,
        customers: selectedCust ? { name: selectedCust.name, whatsapp: selectedCust.whatsapp, pregnancy_stage: selectedCust.pregnancy_stage, crown_points: (selectedCust.crown_points || 0) + crownPoints } : { name: newCustName, whatsapp: waInput, pregnancy_stage: '', crown_points: crownPoints },
        voucher_lines: lines.filter(l => l.productId).map(l => {
          const prod = dbProducts.find(p => p.id === l.productId)
          return {
            qty: l.qty,
            unit_price: l.price,
            // gross before line discount — used by the receipt to show
            // "less X% off" when subtotal > total.
            subtotal: l.qty * l.price,
            total: l.amount,
            products: prod ? { name: prod.name, sku: prod.sku, category: '' } : null,
          }
        }),
      }
      return { success: true, replayed: posted.replayed, ref, receiptData, isPOD: false }
    }

    return { success: true, ref, isPOD: true }
  } catch (err: any) {
    return { success: false, error: err.message || 'Something went wrong' }
  }
}

// ─── UPDATE (reverse + repost) ─────────────────────────────────────────────

export interface UpdateParams {
  noContact?: boolean // accepted for arg parity with PostParams; edit flow ignores it
  editVoucherData: any
  newCustName: string
  waInput: string
  lines: SaleLine[]
  dbProducts: DBProduct[]
  selectedCust: { id: string } | null
  isPOD: boolean
  autoReceipt: boolean
  selectedMethod: string
  isSplit: boolean
  splitLines: SplitLine[]
  paymentRef: string
  townDelivery: string
  upcountryShipping: string
  currentMethod: PaymentMethod
  // ─ Required for the journal repost (NEW) ─
  accountMap: Record<string, string>
  deliveryAccountId: string
  totalSplitPaid: number
  userName: string
  userId?: string
  // Optional customer context update (Edit view path)
  customerContext?: {
    stage_path?:    'ttc' | 'pregnant' | 'postpartum' | null
    ttc_duration?:  string | null
    edd?:           string | null
    delivery_date?: string | null
    notes?:         string | null
  }
}

export async function updateCashSale(params: UpdateParams): Promise<{ success: boolean; error?: string }> {
  const {
    editVoucherData, newCustName, waInput, lines, dbProducts, selectedCust,
    isPOD, autoReceipt, isSplit, splitLines, paymentRef,
    townDelivery, upcountryShipping, currentMethod,
    accountMap, deliveryAccountId, totalSplitPaid, userName, userId,
    customerContext,
  } = params

  if (!newCustName.trim()) return { success: false, error: 'Customer name required' }
  if (lines.every(l => !l.productId)) return { success: false, error: 'Add at least one product' }

  const voucherId = editVoucherData.id
  const ref = editVoucherData.ref
  const journalId = editVoucherData.journal_id

  try {
    const lineItems = lines.filter(l => l.productId && l.amount > 0)
    const newSubtotal = lineItems.reduce((sum, l) => sum + l.amount, 0)
    const deliveryTotal = (parseInt(townDelivery) || 0) + (parseInt(upcountryShipping) || 0)
    const newTotal = newSubtotal + deliveryTotal

    // ── 1. Customer info
    const cleaned = waInput.replace(/[\s+\-()]/g, '')
    if (selectedCust) {
      // Build context fields if cashier captured/updated anything
      const ctxPayload: Record<string, any> = {}
      if (customerContext?.stage_path) {
        ctxPayload.context_status      = 'captured'
        ctxPayload.context_captured_at = new Date().toISOString()
        if (userId) ctxPayload.context_captured_by = userId
        if (customerContext.stage_path === 'ttc' && customerContext.ttc_duration) {
          ctxPayload.ttc_duration  = customerContext.ttc_duration
          ctxPayload.edd           = null
          ctxPayload.delivery_date = null
        } else if (customerContext.stage_path === 'pregnant' && customerContext.edd) {
          ctxPayload.edd               = customerContext.edd
          ctxPayload.edd_source        = 'manual_edit'
          ctxPayload.edd_captured_at   = new Date().toISOString()
          ctxPayload.ttc_duration      = null
          ctxPayload.delivery_date     = null
        } else if (customerContext.stage_path === 'postpartum' && customerContext.delivery_date) {
          ctxPayload.delivery_date = customerContext.delivery_date
          ctxPayload.ttc_duration  = null
        }
        if (customerContext.notes !== undefined) {
          ctxPayload.internal_notes = customerContext.notes
        }
      }
      await supabase.from('customers').update({
        name: newCustName.trim(),
        whatsapp: cleaned || null,
        ...ctxPayload,
      }).eq('id', selectedCust.id)
    }

    // ── 2. Compute label + split TOGETHER (no drift possible)
    const paymentLabel = buildPaymentLabel(isSplit, splitLines, currentMethod)
    const paymentSplitData = buildPaymentSplit(isSplit, newTotal, totalSplitPaid, splitLines, currentMethod)

    // ── 3. REVERSE old journal lines: undo balance impact, then delete them
    if (journalId) {
      const { data: oldJLines } = await supabase
        .from('journal_lines')
        .select('account_id, debit, credit')
        .eq('journal_id', journalId)

      if (oldJLines && oldJLines.length > 0) {
        await Promise.all(oldJLines.map(l =>
          supabase.rpc('update_account_balance', {
            p_account_id: l.account_id,
            p_debit: -(l.debit || 0),
            p_credit: -(l.credit || 0),
          })
        ))
        await supabase.from('journal_lines').delete().eq('journal_id', journalId)
      }
    }

    // ── 4. Update voucher header — payment_method AND payment_split together
    const { error: vErr } = await supabase.from('vouchers').update({
      subtotal: newSubtotal,
      total_amount: newTotal,
      payment_method: paymentLabel,
      payment_split: paymentSplitData,                    // ← previously missing (root cause)
      status: isPOD ? 'draft' : 'posted',
      description: `Cash Sale — ${newCustName.trim()}`,
      notes: [
        deliveryTotal > 0 ? `Delivery: TZS ${deliveryTotal.toLocaleString()}` : '',
        currentMethod.id === 'pos' ? 'POS Card payment' : '',
        paymentRef ? `Ref: ${paymentRef}` : '',
        `Edited by ${userName} on ${new Date().toISOString()}`,
      ].filter(Boolean).join(' · ') || null,
    }).eq('id', voucherId)
    if (vErr) throw new Error('Voucher update: ' + vErr.message)

    // ── 5. Restore stock from old voucher lines, then delete & re-insert
    const oldLines = editVoucherData.voucher_lines || []
    for (const oldLine of oldLines) {
      if (!oldLine.product_id) continue
      const prod = dbProducts.find(p => p.id === oldLine.product_id)
      if (prod) {
        await supabase.from('products')
          .update({ qty_on_hand: prod.qty_on_hand + oldLine.qty })
          .eq('id', oldLine.product_id)
      }
    }
    await supabase.from('voucher_lines').delete().eq('voucher_id', voucherId)

    for (let i = 0; i < lineItems.length; i++) {
      const line = lineItems[i]
      const prod = dbProducts.find(p => p.id === line.productId)
      if (!prod) continue
      const grossLineAmount = line.qty * line.price
      await supabase.from('voucher_lines').insert({
        voucher_id: voucherId, line_number: i + 1, product_id: line.productId,
        description: line.name, qty: line.qty, unit_cost: prod.cost_price,
        unit_price: line.price, subtotal: grossLineAmount, total: line.amount,
      })
      const currentQty = prod.qty_on_hand + (oldLines.find((ol: any) => ol.product_id === line.productId)?.qty || 0)
      await supabase.from('products').update({ qty_on_hand: currentQty - line.qty }).eq('id', line.productId)
    }

    // ── 6. RE-POST journal_lines with new amounts and (potentially new) accounts
    if (journalId) {
      const neededCodes = ['4010', '5010', '1110', '1050', '2085']
      const { data: acctData } = await supabase.from('accounts').select('id, code').in('code', neededCodes)
      const acct = (code: string) => acctData?.find(a => a.code === code)?.id
      const revenueId = acct('4010')
      const cogsId = acct('5010')
      const inventoryId = acct('1110')
      const arId = acct('1050')
      const delivFloatId = acct('2085') || deliveryAccountId
      if (!revenueId || !cogsId || !inventoryId) throw new Error('Required accounts not found for re-post')
      if (deliveryTotal > 0 && !delivFloatId) {
        throw new Error('Delivery & Shipping Float account (2085) not found and no fallback configured. Cannot re-post.')
      }

      const cogsTotal = lineItems.reduce((s, l) => {
        const p = dbProducts.find(p => p.id === l.productId)
        return s + (p ? p.cost_price * l.qty : 0)
      }, 0)

      const { lines: receiptLines, nextLineNumber } = buildReceiptJournalLines({
        journalId, startLineNumber: 1,
        isPOD, autoReceipt, isSplit,
        total: newTotal, totalSplitPaid, splitLines, currentMethod,
        accountMap, paymentRef,
        custName: newCustName.trim(), ref,
        deliveryTotal, delivFloatId, arId,
      })

      const jLines: any[] = [...receiptLines]
      let ln = nextLineNumber
      jLines.push({ journal_id: journalId, line_number: ln++, account_id: revenueId, description: `Sales — ${ref}`, debit: 0, credit: newSubtotal })
      jLines.push({ journal_id: journalId, line_number: ln++, account_id: cogsId, description: `COGS — ${ref}`, debit: cogsTotal, credit: 0 })
      jLines.push({ journal_id: journalId, line_number: ln++, account_id: inventoryId, description: `Inventory out — ${ref}`, debit: 0, credit: cogsTotal })
      if (deliveryTotal > 0 && delivFloatId) {
        jLines.push({ journal_id: journalId, line_number: ln++, account_id: delivFloatId, description: `Delivery float — ${ref}`, debit: 0, credit: deliveryTotal })
      }

      const { error: jlErr } = await supabase.from('journal_lines').insert(jLines)
      if (jlErr) throw new Error('Journal lines re-post: ' + jlErr.message)

      await Promise.all(jLines.map(l =>
        supabase.rpc('update_account_balance', {
          p_account_id: l.account_id,
          p_debit: l.debit,
          p_credit: l.credit,
        })
      ))

      // Audit trail on the journal description
      await supabase.from('journals').update({
        description: `Cash Sale — ${newCustName.trim()} — ${ref} (edited by ${userName})`,
      }).eq('id', journalId)
    }

    return { success: true }
  } catch (err: any) {
    return { success: false, error: err.message || 'Update failed' }
  }
}
