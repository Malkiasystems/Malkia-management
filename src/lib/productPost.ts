// ─── Product Posting ───────────────────────────────────────────────────────
// Mutation logic for creating and updating products. Mirrors cashSalePost.ts.
//
// Why this file exists:
//   Inventory.tsx used to insert straight into `products` with an opening
//   qty and nothing else. That left the product with a global qty_on_hand
//   but ZERO rows in product_locations, so it vanished from every location
//   filter and showed no per-location breakdown. Worse, once any location
//   row later appeared, the products→locations sync recomputed
//   qty_on_hand = SUM(locations) and the opening qty was silently lost.
//
// Rule enforced here:
//   Every product lands in a real bin. Always. Even at qty 0.
//   A bin row at qty 0 means "stocked here, currently empty" and renders as
//   Out of Stock under that location filter. NO bin row means the product is
//   invisible under every location filter — which is the bug this file exists
//   to prevent. So the location picker is mandatory, and a product_locations
//   row is written on every create.
//
//   A NEW PRODUCT ALWAYS STARTS AT ZERO STOCK (12 Dec 2026).
//   Creating a product with an opening quantity used to put units on the shelf
//   with no accounting entry: the Inventory page went up and Inventory in the
//   books (1110) did not. Seven products created that way between September
//   and October 2026 opened a TZS 4.04m gap between the two. It also skipped
//   the approval that every other stock increase goes through.
//   Stock now reaches a new product the same way it reaches any product:
//   Purchase / GRN / Import receive (bought) or Stock Adjustment (already
//   owned). Each of those moves the shelf and the books in one posting.
//
// Editing a product still never touches qty_on_hand. Stock only moves
// through ledgered vouchers.
//
//   A COST PRICE CHANGE POSTS TO THE BOOKS (12 Dec 2026).
//   updateProduct() no longer writes cost_price itself. It calls the database
//   function product_set_cost(), which saves the new cost and posts
//   (new - old) x quantity to Inventory 1110 against Stock Variance 6850 in
//   one transaction. If the entry cannot be posted, the cost does not change.
// ───────────────────────────────────────────────────────────────────────────

import { supabase } from './supabase'
import { localIso } from './utils'
import { postLedgerEntry } from './itemLedger'

export interface ProductPayload {
  sku: string
  name: string
  category: string
  unit: string
  cost_price: number
  selling_price: number
  reorder_point: number
  costing_method?: string
  is_active?: boolean
}

/** Where the product lands. Location is MANDATORY, qty may be zero. */
export interface OpeningStockInput {
  qty: number
  location: { id: string; code: string }
}

export interface ProductPostResult {
  success: boolean
  productId?: string
  /** Hard failure — nothing usable was created. */
  error?: string
  /** Product exists, but a follow-up step needs attention. */
  warning?: string
  /** Something the person should know that is not a problem, e.g. the
   *  amount a cost price change moved in the books. */
  info?: string
}

/** Why a new product cannot be given stock at creation. Shown to the user. */
export const NEW_PRODUCT_STOCK_RULE =
  'A new product starts at zero stock. After saving it, bring the stock in with a Purchase or GRN (if it was bought) ' +
  'or a Stock Adjustment (if you already own it), so the shelf and the books are updated together.'

const today = () => localIso(new Date())

/**
 * Create a product and, when an opening qty is given, place that stock at a
 * real location with a matching item_ledger_entries row.
 *
 * Sequence (order matters):
 *   1. insert products (qty_on_hand = opening qty)
 *   2. postLedgerEntry(opening_stock)          — audit trail
 *   3. upsert product_locations                — the bin balance
 *
 * If a products→locations sync trigger exists, step 3 recomputes
 * qty_on_hand = SUM(locations) = opening qty. Same answer either way.
 */
