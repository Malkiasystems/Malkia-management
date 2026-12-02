import { useEffect, useRef, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { waDuration } from '../../lib/waInbox'
import CustomerDocumentDialog from './CustomerDocumentDialog'

type Contact = { id: string; name: string; company?: string | null; whatsapp?: string | null }
type Template = {
  id: string
  sid: string
  name: string
  body: string
  language: string
  category: string
  slot: string | null
  media: string | null
  fields: string[]
  buttons: string[]
}
type Options = {
  phone: string
  marketing: boolean
  templates: Template[]
  windowEndsAt: string | null
  serverNow: number
}
type Props = {
  customer: Contact
  onClose: () => void
  onSent: () => void
  onTemplates?: () => void
  reorderDraft?: string
}

async function invoke<T>(body: Record<string, unknown> | FormData) {
  const { data, error } = await supabase.functions.invoke('wa-customer-document', { body })
  if (error) {
    const details = await error.context?.json?.().catch(() => null)
    throw Error(
      details?.error || 'Could not confirm the request. If you clicked Send, check the WhatsApp Inbox.',
    )
  }
  return data as T
}

const docKind: Record<string, 'receipt' | 'invoice' | 'statement'> = {
  receipt_pdf: 'receipt',
  invoice_pdf: 'invoice',
  invoice_part_pdf: 'invoice',
  invoice_thanks_pdf: 'invoice',
  statement_pdf: 'statement',
}
const title = (t: Template) => t.name.replace(/^malkia_/, '').replace(/_sw\d*$/, '').replace(/_/g, ' ')
const firstNameBlank = (t?: Template) => !!t && /\b(?:habari|hello|hi)\s*\{\{\s*1\s*\}\}/i.test(t.body)

export default function ContactWhatsAppDialog(props: Props) {
  const [document, setDocument] = useState<
    { kind?: 'receipt' | 'invoice' | 'statement'; name?: string } | null
  >(null)
  if (document) {
    return (
      <CustomerDocumentDialog
        customer={props.customer}
        onClose={props.onClose}
        onSent={props.onSent}
        onTemplates={props.onTemplates}
        initialKind={document.kind}
        templateName={document.name}
        onBack={() => setDocument(null)}
      />
    )
  }
  return <Composer {...props} onDocument={setDocument} />
}

function Composer(
  { customer, onClose, onSent, reorderDraft, onDocument }: Props & {
    onDocument: (choice: { kind?: 'receipt' | 'invoice' | 'statement'; name?: string }) => void
  },
) {
  const dialog = useRef<HTMLDialogElement>(null)
  const sending = useRef(false)
  const intent = useRef('')
  const [options, setOptions] = useState<Options | null>(null)
  const [offset, setOffset] = useState(0)
  const [clock, setClock] = useState(Date.now)
  const [refresh, setRefresh] = useState(0)
  const [mode, setMode] = useState<'template' | 'reply'>('template')
  const [selected, setSelected] = useState('')
  const [text, setText] = useState(reorderDraft || '')
  const [purpose, setPurpose] = useState(reorderDraft ? 'marketing' : 'support')
  const [variables, setVariables] = useState<Record<string, string>>({})
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  useEffect(() => {
    let live = true
    invoke<Options>({ action: 'message-options', customerId: customer.id }).then((o) => {
      if (!live) return
      const time = Date.now()
      setOffset(o.serverNow - time)
      setClock(time)
      setOptions(o)
    }).catch((e) => {
      if (live) {
        setOptions(null)
        setError(e.message)
      }
    })
    return () => {
      live = false
    }
  }, [customer.id, refresh])
  const expires = Date.parse(options?.windowEndsAt || '') || 0
  const left = expires - clock - offset
  useEffect(() => {
    if (!options || left <= 0) return
    const t = window.setTimeout(() => setClock(Date.now()), Math.max(1, Math.min(left + 1, 60000)))
    return () => window.clearTimeout(t)
  }, [options, left, clock])
  const tpl = options?.templates.find((t) => t.id === selected)
  const kind = tpl?.slot ? docKind[tpl.slot] : undefined
  const marketing = mode === 'template' ? tpl?.category === 'MARKETING' : purpose === 'marketing'
  const custom = mode === 'reply'
  const isValid = !!options && (!marketing || options.marketing) &&
    (custom
      ? left > 0 && !!text.trim()
      : !!tpl && !kind && tpl.fields.every((k) => variables[k]?.trim()) && (!tpl.media || !!file))
  function changed() {
    intent.current = ''
    setError('')
  }
  async function send() {
    if (!isValid || !options || sending.current) return
    sending.current = true
    setBusy(true)
    setError('')
    try {
      intent.current ||= crypto.randomUUID()
      const payload = {
        action: 'send-message',
        customerId: customer.id,
        requestId: intent.current,
        expectedPhone: options.phone,
        mode,
        ...(custom ? { text, purpose } : { templateId: tpl!.id, templateSid: tpl!.sid, variables }),
      }
      let body: Record<string, unknown> | FormData = payload
      if (!custom && tpl?.media && file) {
        body = new FormData()
        body.append('message', JSON.stringify(payload))
        body.append('attachment', file)
      }
      await invoke(body)
      onSent()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sending failed.')
      setRefresh((n) => n + 1)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  return (
    <dialog
      className='cust-wa-dialog'
      ref={dialog}
      aria-labelledby='wa-compose-title'
      onCancel={(e) => {
        e.preventDefault()
        if (!sending.current) onClose()
      }}
    >
      <header>
        <h2 id='wa-compose-title'>Send via WhatsApp</h2>
        <button className='btn btn-ghost btn-sm' aria-label='Close' onClick={onClose} disabled={busy}>
          ×
        </button>
      </header>
      <p className='cust-wa-recipient'>
        <strong>{customer.company || customer.name}</strong> ·{' '}
        {options?.phone || customer.whatsapp || 'No WhatsApp number'}
      </p>
      {!options && !error && <p role='status'>Loading approved templates…</p>}
      {options && (
        <fieldset disabled={busy}>
          <legend>Message type</legend>
          <div className='cust-wa-kinds'>
            <label>
              <input
                name='wa-mode'
                type='radio'
                checked={!custom}
                onChange={() => {
                  changed()
                  setMode('template')
                }}
              />Approved template
            </label>
            <label>
              <input
                name='wa-mode'
                type='radio'
                checked={custom}
                disabled={left <= 0}
                onChange={() => {
                  changed()
                  setMode('reply')
                }}
              />Custom reply
            </label>
            <button type='button' className='btn btn-ghost btn-sm' onClick={() => onDocument({})}>
              Documents
            </button>
          </div>
          <p className='cust-wa-template'>
            {left > 0
              ? 'Reply window open · ' + waDuration(left) + ' left'
              : 'Reply window closed. A new message from the customer opens it.'}{' '}
            <button
              className='btn btn-ghost btn-sm'
              type='button'
              onClick={() => {
                setError('')
                setRefresh((n) => n + 1)
              }}
            >
              Refresh
            </button>
          </p>
          {custom
            ? (
              <>
                <label className='cust-wa-select'>
                  Reply purpose<select
                    value={purpose}
                    disabled={!!reorderDraft}
                    onChange={(e) => {
                      changed()
                      setPurpose(e.target.value)
                    }}
                  >
                    <option value='support'>Customer support</option>
                    <option value='marketing'>Marketing</option>
                  </select>
                </label>
                <label className='cust-wa-select'>
                  Your reply<textarea
                    rows={4}
                    maxLength={1600}
                    value={text}
                    onChange={(e) => {
                      changed()
                      setText(e.target.value)
                    }}
                  />
                </label>
              </>
            )
            : (
              <>
                <label className='cust-wa-select'>
                  Approved template<select
                    value={selected}
                    onChange={(e) => {
                      changed()
                      setSelected(e.target.value)
                      const next = options.templates.find((t) => t.id === e.target.value)
                      setVariables(
                        firstNameBlank(next)
                          ? { '1': (customer.name || customer.company || '').trim().split(/\s+/)[0] }
                          : {},
                      )
                      setFile(null)
                    }}
                  >
                    <option value=''>Choose a template…</option>
                    {options.templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {title(t)} · {t.language} · {t.category.toLowerCase()}
                      </option>
                    ))}
                  </select>
                </label>
                {!options.templates.length && (
                  <p role='status'>There are no approved customer templates for this business number.</p>
                )}
                {tpl && (
                  <div key={tpl.sid}>
                    <p className='cust-wa-preview'>
                      {tpl.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (match, n) => variables[n]?.trim() || match)}
                    </p>
                    {!!tpl.buttons.length && <p className='cust-wa-template'>{tpl.buttons.join(' · ')}</p>}
                    {kind
                      ? (
                        <button
                          className='btn btn-primary'
                          onClick={() => onDocument({ kind, name: tpl.name })}
                        >
                          Choose {kind}
                        </button>
                      )
                      : (
                        <>
                          {tpl.fields.map((k) => (
                            <label className='cust-wa-select' key={k}>
                              {k === '1' && firstNameBlank(tpl)
                                ? 'Recipient name {{1}}'
                                : 'Value for {{' + k + '}}'}
                              <input
                                maxLength={1600}
                                value={variables[k] || ''}
                                onChange={(e) => {
                                  changed()
                                  setVariables((v) => ({ ...v, [k]: e.target.value }))
                                }}
                              />
                            </label>
                          ))}
                          {tpl.media && (
                            <label className='cust-wa-select'>
                              {tpl.media === 'image'
                                ? 'Image (JPEG or PNG, up to 5 MB)'
                                : 'PDF (up to 10 MB)'}
                              <input
                                type='file'
                                accept={tpl.media === 'image' ? 'image/jpeg,image/png' : 'application/pdf'}
                                onChange={(e) => {
                                  changed()
                                  setFile(e.target.files?.[0] || null)
                                }}
                              />
                            </label>
                          )}
                        </>
                      )}
                  </div>
                )}
              </>
            )}
          {marketing && !options.marketing && (
            <p role='status'>Marketing is paused or this contact hasn’t opted in.</p>
          )}
        </fieldset>
      )}
      {error && (
        <p role='alert' className='cust-wa-error'>
          {error} {!options && (
            <button
              type='button'
              className='btn btn-ghost btn-sm'
              onClick={() => {
                setError('')
                setRefresh((n) => n + 1)
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
      <footer>
        <button className='btn btn-ghost' onClick={onClose} disabled={busy}>Cancel</button>
        {(!kind || custom) && (
          <button className='btn btn-primary' disabled={!isValid || busy} onClick={send}>
            {busy ? 'Sending…' : custom ? 'Send reply' : 'Send template'}
          </button>
        )}
      </footer>
    </dialog>
  )
}
