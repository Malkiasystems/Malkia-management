import { useEffect, useRef, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { tzs } from '../../lib/utils'
import './CustomerDocumentDialog.css'

type Kind = 'receipt' | 'invoice' | 'statement'
type DocumentOption = {
  id: string
  ref: string
  date: string
  amount: number
  kind: Kind
  template: string | null
}
type Options = {
  phone: string
  date: string
  canStatement: boolean
  statementTemplate: string | null
  documents: DocumentOption[]
}
const labels: Record<Kind, string> = { receipt: 'Receipt', invoice: 'Invoice', statement: 'Statement' }

async function request<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('wa-customer-document', { body })
  if (error) {
    const details = await error.context?.json?.().catch(() => null)
    throw new Error(
      details?.error || 'Could not reach WhatsApp. If you were sending, check the Inbox before trying again.',
    )
  }
  return data as T
}

export default function CustomerDocumentDialog(
  { customer, onClose, onSent, onTemplates, initialKind, templateName, onBack }: {
    customer: { id: string; name: string; company?: string | null; whatsapp?: string | null }
    onClose: () => void
    onSent: () => void
    initialKind?: Kind
    templateName?: string
    onBack?: () => void
    onTemplates?: () => void
  },
) {
  const modal = useRef<HTMLDialogElement>(null)
  const sending = useRef(false)
  const intent = useRef('')
  const [options, setOptions] = useState<Options | null>(null)
  const [kind, setKind] = useState<Kind>('receipt')
  const [chosen, setChosen] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const el = modal.current!
    el.showModal()
    return () => el.close()
  }, [])
  useEffect(() => {
    let live = true
    request<Options>({ action: 'options', customerId: customer.id }).then((value) => {
      if (!live) return
      setOptions(value)
      setKind(
        initialKind || value.documents.find((d) => d.template)?.kind || value.documents[0]?.kind ||
          'statement',
      )
    }).catch((e) => {
      if (live) setError(e.message)
    })
    return () => {
      live = false
    }
  }, [customer.id, reload, initialKind])
  const documents =
    options?.documents.filter((d) => d.kind === kind && (!templateName || d.template === templateName)) || []
  const doc = documents.find((d) => d.id === chosen) || documents.find((d) => d.template) || documents[0]
  const statement = kind === 'statement'
  const template = statement
    ? (templateName && templateName !== options?.statementTemplate ? null : options?.statementTemplate)
    : doc?.template
  const documentId = statement ? 'statement' : doc?.id
  const canSend = !!(options && template && documentId && (!statement || options.canStatement))

  async function send() {
    if (sending.current || !canSend || !options) return
    sending.current = true
    setBusy(true)
    setError('')
    if (!intent.current) intent.current = crypto.randomUUID()
    try {
      await request({
        action: 'send',
        requestId: intent.current,
        customerId: customer.id,
        documentId,
        expectedPhone: options.phone,
        expectedTemplate: template,
        requireTemplate: !!templateName,
        expectedDate: options.date,
      })
      onSent()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not send the document.')
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return (
    <dialog
      ref={modal}
      aria-labelledby='customer-wa-title'
      className='cust-wa-dialog'
      onCancel={(e) => {
        e.preventDefault()
        if (!sending.current) onClose()
      }}
    >
      <header>
        {onBack && <button className='btn btn-ghost btn-sm' disabled={busy} onClick={onBack}>Back</button>}
        <h2 id='customer-wa-title'>Send via WhatsApp</h2>
        <button
          type='button'
          className='btn btn-ghost btn-sm'
          aria-label='Close'
          disabled={busy}
          onClick={onClose}
        >
          ×
        </button>
      </header>
      <p className='cust-wa-recipient'>
        <strong>{customer.company || customer.name}</strong> ·{' '}
        {options?.phone || customer.whatsapp || 'No WhatsApp number'}
      </p>
      {!options && !error && <p role='status'>Loading documents and templates…</p>}
      {options && (
        <>
          <fieldset disabled={busy} hidden={!!templateName}>
            <legend>Document type</legend>
            <div className='cust-wa-kinds'>
              {(Object.keys(labels) as Kind[]).map((k) => (
                <label key={k}>
                  <input
                    type='radio'
                    name='wa-document-kind'
                    checked={kind === k}
                    onChange={() => {
                      setKind(k)
                      setChosen('')
                      setError('')
                      intent.current = ''
                    }}
                  />
                  {labels[k]}
                </label>
              ))}
            </div>
          </fieldset>
          {statement
            ? (
              <p>
                Full account statement through <strong>{options.date}</strong>.
              </p>
            )
            : documents.length
            ? (
              <label className='cust-wa-select'>
                {labels[kind]} to send
                <select
                  className='form-control'
                  value={doc.id}
                  disabled={busy}
                  onChange={(e) => {
                    setChosen(e.target.value)
                    setError('')
                    intent.current = ''
                  }}
                >
                  {documents.map((d) => (
                    <option key={d.id} value={d.id}>{d.ref} · {d.date} · {tzs(d.amount)}</option>
                  ))}
                </select>
              </label>
            )
            : (
              <p role='status'>
                No posted {kind}s for this customer{templateName ? ' using this template' : ''}.
              </p>
            )}
          {statement && !options.canStatement
            ? <p role='status'>Accounting access is required to send a statement.</p>
            : (statement || doc) &&
              (template
                ? <p className='cust-wa-template'>WhatsApp template · {template}</p>
                : (
                  <p role='status'>
                    An approved {kind} PDF template is needed for this document.
                    {onTemplates && (
                      <button type='button' className='btn btn-ghost btn-sm' onClick={onTemplates}>
                        View WA templates
                      </button>
                    )}
                  </p>
                ))}
        </>
      )}
      {error && (
        <p role='alert' className='cust-wa-error'>
          {error} {!options && (
            <button
              className='btn btn-ghost btn-sm'
              onClick={() => {
                setError('')
                setReload((n) => n + 1)
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
      <footer>
        <button className='btn btn-ghost' disabled={busy} onClick={onClose}>Cancel</button>
        <button className='btn btn-primary' disabled={!canSend || busy} onClick={send}>
          {busy ? 'Sending…' : 'Send ' + kind + ' PDF'}
        </button>
      </footer>
    </dialog>
  )
}
