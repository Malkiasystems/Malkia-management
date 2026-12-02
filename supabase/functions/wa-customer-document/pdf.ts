import { PDFDocument, rgb, StandardFonts } from 'npm:pdf-lib@1.17.1'
import { type LedgerLine, money, type Voucher } from './documents.ts'

// The two other PDF types are produced by the existing invoice and cash-sale senders.
export async function accountPdf(
  customer: { name: string; customer_number: string },
  date: string,
  receipt: Voucher | null,
  entries: LedgerLine[],
) {
  const doc = await PDFDocument.create()
  const normal = await doc.embedFont(StandardFonts.Helvetica)
  const bold = await doc.embedFont(StandardFonts.HelveticaBold)
  const glyphs = new Set(normal.getCharacterSet())
  const title = receipt ? 'Payment receipt' : 'Account statement'
  doc.setTitle(title)
  let page = doc.addPage(), y = 0
  const draw = (text: string, x: number, size = 10, strong = false, right = false) => {
    const font = strong ? bold : normal
    const safe = Array.from(text, (c) => glyphs.has(c.codePointAt(0)!) ? c : ' ').join('')
    page.drawText(safe, { x: right ? x - font.widthOfTextAtSize(safe, size) : x, y, size, font })
  }
  function header() {
    y = page.getHeight() - 46
    draw('Malkia Wellness Group Ltd', 42, 12, true)
    y -= 30
    draw(title, 42, 22, true)
    y -= 24
    draw(customer.name.slice(0, 72), 42, 12)
    y -= 19
    draw(customer.customer_number || '', 42)
    draw(date, 552, 10, false, true)
    y -= 29
    if (!receipt) {
      for (
        const [label, x, right] of [['Date', 42, false], ['Reference', 114, false], ['Type', 242, false], [
          'Amount (TZS)',
          440,
          true,
        ], ['Balance (TZS)', 552, true]] as const
      ) {
        draw(label, x, 9, true, right)
      }
      y -= 14
    }
    page.drawLine({ start: { x: 42, y }, end: { x: 552, y }, thickness: 1, color: rgb(.18, .43, .41) })
    y -= 20
  }
  header()
  if (receipt) {
    draw('Receipt number', 42)
    draw(receipt.ref, 205)
    y -= 24
    draw('Amount received', 42)
    draw('TZS ' + money(receipt.total_amount), 205, 13, true)
    y -= 24
    if (receipt.payment_method) {
      draw('Payment method', 42)
      draw(receipt.payment_method.replace(/_/g, ' '), 205)
    }
  } else {
    let balance = 0
    for (const entry of entries) {
      if (y < 70) {
        page = doc.addPage()
        header()
      }
      balance += Number(entry.amount)
      draw(entry.posting_date, 42, 9)
      draw((entry.document_ref || '').slice(0, 23), 114, 9)
      draw(entry.document_type.replace(/_/g, ' ').slice(0, 22), 242, 9)
      draw(money(entry.amount), 440, 9, false, true)
      draw(money(balance), 552, 9, false, true)
      y -= 17
    }
    if (y < 76) {
      page = doc.addPage()
      header()
    }
    y -= 12
    draw('Closing balance', 42, 12, true)
    draw('TZS ' + money(balance), 552, 12, true, true)
  }
  return doc.save()
}