export async function createProduct(
  payload: ProductPayload,
  opening: OpeningStockInput
): Promise<ProductPostResult> {
  const qty = Number(opening.qty) || 0

  if (qty < 0) {
    return { success: false, error: 'Opening quantity cannot be negative.' }
  }
  // Hard stop, whatever screen called this. See the header: opening quantity
  // on a new product moved the shelf without moving the books.
  if (qty > 0) {
    return { success: false, error: NEW_PRODUCT_STOCK_RULE }
  }
  if (!opening.location?.id || !opening.location?.code) {
    return {
      success: false,
      error: 'Choose a location. Every product must be stocked at a warehouse, even with zero opening quantity.',
    }
  }

  const { data: product, error } = await supabase
    .from('products')
    .insert({
      ...payload,
      costing_method: payload.costing_method ?? 'average',
      is_active: payload.is_active ?? true,
      qty_on_hand: qty,
    })
    .select('id')
    .single()

  if (error || !product) {
    return { success: false, error: error?.message || 'Product could not be created.' }
  }

  const loc = opening.location
  const ref = `OPEN-${payload.sku}`

  // Ledger only records movement. At qty 0 nothing moved, so nothing to post.
  const ledger = qty > 0
    ? await postLedgerEntry({
        product_id: product.id,
        entry_type: 'opening_stock',
        document_type: 'opening_stock',
        document_ref: ref,
        posting_date: today(),
        qty,
        cost_amount: payload.cost_price * qty,
        location: { id: loc.id, code: loc.code },
      })
    : { success: true as const }

  // Always written, even at qty 0. This is the row that makes the product
  // visible under a location filter.
  const { error: locErr } = await supabase.from('product_locations').upsert(
    {
      product_id: product.id,
      location_id: loc.id,
      location_code: loc.code,
      qty_on_hand: qty,
      last_updated: new Date().toISOString(),
    },
    { onConflict: 'product_id,location_id' }
  )

  if (locErr) {
    return {
      success: true,
      productId: product.id,
      warning: `${payload.name} was created, but it could not be stocked at ${loc.code} (${locErr.message}). It will not appear under any location filter. Post an Opening Stock voucher to fix.`,
    }
  }

  if (!ledger.success) {
    return {
      success: true,
      productId: product.id,
      warning: `${payload.name} was created and stock placed at ${loc.code}, but the ledger entry failed (${ledger.error}). The movement will not show in Stock Movements.`,
    }
  }

  return { success: true, productId: product.id }
}

/**
 * Update a product's master data. qty_on_hand is deliberately absent from the
 * payload type — stock only moves through ledgered vouchers.
 */
export async function updateProduct(
  productId: string,
  payload: ProductPayload
): Promise<ProductPostResult> {
  // Cost first, through the one function that also posts the books. If it
  // refuses (no permission, books closed, anything), nothing else is saved, so
  // the user never sees "updated" while the cost quietly stayed the same.
  const { cost_price, ...rest } = payload
  const cost = await supabase.rpc('product_set_cost', {
    p_product: productId, p_new_cost: cost_price, p_reason: 'Edited on the Inventory page',
  })
  if (cost.error) {
    return { success: false, error: `Nothing was saved. The cost price could not be changed: ${cost.error.message}` }
  }

  const { error } = await supabase.from('products').update(rest).eq('id', productId)
  if (error) {
    const c = cost.data as { changed?: boolean } | null
    return { success: false, error: c?.changed
      ? `The cost price was changed and posted to the books, but the other details were not saved: ${error.message}`
      : error.message }
  }

  const c = cost.data as { changed?: boolean; amount?: number; old_cost?: number; new_cost?: number; qty?: number } | null
  if (c?.changed) {
    const amt = Number(c.amount) || 0
    const fmt = (n: number) => Math.abs(Math.round(n)).toLocaleString('en-US')
    return { success: true, productId, info: amt === 0
      ? `Cost price changed from ${fmt(Number(c.old_cost))} to ${fmt(Number(c.new_cost))}. No stock on hand, so nothing to post to the books.`
      : `Cost price changed from ${fmt(Number(c.old_cost))} to ${fmt(Number(c.new_cost))}. Inventory in the books ${amt > 0 ? 'increased' : 'decreased'} by TZS ${fmt(amt)} (${c.qty} in stock).` }
  }
  return { success: true, productId }
}
