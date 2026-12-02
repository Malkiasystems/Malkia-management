// Run with deno test --allow-env --no-lock --node-modules-dir=none scripts/verify-customer-document-send.mjs
// All requests, including storage, auth and the messaging provider, stay in memory.
import assert from 'node:assert/strict'
import { PDFDocument } from 'npm:pdf-lib@1.17.1'

Deno.test('customer document chooser, PDF dispatch, retries and provider tracking', async () => {
  const customerId = crypto.randomUUID()
  const customer = {
    id: customerId,
    name: 'Example',
    company: 'Demo Co',
    whatsapp: '+15550100999',
    customer_number: 'TEST-1',
    no_contact: false,
  }
  const vouchers = ['cash_sale', 'cash_receipt', 'sales_invoice', 'sales_invoice'].map((type, i) => ({
    id: crypto.randomUUID(),
    ref: 'TEST-' + i,
    type,
    customer_id: i === 3 ? crypto.randomUUID() : customerId,
    total_amount: 1500,
    payment_terms: 'credit',
    payment_method: 'cash',
    posting_date: '2026-01-01',
    status: 'posted',
  }))
  const ledger = [{
    id: crypto.randomUUID(),
    document_ref: 'TEST-2',
    customer_id: customerId,
    document_type: 'invoice',
    remaining_amount: 1000,
    amount: 1500,
    posting_date: '2026-01-01',
  }]
  const templates = ['receipt_pdf', 'invoice_pdf', 'invoice_part_pdf', 'invoice_thanks_pdf'].map(template)
  function template(slot) {
    return {
      slot,
      name: slot,
      sid: 'sid-' + slot,
      body: 'Document {{1}} TZS {{2}}',
      status: 'approved',
      category: 'UTILITY',
      is_active: true,
      has_media: true,
      created_at: '2026-01-01',
    }
  }
  let accounting = true
  let failSend = false
  const inbound = []
  const contacts = []
  const claims = []
  const outbound = []
  const files = []
  const requests = []
  const json = (data, status = 200) => Response.json(data, { status })
  const fetchOriginal = globalThis.fetch
  const serveOriginal = Deno.serve
  const env = {
    SUPABASE_URL: 'https://demo.invalid',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
    SUPABASE_ANON_KEY: 'anon-key',
    WA_INTERNAL_KEY: 'internal',
  }
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, Deno.env.get(k)]))
  for (const [k, val] of Object.entries(env)) Deno.env.set(k, val)
  let handler
  Deno.serve = (fn) => {
    handler = fn
  }
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init)
    const u = new URL(req.url)
    assert.equal(u.hostname, 'demo.invalid')
    if (u.pathname === '/auth/v1/user') return json({ id: customerId, aud: 'authenticated' })
    if (u.pathname.endsWith('/rpc/circle_staff_can')) {
      return json((await req.json()).p_perm === 'accounting.view' ? accounting : true)
    }
    if (u.pathname.startsWith('/storage/v1/object/sign/')) {
      return json({ signedURL: '/object/sign/receipts/test.pdf?token=test' })
    }
    if (u.pathname.startsWith('/storage/v1/object/')) {
      const pdf = await PDFDocument.load(await req.arrayBuffer())
      files.push({ path: u.pathname, title: pdf.getTitle(), pages: pdf.getPages().length })
      return json({ Key: u.pathname })
    }
    if (u.pathname.startsWith('/functions/v1/')) {
      const data = await req.json()
      requests.push({ fn: u.pathname.split('/').pop(), data })
      if (failSend) return json({ error: 'simulated provider error' }, 502)
      outbound.push({ providerId: crypto.randomUUID(), status: 'sent' })
      return json({ ok: true, twilio_sid: outbound.at(-1).providerId })
    }
    const table = u.pathname.split('/').pop()
    if (req.method === 'POST' && table === 'wa_customer_document_requests') {
      const row = await req.json()
      if (claims.some((c) => c.id === row.id)) return json({ code: '23505' }, 409)
      claims.push({ ...row, accepted: false })
      return new Response(null, { status: 201 })
    }
    const db = {
      wa_customer_document_requests: claims,
      customers: [customer],
      vouchers,
      customer_ledger_entries: ledger,
      wa_templates: templates,
      wa_messages: inbound,
      wa_contacts: contacts,
      system_settings: templates.map((t) => ({ key: 'wa_template_' + t.slot, value: { sid: t.sid } })),
    }
    assert.ok(table in db, 'unexpected table ' + table)
    const rows = db[table].filter((row) =>
      [...u.searchParams].every(([k, val]) => {
        if (val.startsWith('eq.')) return String(row[k]) === val.slice(3)
        if (val.startsWith('in.')) return val.slice(4, -1).split(',').includes(row[k])
        return true
      })
    )
    if (req.method === 'PATCH') {
      const values = await req.json()
      rows.forEach((r) => Object.assign(r, values))
      return new Response(null, { status: 204 })
    }
    return json(req.headers.get('Accept')?.includes('vnd.pgrst.object') ? rows[0] || null : rows)
  }
  try {
    await import('../supabase/functions/wa-customer-document/index.ts')
    const call = async (body) => {
      const res = await handler(
        new Request('https://demo.invalid', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-token' },
          body: JSON.stringify({ customerId, ...body }),
        }),
      )
      return { status: res.status, data: await res.json() }
    }
    const { data: opts, status } = await call({ action: 'options' })
    assert.equal(status, 200)
    assert.equal(opts.documents.length, 3)
    assert.equal(opts.documents.find((d) => d.kind === 'invoice').template, 'invoice_part_pdf')
    assert.equal(opts.statementTemplate, null)
    const payload = (id, t) => ({
      action: 'send',
      documentId: id,
      expectedPhone: customer.whatsapp,
      expectedTemplate: t,
      expectedDate: opts.date,
      requestId: crypto.randomUUID(),
    })
    assert.equal((await call(payload(vouchers[3].id, 'invoice_pdf'))).status, 404)
    assert.equal((await call(payload('statement', 'statement_pdf'))).status, 409)
    assert.equal(
      (await call({ ...payload(vouchers[0].id, 'receipt_pdf'), expectedPhone: '+15550100222' })).status,
      409,
    )
    customer.no_contact = true
    assert.equal((await call(payload(vouchers[0].id, 'receipt_pdf'))).status, 403)
    customer.no_contact = false
    assert.equal(requests.length, 0)
    for (const [i, fn] of [[0, 'wa-risiti'], [2, 'wa-invoice']]) {
      const p = payload(vouchers[i].id, opts.documents.find((d) => d.id === vouchers[i].id).template)
      assert.equal((await call(p)).data.accepted, true)
      assert.deepEqual(requests.at(-1), {
        fn,
        data: { ref: vouchers[i].ref, expected_phone: customer.whatsapp },
      })
    }
    const receipt = payload(vouchers[1].id, 'receipt_pdf')
    const results = await Promise.all([call(receipt), call(receipt)])
    assert.ok(results.some((r) => r.data.accepted))
    assert.equal((await call(receipt)).data.accepted, true)
    assert.equal(requests.length, 3)
    const sent = requests.at(-1)
    assert.equal(sent.fn, 'wa-send')
    assert.equal(sent.data.phone, customer.whatsapp)
    assert.equal(sent.data.content_sid, 'sid-receipt_pdf')
    assert.equal(sent.data.variables[1], 'TEST-1')
    assert.equal(sent.data.variables[2], '1,500')
    assert.match(sent.data.variables[3], /test\.pdf\?token=/)
    assert.equal(files.at(-1).title, 'Payment receipt')
    templates.push(template('statement_pdf'))
    const statement = payload('statement', 'statement_pdf')
    accounting = false
    assert.equal((await call(statement)).status, 403)
    accounting = true
    for (let i = 0; i < 48; i++) ledger.push({ ...ledger[0], amount: -10, document_type: 'receipt' })
    assert.equal((await call(statement)).data.accepted, true)
    assert.equal(requests.at(-1).data.variables[2], '1,020')
    assert.equal(requests.at(-1).data.content_sid, 'sid-statement_pdf')
    assert.equal(files.at(-1).title, 'Account statement')
    assert.ok(files.at(-1).pages > 1)
    assert.equal(outbound.length, 4)
    failSend = true
    const failed = payload(vouchers[0].id, 'receipt_pdf')
    assert.equal((await call(failed)).status, 502)
    assert.equal((await call(failed)).status, 409)
    assert.equal(claims.find((c) => c.id === failed.requestId).accepted, false)
    assert.equal(outbound.length, 4)

    failSend = false
    const textTpl = { ...template('check_in'), id: crypto.randomUUID(), has_media: false }
    const imageTpl = {
      ...template('product_photo'),
      id: crypto.randomUUID(),
      media_kind: 'image',
      meta_category: 'MARKETING',
    }
    const pdfTpl = { ...template('guide'), id: crypto.randomUUID(), media_kind: 'pdf' }
    templates.push(textTpl, imageTpl, pdfTpl, { ...template('rejected'), status: 'rejected' }, {
      ...template('inactive'),
      is_active: false,
    }, template('payslip'))
    customer.whatsapp = '0712345678'
    const recipient = '+255712345678'
    const inspect = () => call({ action: 'message-options' })
    const choices = (await inspect()).data
    assert.equal(choices.phone, recipient)
    assert.equal(choices.windowEndsAt, null)
    assert.equal(choices.marketing, false)
    assert.equal(choices.templates.some((t) => ['payslip', 'inactive', 'rejected'].includes(t.name)), false)
    const reply = {
      action: 'send-message',
      mode: 'reply',
      expectedPhone: recipient,
      text: 'Hello',
      requestId: crypto.randomUUID(),
    }
    const templ = (t) => ({
      action: 'send-message',
      mode: 'template',
      expectedPhone: recipient,
      templateId: t.id,
      templateSid: t.sid,
      variables: { '1': 'A', '2': '200' },
      requestId: crypto.randomUUID(),
    })
    assert.equal((await call(reply)).status, 409)
    const closedTemplate = templ(textTpl)
    assert.equal((await call(closedTemplate)).data.accepted, true)
    assert.equal(requests.at(-1).data.body, 'Document A TZS 200')
    assert.equal(requests.at(-1).data.content_sid, textTpl.sid)
    assert.equal((await call({ ...closedTemplate, templateSid: 'superseded' })).status, 409)
    assert.equal((await call({ ...templ(textTpl), variables: {} })).status, 400)
    assert.equal((await call(templ(imageTpl))).status, 403)
    inbound.push({
      phone: recipient,
      direction: 'in',
      created_at: new Date(Date.now() - 60 * 1000).toISOString(),
    })
    assert.ok(Date.parse((await inspect()).data.windowEndsAt) > Date.now())
    assert.equal((await call(reply)).data.accepted, true)
    assert.deepEqual(requests.at(-1).data, {
      phone: recipient,
      name: customer.company,
      source: 'malkiaos',
      body: 'Hello',
      purpose: 'support',
    })
    const count = requests.length
    assert.equal((await call(reply)).data.accepted, true)
    assert.equal(requests.length, count)
    inbound[0].created_at = new Date(Date.now() - 86400001).toISOString()
    assert.equal((await call({ ...reply, requestId: crypto.randomUUID() })).status, 409)
    contacts.push({ phone: recipient, consent_marketing: true })
    assert.equal((await inspect()).data.marketing, true)
    customer.stage_paused = true
    assert.equal((await call(templ(imageTpl))).status, 403)
    customer.stage_paused = false
    assert.equal((await call(templ(imageTpl))).status, 400)
    const withFile = async (t, file) => {
      const data = new FormData()
      data.set('message', JSON.stringify({ ...templ(t), customerId }))
      data.set('attachment', file)
      return await handler(
        new Request('https://demo.invalid', {
          method: 'POST',
          headers: { Authorization: 'Bearer test-token' },
          body: data,
        }),
      )
    }
    assert.equal((await withFile(imageTpl, new File(['wrong'], 'x.png', { type: 'image/png' }))).status, 400)
    const testPdf = await PDFDocument.create()
    testPdf.addPage()
    assert.equal(
      (await withFile(pdfTpl, new File([await testPdf.save()], 'guide.pdf', { type: 'application/pdf' })))
        .status,
      200,
    )
    assert.match(requests.at(-1).data.variables['3'], /test.pdf/)
    const documentChosen = {
      ...payload(vouchers[2].id, 'invoice_part_pdf'),
      expectedPhone: customer.whatsapp,
      requireTemplate: true,
    }
    assert.equal((await call(documentChosen)).data.accepted, true)
    assert.equal(requests.at(-1).data.required_template_sid, 'sid-invoice_part_pdf')
  } finally {
    Deno.serve = serveOriginal
    globalThis.fetch = fetchOriginal
    for (const [k, v] of Object.entries(prev)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  }
})
