import { supabase } from './supabase'

/** Recover the actual tender accounts from the posted sale, including split receipts. */
export async function creditRefund(originalRef: string | undefined, customerId: string | null, amount: number, ar: string) {
  if (originalRef) {
    const { data: sale, error } = await supabase.from('vouchers').select('type,customer_id,journal_id')
      .eq('ref',originalRef).eq('status','posted').in('type',['cash_sale','sales_invoice']).single()
    if (error || !sale?.journal_id || sale.customer_id !== customerId) throw new Error('Unable to confirm the original posted sale and customer.')
    if (sale.type === 'cash_sale') {
      const { data, error } = await supabase.from('journal_lines').select('account_id,debit,accounts!inner(category)')
        .eq('journal_id',sale.journal_id).gt('debit',0).order('line_number')
      if (error) throw error
      const tenders = (data || []).filter(l => (l.accounts as unknown as {category:string}).category === 'Cash & Bank')
      const received = tenders.reduce((sum,l)=>sum+l.debit,0)
      if (received > 0) {
        if (amount > received) throw new Error('Refund exceeds the money received.')
        let cumulative = 0, allocated = 0
        const legs = tenders.map(l=>{
          cumulative += l.debit
          const due = Math.round(amount*cumulative/received*100)/100
          const credit = Math.round((due-allocated)*100)/100
          allocated = due
          return {account_id:l.account_id,credit}
        }).filter(l=>l.credit>0)
        return { cash: true, legs }
      }
      if (!data?.some(l=>l.account_id===ar)) throw new Error('No original tender or customer receivable was found.')
    }
  }
  if (!customerId) throw new Error('Select a customer for an account credit or select the original paid sale.')
  return { cash:false, legs:[{account_id:ar,credit:amount}] }
}
