import { Children, createContext, isValidElement, useContext, useId, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { useIsMobile } from '../lib/useIsMobile'
import './CompactRecordTable.css'

const CompactTableContext = createContext<{
  columns: readonly (string | null)[]
  expanded: string | null
  setExpanded: (id: string | null) => void
} | null>(null)

export function CompactRecordTable({ columns, className = '', ...props }: ComponentProps<'table'> & {
  columns: readonly (string | null)[]
}) {
  const mobile = useIsMobile()
  const [expanded, setExpanded] = useState<string | null>(null)

  return (
    <CompactTableContext.Provider value={mobile ? { columns, expanded, setExpanded } : null}>
      <table {...props} className={`compact-record-table ${className}`} />
    </CompactTableContext.Provider>
  )
}

export function CompactRecordRow({
  title, subtitle, children, openLabel, onOpen, onDisclosureChange, extraDetails, ...props
}: Omit<ComponentProps<'tr'>, 'title'> & {
  title: string
  subtitle?: string
  openLabel?: string
  onOpen?: () => void
  onDisclosureChange?: (expanded: boolean) => void
  extraDetails?: ReactNode
}) {
  const table = useContext(CompactTableContext)
  const id = useId()
  if (!table) return <tr {...props} onClick={onOpen ?? props.onClick}>{children}</tr>

  const expanded = table.expanded === id
  const cells = expanded ? Children.toArray(children) : []

  return (
    <tr className="compact-record-row">
      <td colSpan={Math.max(1, table.columns.length)}>
        <button type="button" className="compact-record-toggle" aria-expanded={expanded} aria-controls={id}
          onClick={() => {
            table.setExpanded(expanded ? null : id)
            onDisclosureChange?.(!expanded)
          }}>
          <span>
            <span className="compact-record-title">{title}</span>
            {subtitle && <span className="compact-record-subtitle">{subtitle}</span>}
          </span>
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
        <div id={id} hidden={!expanded} className="compact-record-details">
          {expanded && (
            <>
              <dl className="compact-record-fields">
                {cells.map((cell, index) => {
                  const label = table.columns[index]
                  if (!label || !isValidElement<ComponentProps<'td'>>(cell) || cell.type !== 'td') return null
                  const { color, fontFamily, fontWeight } = cell.props.style ?? {}
                  const value = cell.props.children
                  return (
                    <div key={cell.key ?? index}>
                      <dt>{label}</dt>
                      <dd style={{ color, fontFamily, fontWeight }}>{value == null || value === '' ? '—' : value}</dd>
                    </div>
                  )
                })}
              </dl>
              <div className="compact-record-actions">
                {onOpen && openLabel && <button type="button" className="btn btn-ghost" onClick={onOpen}>{openLabel}</button>}
                {cells.map((cell, index) => {
                  if (table.columns[index] !== null || !isValidElement<ComponentProps<'td'>>(cell) || cell.type !== 'td') return null
                  return <div key={cell.key ?? index}>{cell.props.children}</div>
                })}
              </div>
              {extraDetails}
            </>
          )}
        </div>
      </td>
    </tr>
  )
}
