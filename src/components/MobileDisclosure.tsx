import { useId, useState } from 'react'
import type { ReactNode } from 'react'

export default function MobileDisclosure({ label, children, className = '' }: {
  label: string
  children: ReactNode
  className?: string
}) {
  const panelId = useId()
  const [open, setOpen] = useState(false)

  return (
    <div className={`mobile-disclosure ${className}`} data-open={open}>
      <button type="button" className="mobile-disclosure-toggle btn btn-ghost"
        aria-controls={panelId} aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {label}
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <div className="mobile-disclosure-content" id={panelId}>{children}</div>
    </div>
  )
}
