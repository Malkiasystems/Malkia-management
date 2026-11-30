import { supabase } from './supabase'
import { StockVoucher } from './stockVoucher'

export interface ReturnLine {
  productId: string; name: string; qty: number; salePrice: number; costPrice: number; amount: number
  replacementId?: string
}
interface ReturnData {
  form: { ref: string; date: string; customer: string; reason: string; locationCode: string; originalRef?: string; refundMethod: string; refundAccountId: string }
  lines: ReturnLine[]; total: number
}
export async function postSalesReturn({ form, lines, total }: ReturnData, actor: string, vatRate: number, pendingId?: string) {
  const valid = lines.filter(l => l.productId)
  const exchange = form.refundMethod === 'exchange'
  const credit = form.refundMethod === 'credit'
  if (!valid.length || total <= 0 || valid.some(l => l.qty <= 0 || !Number.isInteger(l.qty) || l.amount !== l.qty*l.salePrice)
    || total !== valid.reduce((sum,l) => sum+l.amount,0)) throw new Error('Review the returned quantities and prices.')
  const { data: accounts, error } = await supabase.from('accounts').select('id,code,category').eq('is_active',true)
  if (error) throw error
  const acct = (code: string) => {
    const found = accounts.find(a => a.code === code)
    if (!found) throw new Error(`Account ${code} is missing.`)
    return found.id
  }
  const { data: location, error: locError } = await supabase.from('stock_locations').select('id,code').eq('code',form.locationCode).eq('is_active',true).single()
  if (locError || !location) throw new Error('Choose an active return location.')
  let customerId = null
  let customerName = form.customer
  if (credit) {
    const { data: sale, error } = await supabase.from('vouchers').select('customer_id,customers(name)').eq('ref',form.originalRef?.trim() || '')
      .in('type',['cash_sale','sales_invoice']).eq('status','posted').single()
    if (error || !sale?.customer_id) throw new Error('Store credit requires the original posted sale with a linked customer.')
    customerId = sale.customer_id
    customerName = (sale.customers as unknown as {name: string})?.name || form.customer
  }
  if (!credit && !exchange && !accounts.some(a => a.id===form.refundAccountId && a.category==='Cash & Bank'))
    throw new Error('Choose the cash or bank account paying the refund.')
  const replacementIds = [...new Set(valid.map(l=>l.replacementId).filter((id): id is string=>!!id))]
  if (exchange && valid.some(l=>!l.replacementId)) throw new Error('Choose a replacement for each returned item.')
  const replacements = exchange ? await supabase.from('products').select('id,name,cost_price,selling_price').in('id',replacementIds).eq('is_active',true) : null
  if (replacements?.error) throw replacements.error
  const batch = new StockVoucher('sales_return',{ refund_method: form.refundMethod })
  const desc = `Sales Return — ${customerName}`
  const journal = batch.insert('journals',{ref:'JV-'+form.ref,posting_date:form.date,description:desc,journal_type:'sales_return',source_type:'sales_return',source_ref:form.ref,posted_by:actor,status:'posted'})
  const header = {status:'posted',journal_id:journal.id,posted_by:actor}
  const voucherId = pendingId || batch.insert('vouchers',{...header,ref:form.ref,type:'sales_return',posting_date:form.date,
    customer_id:customerId,total_amount:total,description:desc,notes:[form.reason,form.originalRef,form.refundMethod].filter(Boolean).join(' · ')}).id
  if (pendingId) batch.update('vouchers',pendingId,{...header,customer_id:customerId,posted_at:new Date().toISOString()})
  let n=0
  const leg = (account: string, debit: number, cr: number, description: string) => {
    if (debit || cr) batch.insert('journal_lines',{journal_id:journal.id,line_number:++n,account_id:account,debit,credit:cr,description})
  }
  const tax = Math.round(total*vatRate/(100+vatRate))
  leg(acct('4050'),total-tax,0,desc)
  if (exchange) leg(acct('4010'),0,total-tax,'Replacement sale')
  else {
    if (tax) leg(acct('2020'),tax,0,'VAT reversal')
    leg(credit ? acct('1050') : form.refundAccountId,0,total,credit ? 'Store credit' : 'Refund')
  }
  if (credit) batch.insert('customer_ledger_entries',{customer_id:customerId,posting_date:form.date,document_type:'credit_note',document_ref:form.ref,
    description:'Store credit for '+form.originalRef,amount:-total,remaining_amount:-total,is_open:true,journal_id:journal.id})
  let lineNo=0
  for (const l of valid) {
    const move = (productId:string, qty:number, cost:number, label:string) => {
      batch.move({product_id:productId,qty,cost_amount:Math.abs(cost*qty),entry_type:qty>0?'return':'sale',document_type:'sales_return',document_ref:form.ref,posting_date:form.date,location})
      batch.insert('voucher_lines',{voucher_id:voucherId,line_number:++lineNo,product_id:productId,description:label,qty,unit_cost:cost,unit_price:l.salePrice,subtotal:qty*l.salePrice,total:qty*l.salePrice})
    }
    move(l.productId,l.qty,l.costPrice,'Returned — '+l.name)
    leg(acct('1110'),l.costPrice*l.qty,0,'Stock returned')
    leg(acct('5010'),0,l.costPrice*l.qty,'COGS reversal')
    if (exchange) {
      const item = replacements?.data?.find(i=>i.id===l.replacementId)
      if (!item || item.selling_price !== l.salePrice) throw new Error('Exchange Only requires a replacement of equal sale value.')
      move(item.id,-l.qty,item.cost_price,'Replacement — '+item.name)
      leg(acct('5010'),item.cost_price*l.qty,0,'Replacement cost')
      leg(acct('1110'),0,item.cost_price*l.qty,'Replacement issued')
    }
  }
  await batch.commit()
}
