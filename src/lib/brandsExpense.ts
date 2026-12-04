export const BRANDS_RECHARGE_TAG = 'brands_recharge'

// Older vouchers may have NULL tags. Keep them in the existing register.
export const MATERNITY_VOUCHER_FILTER = `tags.is.null,tags.not.cs.{${BRANDS_RECHARGE_TAG}}`
