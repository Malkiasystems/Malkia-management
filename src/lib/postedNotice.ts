// ============================================================================
// postedNotice.ts — carry a voucher's "posted" message across a form reset
//
// After posting, a voucher screen used to jump to All Vouchers. It now stays
// on the same screen with a fresh form (App.tsx remounts it). The screen's own
// confirmation lives in its state and would vanish with the remount, so the
// last success message is remembered here for a few seconds and App shows it
// above the fresh form. Without this the form would simply go blank, and the
// user could not tell whether the voucher had posted.
// ============================================================================

let last: { msg: string; at: number } | null = null

/** Called by each voucher screen's showToast. Errors are never carried over. */
export function rememberToast(msg: string, type: 'success' | 'error' = 'success'): void {
  last = type === 'success' && msg ? { msg, at: Date.now() } : null
}

/** The success message shown in the last few seconds, once. '' if there is none. */
export function takePostedNotice(maxAgeMs = 8000): string {
  const n = last
  last = null
  return n && Date.now() - n.at <= maxAgeMs ? n.msg : ''
}
