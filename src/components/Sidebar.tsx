import React, { useState, useEffect, useRef } from 'react'
import type { Page } from '../lib/types'
import { useAuth, canAccessPage } from '../lib/useAuth'
import { requestExpenseRegisterTab } from '../lib/expenseRegisterTab'
import { requestSalesRegisterTab } from '../lib/salesRegisterTab'
import { getActiveCompany, supabase } from '../lib/supabase'
import { useWaInbox } from '../lib/waInbox'


// ── Hover physics ───────────────────────────────────────────────────────────
// Main rail keys pop: a 2px lift with a whisper of scale, accent glow blooming
// beneath, icon stroke igniting to the accent. Sub-buttons do a lighter 1px
// lift with an inset accent edge. Press dips back down, so the rail feels like
// real keys. Reduced motion keeps the glow and drops the movement.
const SB_CSS = (
  <style>{`
    /* Look borrowed from Instagram's sidebar: rows are calm at rest, hover is a
       soft fill, and the current page is the one bold row with a filled pill.
       Nothing lifts, scales or glows. */
    .sb-key { transition: background .15s ease; }
    .sb-key:hover { background: var(--surface2) !important; }
    .sb-key:active { transform: scale(.98); }
    .sb-key:hover svg { stroke: var(--text); }
    .sb-key:hover .sb-label { color: var(--text) !important; }
    .sb-sub { transition: background .13s ease; }
    .sb-sub:hover { background: var(--surface2) !important; }
    .sb-sub:hover svg { stroke: var(--text); }
    .sb-sub:hover .sb-sublabel { color: var(--text) !important; }
    .sb-rail { transition: width .2s ease; }
    /* Submenus slide open instead of popping in. Mount-only by design. */
    .sb-submenu { animation: sbOpen .16s ease; }
    @keyframes sbOpen { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
    /* Expanded rail: child rows indent off the section edge so the tree
       reads as a tree; the 2px active edge stays at the container border
       where it pops against the indent. */
    @media (prefers-reduced-motion: reduce) {
      .sb-key:active { transform: none; }
      .sb-rail { transition: none; }
      .sb-submenu { animation: none; }
    }
  `}</style>
)

// Open sub-menus. Expanded: an indented list hanging off a thin guide line under its
// section. Collapsed rail: the old compact strip, so sub-pages stay reachable.
const SUBMENU_OPEN: React.CSSProperties = { margin: '2px 10px 6px 32px', paddingLeft: 8, borderLeft: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 1 }
const SUBMENU_RAIL: React.CSSProperties = { width: '100%', background: 'var(--surface2)', borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)', padding: '4px 0' }

// ── Collapse / expand ───────────────────────────────────────────────────────
// The app's layout math hangs off the --sidebar CSS var (src/index.css,
// default 68px). We drive it from here: collapsed keeps the 68px icon rail,
// expanded widens to 236px with full label rows. State lives per browser.
const SIDEBAR_PIN_KEY = 'malkia-sidebar-pinned'
const SIDEBAR_W_COLLAPSED = '68px'
const SIDEBAR_W_EXPANDED = '236px'

const VOUCHER_PAGES: Page[] = [
  'day-close',
  'vouchers', 'cash-sale', 'cash-payment', 'cash-receipt', 'bank-payment',
  'bank-receipt', 'bank-transfer', 'petty-cash', 'contra', 'sales-invoice',
  'quotation', 'sales-return', 'debit-note', 'credit-note', 'purchase-order',
  'grn', 'purchase', 'purchase-invoice', 'purchase-return', 'opening-stock',
  'stock-adjustment', 'stock-transfer', 'journal-entry', 'internal-use', 'kit-assembly',
  'proforma', 'proformas-list', 'posted-vouchers'
]

const SALES_PAGES: Page[] = ['cash-sale', 'sales-invoice', 'sales-invoices-list', 'sales-day-book', 'sales-register', 'sales-return', 'quotation', 'debit-note', 'credit-note', 'proforma', 'proformas-list']
const EXPENSE_PAGES: Page[] = ['expense-register', 'new-expense']

const IMPORT_PAGES: Page[] = ['import-register', 'import-order']

const CRM_PAGES: Page[] = ['crm', 'crm-hub', 'crm-inbox', 'crm-automations', 'crm-preorders', 'crm-waiting-list', 'crm-referrals', 'crm-loyalty', 'crm-wholesale-crown', 'crm-feedback', 'crm-upsell', 'crm-customers', 'whatsapp-centre', 'wa-templates', 'wa-broadcast']
// Malkia Circle has its own group: who joined, what we send them, and what they posted.
const CIRCLE_PAGES: Page[] = ['circle-home', 'circle-members', 'circle-messages', 'circle-moderation']

const SETTINGS_PAGES: Page[] = ['settings', 'users', 'approvals', 'audit-trail', 'accounting-settings', 'whatsapp-settings', 'location-settings', 'inventory-settings', 'receipt-template', 'invoice-template', 'report-templates', 'company-finance-settings', 'users-access-settings', 'sales-inventory-settings', 'templates-hub', 'integrations-settings', 'regional-backup-settings', 'display-settings']

const HRM_PAGES: Page[] = ['hrm', 'hrm-employees', 'hrm-assets', 'hrm-payroll', 'hrm-payslips', 'hrm-payslip-template', 'hrm-leave', 'hrm-attendance', 'hrm-performance', 'hrm-recruitment', 'hrm-events', 'hrm-settings', 'hrm-kpi', 'attendance-checkin', 'attendance-kiosk']

const HRM_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'Dashboard', page: 'hrm',             icon: 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5' },
  { label: 'Employees', page: 'hrm-employees',   icon: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M12 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8z' },
  { label: 'Payroll',   page: 'hrm-payroll',      icon: 'M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' },
  { label: 'Payslips',  page: 'hrm-payslips',     icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8' },
  { label: 'Leave',     page: 'hrm-leave',        icon: 'M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z' },
  { label: 'Attend',    page: 'hrm-attendance',   icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M12 6v6l4 2' },
  { label: 'Check In',  page: 'attendance-checkin', icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
  { label: 'Kiosk',     page: 'attendance-kiosk',   icon: 'M2 3h20v14H2z M8 21h8 M12 17v4' },
  { label: 'Events',    page: 'hrm-events',       icon: 'M19 4H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z M16 2v4 M8 2v4 M3 10h18' },
  { label: 'KPIs',      page: 'hrm-kpi',          icon: 'M3 3v18h18 M7 14l4-4 3 3 5-6' },
]

const SETTINGS_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'General',     page: 'settings',        icon: 'M12 3a9 9 0 0 0-9 9v1h6v-1a3 3 0 0 1 6 0v1h6v-1a9 9 0 0 0-9-9zM3 14v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4' },
  { label: 'Users',       page: 'users',           icon: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M9 7a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75' },
  { label: 'Approvals',   page: 'approvals',       icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
  { label: 'Audit Trail', page: 'audit-trail',     icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M9 13l2 2 4-4' },
  { label: 'Accounting',  page: 'accounting-settings', icon: 'M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' },
  { label: 'Reports',     page: 'report-templates', icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8' },
]

const VOUCHERS_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'All Vouchers', page: 'vouchers',         icon: 'M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2 M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2z' },
  { label: 'Day Close',    page: 'day-close',        icon: 'M12 8v4l2.5 2.5 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z' },
  { label: 'Posted',       page: 'posted-vouchers',  icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M9 13l2 2 4-4' },
]

const ACCOUNTS_PAGES: Page[] = ['chart-of-accounts', 'banks', 'bank-recon', 'cash-center', 'cash-flow', 'balance-sheet', 'pnl', 'trial-balance', 'ledger-health', 'product-profit', 'ar-followup', 'ar-reminders', 'loans', 'loan-repayment']

const ACCOUNTS_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'Chart',       page: 'chart-of-accounts', icon: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20 M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' },
  { label: 'Banks',       page: 'banks',             icon: 'M3 10L12 3l9 7 M5 10v8 M10.5 10v8 M16 10v8 M2 18h20' },
  { label: 'Bank Recon',  page: 'bank-recon',        icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
  { label: 'Cash Center', page: 'cash-center',       icon: 'M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' },
  { label: 'Cash Flow',   page: 'cash-flow',         icon: 'M17 3v6h6 M23 3l-6.5 6.5 M7 21v-6H1 M1 21l6.5-6.5 M12 8v8 M8 12h8' },
  { label: 'Bal. Sheet',  page: 'balance-sheet',     icon: 'M12 3v18 M5 7h14 M7 7l-2 5a3 3 0 0 0 6 0l-2-5 M17 7l-2 5a3 3 0 0 0 6 0l-2-5' },
  { label: 'P&L',         page: 'pnl',               icon: 'M3 3v18h18 M7 14l4-4 3 3 5-6' },
  { label: 'Trial Bal.',  page: 'trial-balance',     icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
  { label: 'Health',      page: 'ledger-health',     icon: 'M22 12h-4l-3 9L9 3l-3 9H2' },
  { label: 'Prod. Profit', page: 'product-profit',   icon: 'M3 3v18h18 M7 16l4-6 3 3 5-8' },
  { label: 'AR Chase',    page: 'ar-followup',       icon: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.08 4.18 2 2 0 0 1 4.06 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z' },
  { label: 'Reminders',   page: 'ar-reminders',      icon: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9 M13.73 21a2 2 0 0 1-3.46 0' },
  { label: 'Loans',        page: 'loans',            icon: 'M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' },
]

const INVENTORY_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'Inventory', page: 'inventory',                icon: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z M3.27 6.96 12 12.01l8.73-5.05 M12 22.08V12' },
  { label: 'Pending Transfers', page: 'stock-transfer-approvals', icon: 'M7 16V4 M3 8l4-4 4 4 M17 8v12 M21 16l-4 4-4-4' },
  { label: 'Dispatch', page: 'dispatch', icon: 'M1 3h13v13H1z M14 8h4l3 3v5h-7 M5.5 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M17.5 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z' },
  { label: 'Movements', page: 'stock-movements', icon: 'M3 3v18h18 M7 14l4-4 4 4 4-6' },
  { label: 'Move Report', page: 'stock-movement-report', icon: 'M9 17V9 M13 17V5 M17 17v-3 M3 21h18 M3 4h4' },
  { label: 'Stock as of', page: 'stock-as-of', icon: 'M12 8v4l3 3 M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M3 12H1 M12 3V1' },
  { label: 'IU Returns', page: 'internal-use-returns', icon: 'M3 7v6h6 M3 13a9 9 0 1 0 3-7.7L3 8' },
  { label: 'Stock Count', page: 'stock-count', icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
]

const SALES_SUB: { label: string; page: Page; icon: string; tab?: 'targets' }[] = [
  { label: 'Cash Sale',     page: 'cash-sale',           icon: 'M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm-8 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4z' },
  { label: 'Sales Invoice', page: 'sales-invoice',        icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8' },
  { label: 'Invoices',      page: 'sales-invoices-list',  icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M9 13h6 M9 17h6' },
  { label: 'Pay Approvals', page: 'payment-approvals',     icon: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M9 12l2 2 4-4' },
  { label: 'Proformas',     page: 'proformas-list',       icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M12 18v-6 M9 15h6' },
  { label: 'Day Book',      page: 'sales-day-book',       icon: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' },
  { label: 'Reports',       page: 'sales-register',       icon: 'M18 20V10M12 20V4M6 20v-6' },
  { label: 'Targets',       page: 'sales-register',       icon: 'M13 10V3L4 14h7v7l9-11h-7z', tab: 'targets' },
]

const EXPENSE_SUB: { label: string; page: Page; icon: string; tab?: 'budget' | 'recurring' }[] = [
  { label: 'Register',    page: 'expense-register', icon: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01' },
  { label: 'Budget',      page: 'expense-register', icon: 'M18 20V10M12 20V4M6 20v-6', tab: 'budget' },
  { label: 'Recurring',   page: 'expense-register', icon: 'M23 4v6h-6 M1 20v-6h6 M3.51 9a9 9 0 0 1 14.85-3.36L23 10 M1 14l4.64 4.36A9 9 0 0 0 20.49 15', tab: 'recurring' },
]

const CRM_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'Hub',         page: 'crm-hub',         icon: 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5' },
  { label: 'WhatsApp Inbox', page: 'whatsapp-centre', icon: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z' },
  { label: 'WA Templates', page: 'wa-templates', icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8 M8 17h5' },
  { label: 'Broadcast',   page: 'wa-broadcast', icon: 'M22 2L11 13 M22 2l-7 20-4-9-9-4z' },
  { label: 'Automations', page: 'crm-automations', icon: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z' },
  { label: 'Pre-Orders',  page: 'crm-preorders',   icon: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z' },
  { label: 'Waiting',     page: 'crm-waiting-list', icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z M12 6v6l4 2' },
  { label: 'Referrals',   page: 'crm-referrals',   icon: 'M18 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 19a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.59 13.51l6.83 3.98M15.41 6.51l-6.82 3.98' },
  { label: 'Crown',       page: 'crm-loyalty',     icon: 'M2 4l3 12h14l3-12-6 7-4-7-4 7-6-7zM3 20h18' },
  { label: 'Wholesale Crown', page: 'crm-wholesale-crown', icon: 'M2 4l3 12h14l3-12-6 7-4-7-4 7-6-7zM3 20h18 M8 20v2 M16 20v2' },
  { label: 'Feedback',    page: 'crm-feedback',    icon: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' },
  { label: 'Upsell',      page: 'crm-upsell',      icon: 'M23 6l-9.5 9.5-5-5L1 18M17 6h6v6' },
]
const CIRCLE_SUB: { label: string; page: Page; icon: string }[] = [
  { label: 'Overview', page: 'circle-home',       icon: 'M3 3v18h18 M7 15l4-4 3 3 5-6' },
  { label: 'Members',  page: 'circle-members',    icon: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2 M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M23 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75' },
  { label: 'Messages', page: 'circle-messages',   icon: 'M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z' },
  { label: 'Maoni',    page: 'circle-moderation', icon: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10zM8 12l3 3 5-6' },
]

interface SidebarProps { current: Page; onNav: (p: Page) => void; stockMode?: boolean }

const SideIcon = ({ name, active }: { name: string; active: boolean }) => {
  const c = active ? 'var(--accent)' : 'var(--text2)'
  const p = { width: 22, height: 22, fill: 'none', stroke: c, strokeWidth: active ? 2.2 : 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, viewBox: '0 0 24 24' }
  const icons: Record<string, React.ReactNode> = {
    home:      <svg {...p}><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>,
    vouchers:  <svg {...p}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>,
    accounts:  <svg {...p}><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>,
    expense:   <svg {...p}><path d="M12 1v22 M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>,
    bank:      <svg {...p}><path d="M3 10L12 3l9 7"/><rect x="5" y="10" width="3" height="8"/><rect x="10.5" y="10" width="3" height="8"/><rect x="16" y="10" width="3" height="8"/><path d="M2 18h20"/></svg>,
    sales:     <svg {...p}><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>,
    customers: <svg {...p}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>,
    suppliers: <svg {...p}><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>,
    ship:      <svg {...p}><path d="M5 18H3c-.6 0-1-.4-1-1V7c0-.6.4-1 1-1h10c.6 0 1 .4 1 1v11"/><path d="M14 9h4l4 4v4c0 .6-.4 1-1 1h-2"/><circle cx="7" cy="18" r="2"/><path d="M9 18h5"/><circle cx="16" cy="18" r="2"/></svg>,
    inventory: <svg {...p}><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>,
    reports:   <svg {...p}><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>,
    services:  <svg {...p}><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.15 12a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 3.1 1.24h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L7.09 8.64a16 16 0 0 0 6.29 6.29l1.46-1.46a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>,
    // The Malkia Circle mark: a ring of dots.
    konnect:   <svg {...p}><circle cx="12.00" cy="3.50" r="1.9" fill="currentColor" stroke="none"/><circle cx="17.00" cy="5.12" r="1.4" fill="currentColor" stroke="none"/><circle cx="20.08" cy="9.37" r="1.4" fill="currentColor" stroke="none"/><circle cx="20.08" cy="14.63" r="1.9" fill="currentColor" stroke="none"/><circle cx="17.00" cy="18.88" r="1.4" fill="currentColor" stroke="none"/><circle cx="12.00" cy="20.50" r="1.4" fill="currentColor" stroke="none"/><circle cx="7.00" cy="18.88" r="1.9" fill="currentColor" stroke="none"/><circle cx="3.92" cy="14.63" r="1.4" fill="currentColor" stroke="none"/><circle cx="3.92" cy="9.37" r="1.4" fill="currentColor" stroke="none"/><circle cx="7.00" cy="5.12" r="1.9" fill="currentColor" stroke="none"/></svg>,
    crm:       <svg {...p}><circle cx="12" cy="12" r="10"/><path d="M8.56 2.75c4.37 6.03 6.02 9.42 8.03 17.72m2.54-15.38c-3.72 4.35-8.94 5.66-16.88 5.85m19.5 1.9c-3.5-.93-6.63-.82-8.94 0-2.58.92-5.01 2.86-7.44 6.32"/></svg>,
    hrm:       <svg {...p}><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>,
    import:    <svg {...p}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>,
    investors: <svg {...p}><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>,
    settings:  <svg {...p}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>,
  }
  const icon = icons[name] ?? icons['home']
  return <>{icon}</>
}

export default function Sidebar({ current, onNav, stockMode }: SidebarProps) {
  // Expanded is the default. Only an explicit collapse by this user, on this
  // browser, keeps the narrow rail: a missing key means "never chose", which
  // should land on the wider, more legible rail rather than the icon strip.
  // The rail rests as icons only. Bringing the cursor onto it shows the words; taking
  // the cursor away hides them again a moment later, as on Instagram. While it is open
  // this way it floats over the page, so the page behind does not jump about.
  // "Keep open" pins it: then it stays wide and the page makes room for it.
  const [pinned, setPinned] = useState<boolean>(() => {
    try { return localStorage.getItem(SIDEBAR_PIN_KEY) === '1' } catch { return false }
  })
  const [hover, setHover] = useState(false)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const expanded = pinned || hover
  const floating = hover && !pinned
  useEffect(() => {
    document.documentElement.style.setProperty('--sidebar', pinned ? SIDEBAR_W_EXPANDED : SIDEBAR_W_COLLAPSED)
    try { localStorage.setItem(SIDEBAR_PIN_KEY, pinned ? '1' : '0') } catch { /* private mode */ }
  }, [pinned])
  useEffect(() => () => { if (hoverTimer.current) clearTimeout(hoverTimer.current) }, [])
  // A short wait both ways, so brushing past the rail does not make it flap.
  // Only a real cursor opens it. A finger has no hover: on a touch screen a tap just
  // opens the page, and the top button opens or closes the words.
  const onRailEnter = (e: React.PointerEvent) => { if (e.pointerType !== 'mouse') return; if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = setTimeout(() => setHover(true), 90) }
  const onRailLeave = (e: React.PointerEvent) => { if (e.pointerType !== 'mouse') return; if (hoverTimer.current) clearTimeout(hoverTimer.current); hoverTimer.current = setTimeout(() => setHover(false), 260) }
  const togglePin = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current)
    // Unpinning folds it away at once, even though the cursor is still on it.
    if (pinned) { setPinned(false); setHover(false) } else setPinned(true)
  }

  const [salesOpen, setSalesOpen] = useState(false)
  const [expensesOpen, setExpensesOpen] = useState(false)
  const [crmOpen, setCrmOpen] = useState(false)
  const [circleOpen, setCircleOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [hrmOpen, setHrmOpen] = useState(false)
  const [vouchersOpen, setVouchersOpen] = useState(false)
  const [inventoryOpen, setInventoryOpen] = useState(false)
  const [accountsOpen, setAccountsOpen] = useState(false)

  // Reveal the submenu of whichever section the current page belongs to, so
  // deep links and refreshes land with the right group expanded. Manual
  // collapse still works: clicking the section header closes it without
  // navigating, so this effect (keyed on page change) does not re-open it.
  useEffect(() => {
    const INVENTORY_PAGES: Page[] = ['inventory', 'stock-transfer', 'stock-transfer-outgoing', 'stock-transfer-approvals', 'dispatch', 'stock-movements', 'stock-movement-report', 'stock-as-of', 'internal-use-returns', 'stock-count']
    // Exclusive, matching header-click behavior: navigating into a section
    // closes whichever other section was open. Before this, opening a page
    // from search or a deep link stacked its section UNDER the already-open
    // one, and the rail turned into a wall of items.
    const openOnly = (which: string) => {
      setVouchersOpen(which === 'vouchers'); setSalesOpen(which === 'sales')
      setExpensesOpen(which === 'expenses'); setCrmOpen(which === 'crm'); setCircleOpen(which === 'circle')
      setSettingsOpen(which === 'settings'); setHrmOpen(which === 'hrm')
      setAccountsOpen(which === 'accounts'); setInventoryOpen(which === 'inventory')
    }
    if (VOUCHER_PAGES.includes(current)) openOnly('vouchers')
    else if (SALES_PAGES.includes(current)) openOnly('sales')
    else if (EXPENSE_PAGES.includes(current)) openOnly('expenses')
    else if (CIRCLE_PAGES.includes(current)) openOnly('circle')
    else if (CRM_PAGES.includes(current)) openOnly('crm')
    else if (SETTINGS_PAGES.includes(current)) openOnly('settings')
    else if (HRM_PAGES.includes(current)) openOnly('hrm')
    else if (ACCOUNTS_PAGES.includes(current)) openOnly('accounts')
    else if (INVENTORY_PAGES.includes(current)) openOnly('inventory')
  }, [current])
  
  const { permissions, user } = useAuth()

  // Live count of transfers waiting to be received (in transit), so the
  // destination sees a badge instead of having to hunt for the page.
  const [incomingCount, setIncomingCount] = useState(0)
  const [stockInCount, setStockInCount] = useState(0)
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const { data } = await supabase.rpc('pending_stock_in_count')
        if (alive && typeof data === 'number') setStockInCount(data)
      } catch { /* ignore */ }
    }
    load()
    const t = setInterval(load, 60000)
    return () => { alive = false; clearInterval(t) }
  }, [current])
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const { count } = await supabase
          .from('stock_transfer_requests')
          .select('id', { count: 'exact', head: true })
          .eq('status', 'in_transit')
        if (alive && typeof count === 'number') setIncomingCount(count)
      } catch { /* ignore */ }
    }
    load()
    const t = setInterval(load, 60000)
    return () => { alive = false; clearInterval(t) }
  }, [current])
  const company = getActiveCompany()
  const CRM_HIDDEN = new Set(['services', 'konnect', 'crm'])

  // ── Stock Manager workspace sidebar ────────────────────────────────
  // A completely separate, minimal nav for workspace_role='stock'. The full
  // sidebar below is left exactly as-is (non-regression). Items still respect
  // the user's permissions, so a missing permission hides its icon.
  if (stockMode) {
    const STOCK_NAV: { label: string; page: Page; icon: string }[] = [
      { label: 'Home',      page: 'stock-dashboard',          icon: 'M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M9 22V12h6v10' },
      { label: 'Inventory', page: 'inventory',                icon: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z M3.27 6.96 12 12.01l8.73-5.05 M12 22.08V12' },
      { label: 'Receive',   page: 'purchase',                 icon: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4 M7 10l5 5 5-5 M12 15V3' },
      { label: 'Transfer',  page: 'stock-transfer',           icon: 'M16 3h5v5 M21 3l-7 7 M8 21H3v-5 M3 21l7-7' },
      { label: 'Approvals', page: 'stock-transfer-approvals', icon: 'M9 11l3 3L22 4 M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11' },
      { label: 'Dispatch',  page: 'dispatch',                 icon: 'M1 3h13v13H1z M14 8h4l3 3v5h-7 M5.5 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z M17.5 21a2 2 0 1 0 0-4 2 2 0 0 0 0 4z' },
      { label: 'Movements', page: 'stock-movements',           icon: 'M3 3v18h18 M7 14l4-4 4 4 4-6' },
      { label: 'Register',  page: 'stock-transfer-register',  icon: 'M18 20V10 M12 20V4 M6 20v-6' },
    ]
    const visibleStockNav = STOCK_NAV.filter(it => canAccessPage(it.page, permissions, user?.is_super_admin))

    return (
      <div style={{
        width: 'var(--sidebar)', background: 'var(--surface)',
        borderRight: '1px solid var(--border)', display: 'flex',
        flexDirection: 'column', alignItems: 'center',
        padding: '10px 0', flexShrink: 0, overflowY: 'auto', scrollbarWidth: 'none',
        position: 'relative'
      }}>
        {visibleStockNav.map(it => {
          const active = current === it.page
          return (
            <div
              key={it.page}
              onClick={() => onNav(it.page)}
              style={{
                position: 'relative',
                width: 52, height: 52, display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center', gap: 3,
                borderRadius: 10,
                borderLeft: `2px solid ${active ? 'var(--accent)' : 'transparent'}`,
                background: active ? 'var(--accent-dim)' : 'transparent',
                transition: 'all .15s', margin: '1px 0', cursor: 'pointer'
              }}
            >
              <svg width="20" height="20" fill="none" stroke={active ? 'var(--accent)' : 'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                <path d={it.icon} />
              </svg>
              <span style={{
                fontSize: 8, fontWeight: 600,
                color: active ? 'var(--accent)' : 'var(--text3)',
                textTransform: 'uppercase', letterSpacing: '.4px'
              }}>{it.label}</span>
              {((it.page === 'stock-transfer-approvals' && incomingCount > 0) || (it.page === 'stock-movements' && stockInCount > 0)) && (
                <span style={{ position: 'absolute', top: 4, right: 8, minWidth: 15, height: 15, padding: '0 3px', borderRadius: 8, background: it.page === 'stock-movements' ? 'var(--yellow, #d97706)' : 'var(--accent)', color: '#fff', fontSize: 8, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  {it.page === 'stock-movements' ? stockInCount : incomingCount}
                </span>
              )}
            </div>
          )
        })}

        {/* Company indicator */}
        <div style={{ marginTop: 'auto', padding: '12px 4px', textAlign: 'center', borderTop: '1px solid var(--border)' }}>
          <div style={{ width: 8, height: 8, borderRadius: '50%', background: company.color, margin: '0 auto 4px' }} />
          <div style={{ fontSize: 7, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.5px', lineHeight: 1.3 }}>
            {company.shortName}
          </div>
        </div>
      </div>
    )
  }

  // Build NAV dynamically based on company
  const NAV: (
    | { icon: string; label: string; page: Page; hasSub?: boolean; coming?: boolean; badge?: number }
    | { sep: true }
  )[] = [
    { icon: 'home',      label: 'Home',      page: 'dashboard' as Page },
    { sep: true },
    { icon: 'vouchers',  label: 'Vouchers',  page: 'vouchers' as Page, hasSub: true },
    { icon: 'accounts',  label: 'Accounts',  page: 'chart-of-accounts' as Page, hasSub: true },
    { icon: 'expense',   label: 'Expenses',  page: 'expense-register' as Page, hasSub: true },
    { icon: 'sales',     label: 'Sales',     page: 'sales' as Page,     hasSub: true },
    { icon: 'customers', label: 'Customers', page: 'customers' as Page },
    { icon: 'suppliers', label: 'Suppliers', page: 'suppliers' as Page },
    { icon: 'ship',     label: 'Imports',   page: 'import-register' as Page },
    { icon: 'inventory', label: 'Inventory', page: 'inventory' as Page, hasSub: true },
    // Bundles only for companies that don't hide them
    ...(!company.hideBundles ? [{ icon: 'inventory', label: 'Bundles', page: 'bundles' as Page }] : []),
    { icon: 'reports',   label: 'Reports',   page: 'reports' as Page },
    { sep: true },
    // Investors only for companies that show them
    ...(company.showInvestors ? [{ icon: 'investors', label: 'Investors Hub', page: 'investors-hub' as Page }] : []),
    { icon: 'services',  label: 'Services',  page: 'services' as Page },
    { icon: 'konnect',   label: 'Circle',    page: 'circle-home' as Page, hasSub: true },
    { icon: 'crm',       label: 'CRM',       page: 'crm-hub' as Page,    hasSub: true },
    { icon: 'hrm',       label: 'HRM',       page: 'hrm' as Page,       hasSub: true },
    { sep: true },
    { icon: 'import',    label: 'Data Import', page: 'data-import' as Page },
    { icon: 'settings',  label: 'Settings',  page: 'settings' as Page, hasSub: true },
  ]

  // Filter NAV based on company (hide CRM for wholesale)
  const filteredNav = company.hideCRM
    ? NAV.filter(item => !('icon' in item && CRM_HIDDEN.has(item.icon || '')))
    : NAV

  const isSalesActive = SALES_PAGES.includes(current)
  const isExpenseActive = EXPENSE_PAGES.includes(current)
  const isCrmActive = CRM_PAGES.includes(current)
  const isCircleActive = CIRCLE_PAGES.includes(current)
  const isSettingsActive = SETTINGS_PAGES.includes(current)
  const isHrmActive = HRM_PAGES.includes(current)
  
  // Filter NAV items based on permissions
  const canAccess = (page: Page) => canAccessPage(page, permissions, user?.is_super_admin)
  
  // Filter sub-menu items
  const visibleSalesSub = SALES_SUB.filter(sub => canAccess(sub.page))
  const visibleExpenseSub = EXPENSE_SUB.filter(sub => canAccess(sub.page))
  const visibleCrmSub = CRM_SUB.filter(sub => canAccess(sub.page))
  const visibleCircleSub = CIRCLE_SUB.filter(sub => canAccess(sub.page))
  const visibleSettingsSub = SETTINGS_SUB.filter(sub => canAccess(sub.page))
  const visibleHrmSub = HRM_SUB.filter(sub => canAccess(sub.page))

  // Customers waiting for a WhatsApp reply (migration 060). Only users holding
  // the WhatsApp Inbox permission poll; everyone else sees nothing.
  const waAllowed = canAccessPage('whatsapp-centre', permissions, user?.is_super_admin)
  const waInbox = useWaInbox(waAllowed)
  const waWaiting = waAllowed && waInbox.allowed ? waInbox.items.length : 0
  const visibleVouchersSub = VOUCHERS_SUB.filter(sub => canAccess(sub.page))
  const visibleInventorySub = INVENTORY_SUB.filter(sub => canAccess(sub.page))
  const visibleAccountsSub = ACCOUNTS_SUB.filter(sub => canAccess(sub.page))

  return (
    <div onPointerEnter={onRailEnter} onPointerLeave={onRailLeave}
      style={{ width: 'var(--sidebar)', flexShrink: 0, position: 'relative', zIndex: 60 }}>
    <div className={expanded ? 'sb-rail sb-rail-x' : 'sb-rail'} style={{
      position: 'absolute', top: 0, left: 0, bottom: 0,
      width: expanded ? SIDEBAR_W_EXPANDED : SIDEBAR_W_COLLAPSED, background: 'var(--surface)',
      borderRight: '1px solid var(--border)', display: 'flex',
      flexDirection: 'column', alignItems: expanded ? 'stretch' : 'center',
      padding: '10px 0', overflowY: 'auto', overflowX: 'hidden', scrollbarWidth: 'none',
      boxShadow: floating ? '14px 0 36px rgba(0,0,0,.28)' : 'none',
    }}>
      {SB_CSS}
      <style>{'@keyframes waSideRing{0%{box-shadow:0 0 0 0 rgba(217,45,32,.6)}70%{box-shadow:0 0 0 7px rgba(217,45,32,0)}100%{box-shadow:0 0 0 0 rgba(217,45,32,0)}}.wa-side-dot{animation:waSideRing 1.3s ease-out infinite}@media (prefers-reduced-motion:reduce){.wa-side-dot{animation:none}}'}</style>

      {/* Rail head: the collapse toggle, pinned above the nav so its position
          never moves as sections open and close. */}
      <div
        onClick={togglePin}
        title={pinned ? 'Collapse the sidebar to icons. It will open when you point at it.' : 'Keep the sidebar open'}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer',
          justifyContent: expanded ? 'flex-start' : 'center',
          padding: expanded ? '8px 22px' : '8px 0', margin: '0 0 6px',
          color: 'var(--text3)',
          position: 'sticky', top: -10, zIndex: 2, background: 'var(--surface)',
          alignSelf: 'stretch',
        }}>
        <svg width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"
          style={{ transform: pinned ? 'rotate(180deg)' : 'none', transition: 'transform .2s', flexShrink: 0 }}>
          <path d="M13 17l5-5-5-5 M6 17l5-5-5-5" />
        </svg>
        {expanded && <span style={{ fontSize: 12.5, fontWeight: 500, whiteSpace: 'nowrap' }}>{pinned ? 'Collapse' : 'Keep open'}</span>}
      </div>

      {filteredNav.map((item, i) => {
        if ('sep' in item && item.sep) return (
          <div key={i} style={expanded ? { height: 10 } : { width: 36, height: 1, background: 'var(--border)', margin: '6px 0' }} />
        )

        // Narrow type: after sep guard, item must be a nav item
        if (!('page' in item)) return null
        const navItem = item as { icon: string; label: string; page: Page; hasSub?: boolean; coming?: boolean; badge?: number }

        // Skip items user can't access (except coming soon items)
        // The Circle group shows when the user may open any page inside it.
        if (navItem.page === 'circle-home' && navItem.hasSub && visibleCircleSub.length === 0) return null
        if (!navItem.coming && navItem.page && !canAccess(navItem.page as Page)) {
          // For parent items (Sales, CRM, Settings), check if any sub-items are accessible
          if (navItem.page === 'sales' && visibleSalesSub.length === 0) return null
          if (navItem.page === 'crm-hub' && visibleCrmSub.length === 0) return null
          if (navItem.page === 'settings' && visibleSettingsSub.length === 0) return null
          if (navItem.page === 'hrm' && visibleHrmSub.length === 0) return null
          if (navItem.page === 'inventory' && visibleInventorySub.length === 0) return null
          // For non-parent items, just skip
          if (navItem.page === 'expense-register' && visibleExpenseSub.length === 0) return null
          if (!['sales', 'crm-hub', 'settings', 'hrm', 'vouchers', 'inventory', 'expense-register', 'circle-home'].includes(navItem.page as string)) return null
        }

        const isVoucherActive = VOUCHER_PAGES.includes(current)
        const isImportActive = IMPORT_PAGES.includes(current)
        const isAccountsActive = ACCOUNTS_PAGES.includes(current)
        const active =
          current === navItem.page ||
          (navItem.page === 'vouchers' && isVoucherActive && !isSalesActive && !isCrmActive && !isSettingsActive && !isHrmActive) ||
          (navItem.page === 'sales' && isSalesActive) ||
          (navItem.page === 'expense-register' && isExpenseActive) ||
          (navItem.page === 'import-register' && isImportActive) ||
          (navItem.page === 'crm-hub' && isCrmActive) ||
          (navItem.page === 'circle-home' && isCircleActive) ||
          (navItem.page === 'settings' && isSettingsActive) ||
          (navItem.page === 'hrm' && isHrmActive) ||
          (navItem.page === 'chart-of-accounts' && isAccountsActive)

        const isSalesItem = navItem.page === 'sales'
        const isExpenseItem = navItem.page === 'expense-register'
        const isCrmItem = navItem.page === 'crm-hub'
        const isCircleItem = navItem.page === 'circle-home' && Boolean(navItem.hasSub)
        const isSettingsItem = navItem.page === 'settings'
        const isHrmItem = navItem.page === 'hrm'
        const isVouchersItem = navItem.page === 'vouchers'
        const isInventoryItem = navItem.page === 'inventory'
        const isAccountsItem = navItem.page === 'chart-of-accounts'

        return (
          <div key={i} style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: expanded ? 'stretch' : 'center' }}>
            <div
              onClick={() => {
                if (navItem.coming || !navItem.page) return
                if (isExpenseItem) {
                  if (expensesOpen) { setExpensesOpen(false) } else {
                    setExpensesOpen(true)
                    setSalesOpen(false); setVouchersOpen(false); setInventoryOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setAccountsOpen(false)
                    requestExpenseRegisterTab('transactions')
                    onNav('expense-register')
                  }
                } else if (isSalesItem) {
                  if (salesOpen) { setSalesOpen(false) } else {
                    setSalesOpen(true)
                    setExpensesOpen(false); setVouchersOpen(false); setInventoryOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setAccountsOpen(false)
                    onNav('sales')
                  }
                } else if (isVouchersItem) {
                  if (vouchersOpen) { setVouchersOpen(false) } else {
                    setVouchersOpen(true)
                    setSalesOpen(false); setInventoryOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false); setAccountsOpen(false)
                    onNav('vouchers')
                  }
                } else if (isInventoryItem) {
                  if (inventoryOpen) { setInventoryOpen(false) } else {
                    setInventoryOpen(true)
                    setVouchersOpen(false); setSalesOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false); setAccountsOpen(false)
                    onNav('inventory')
                  }
                } else if (isAccountsItem) {
                  if (accountsOpen) { setAccountsOpen(false) } else {
                    setAccountsOpen(true)
                    setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false)
                    onNav('chart-of-accounts')
                  }
                } else if (isCrmItem) {
                  if (crmOpen) { setCrmOpen(false) } else {
                    setCrmOpen(true)
                    setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false); setAccountsOpen(false); setCircleOpen(false)
                    onNav('crm-hub')
                  }
                } else if (isCircleItem) {
                  if (circleOpen) { setCircleOpen(false) } else {
                    setCircleOpen(true)
                    setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setCrmOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false); setAccountsOpen(false)
                    // Open the first Circle page this user is allowed to see.
                    if (visibleCircleSub[0]) onNav(visibleCircleSub[0].page)
                  }
                } else if (isSettingsItem) {
                  if (settingsOpen) { setSettingsOpen(false) } else {
                    setSettingsOpen(true)
                    setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setCrmOpen(false); setCircleOpen(false); setHrmOpen(false); setExpensesOpen(false); setAccountsOpen(false)
                    onNav('settings')
                  }
                } else if (isHrmItem) {
                  if (hrmOpen) { setHrmOpen(false) } else {
                    setHrmOpen(true)
                    setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setExpensesOpen(false); setAccountsOpen(false)
                    onNav('hrm')
                  }
                } else {
                  setVouchersOpen(false); setInventoryOpen(false); setSalesOpen(false); setCrmOpen(false); setCircleOpen(false); setSettingsOpen(false); setHrmOpen(false); setExpensesOpen(false)
                  onNav(navItem.page)
                }
              }}
              className="sb-key"
              title={expanded ? undefined : navItem.label}
              style={expanded ? {
                display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 14,
                height: 44, padding: '0 12px', borderRadius: 10,
                background: active ? 'var(--accent-dim)' : 'transparent',
                opacity: navItem.coming ? 0.45 : 1,
                margin: '1px 10px',
                position: 'relative', cursor: navItem.coming ? 'default' : 'pointer'
              } : {
                width: 46, height: 46, display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center',
                borderRadius: 12,
                background: active ? 'var(--accent-dim)' : 'transparent',
                opacity: navItem.coming ? 0.45 : 1,
                margin: '2px 0',
                position: 'relative', cursor: navItem.coming ? 'default' : 'pointer'
              }}>
              <span style={{ fontSize: 18, display: 'flex', flexShrink: 0 }}><SideIcon name={navItem.icon || 'home'} active={active} /></span>
              {/* Readable rows: normal case at a comfortable size. Only the current
                  page is bold. When the rail is collapsed the label is the
                  tooltip (the row's title), so the rail is icons only. */}
              {expanded && <span className="sb-label" style={{
                fontSize: 14, fontWeight: active ? 700 : 500,
                color: active ? 'var(--text)' : 'var(--text2)',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0,
              }}>{navItem.label}</span>}

              {Boolean(isExpenseItem || isSalesItem || isVouchersItem || isInventoryItem || isAccountsItem || isCrmItem || isCircleItem || isSettingsItem || isHrmItem) && (
                <span style={{ 
                  position:'absolute', right: expanded ? 12 : 3, top:'50%', 
                  transform:`translateY(-50%) rotate(${(isExpenseItem && expensesOpen) || (isSalesItem && salesOpen) || (isVouchersItem && vouchersOpen) || (isInventoryItem && inventoryOpen) || (isAccountsItem && accountsOpen) || (isCrmItem && crmOpen) || (isCircleItem && circleOpen) || (isSettingsItem && settingsOpen) || (isHrmItem && hrmOpen) ? 90 : 0}deg)`, 
                  transition:'transform .2s', color:'var(--text3)', fontSize: expanded ? 15 : 9, lineHeight: 1 
                }}>›</span>
              )}

              {Boolean(isCrmItem) && waWaiting > 0 && (
                <span className="wa-side-dot" title={`WhatsApp: ${waWaiting} wanasubiri jibu`} style={{
                  // expanded: sits inline after the label; collapsed: pinned to the icon's corner
                  position: expanded ? 'static' : 'absolute', top: 3, right: 6, marginLeft: expanded ? 2 : 0, marginRight: expanded ? 20 : 0, flexShrink: 0,
                  minWidth: 16, height: 16, padding: '0 4px', boxSizing: 'border-box',
                  borderRadius: 999, background: '#D92D20', color: '#fff', fontSize: 9.5, fontWeight: 800,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>{waWaiting}</span>
              )}

              {navItem.badge && (
                <span style={{
                  position: 'absolute', top: 5, right: 6, minWidth: 14, height: 14,
                  background: 'var(--red)', borderRadius: 7, fontSize: 7, fontWeight: 800,
                  color: '#fff', display: 'flex', alignItems: 'center',
                  justifyContent: 'center', padding: '0 3px'
                }}>{navItem.badge}</span>
              )}

              {navItem.coming && (
                <span style={{
                  position: 'absolute', top: expanded ? '50%' : 2, right: expanded ? 12 : 0, transform: expanded ? 'translateY(-50%)' : 'none', background: 'var(--surface3)',
                  border: '1px solid var(--border)', borderRadius: expanded ? 20 : 3, fontSize: expanded ? 10 : 6,
                  fontWeight: 600, color: 'var(--text3)', padding: expanded ? '2px 8px' : '1px 3px'
                }}>{expanded ? 'Soon' : 'SOON'}</span>
              )}
            </div>

            {/* Inventory sub-menu */}
            {Boolean(isInventoryItem) && inventoryOpen && visibleInventorySub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleInventorySub.map(sub => {
                  const subActive = current === sub.page
                  const subBadge = sub.page === 'stock-transfer-approvals' ? (incomingCount || 0) : sub.page === 'stock-movements' ? (stockInCount || 0) : 0
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ position:'relative', display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                      {subBadge > 0 && (
                        <span style={{ position:'absolute', top:2, right:8, minWidth:14, height:14, padding:'0 3px', borderRadius:7, background:'var(--accent)', color:'#fff', fontSize:8, fontWeight:800, display:'flex', alignItems:'center', justifyContent:'center' }}>{subBadge}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* Accounts sub-menu */}
            {Boolean(isAccountsItem) && accountsOpen && visibleAccountsSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleAccountsSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Vouchers sub-menu */}
            {Boolean(isVouchersItem) && vouchersOpen && visibleVouchersSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleVouchersSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Expenses sub-menu */}
            {Boolean(isExpenseItem) && expensesOpen && visibleExpenseSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleExpenseSub.map(sub => {
                  // Tab items (Budget, Recurring) all point at expense-register;
                  // only the plain Register item shows the active highlight to
                  // avoid three rows lighting up at once.
                  const subActive = current === sub.page && !sub.tab
                  return (
                    <div key={sub.label} onClick={() => { if (sub.page === 'expense-register') requestExpenseRegisterTab(sub.tab || 'transactions'); onNav(sub.page) }}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Sales sub-menu */}
            {Boolean(isSalesItem) && salesOpen && visibleSalesSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleSalesSub.map(sub => {
                  // Reports and Targets both point at sales-register; only the
                  // plain Reports row shows the active highlight (same rule as
                  // the Expenses tab shortcuts) so two rows never light at once.
                  const subActive = current === sub.page && !sub.tab
                  return (
                    <div key={sub.label} onClick={() => { if (sub.page === 'sales-register') requestSalesRegisterTab(sub.tab || 'transactions'); onNav(sub.page) }}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* CRM sub-menu */}
            {Boolean(isCrmItem) && crmOpen && visibleCrmSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleCrmSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ position:'relative', display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                      {sub.page === 'whatsapp-centre' && waWaiting > 0 && (
                        <span className="wa-side-dot" title={`${waWaiting} wanasubiri jibu`} style={{
                          position: expanded ? 'static' : 'absolute', top: 2, right: 6, marginLeft: expanded ? 'auto' : 0,
                          minWidth: 16, height: 16, padding: '0 4px', borderRadius: 999, background: '#D92D20', color: '#fff',
                          fontSize: 9.5, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center',
                        }}>{waWaiting}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {/* Circle sub-menu */}
            {Boolean(isCircleItem) && circleOpen && visibleCircleSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleCircleSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Settings sub-menu */}
            {Boolean(isSettingsItem) && settingsOpen && visibleSettingsSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleSettingsSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}

            {/* HRM sub-menu */}
            {Boolean(isHrmItem) && hrmOpen && visibleHrmSub.length > 0 && (
              <div className="sb-submenu" style={expanded ? SUBMENU_OPEN : SUBMENU_RAIL}>
                {visibleHrmSub.map(sub => {
                  const subActive = current === sub.page
                  return (
                    <div key={sub.page} onClick={() => onNav(sub.page)}
                      className="sb-sub"
                      title={expanded ? undefined : sub.label}
                      style={{ display:'flex', flexDirection: expanded ? 'row' : 'column', alignItems:'center', gap: expanded ? 10 : 0, padding: expanded ? '8px 10px' : '6px 4px', cursor:'pointer',
                        borderRadius: expanded ? 8 : 0,
                        background: subActive ? 'var(--accent-dim)' : 'transparent',
                      }}>
                      <svg width="15" height="15" style={{ flexShrink: 0 }} fill="none" stroke={subActive?'var(--accent)':'var(--text3)'} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                        <path d={sub.icon}/>
                      </svg>
                      <span className="sb-sublabel" style={expanded ? { fontSize:13, fontWeight: subActive ? 700 : 500, color:subActive?'var(--accent)':'var(--text2)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' } : { fontSize:7, fontWeight:600, color:subActive?'var(--accent)':'var(--text3)', textTransform:'uppercase', letterSpacing:'.3px', marginTop:2, textAlign:'center', lineHeight:1.2 }}>{sub.label}</span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}

      {/* Company indicator */}
      <div style={{ marginTop: 'auto', padding: '12px 4px', textAlign: 'center', borderTop: '1px solid var(--border)' }}>
        <div style={{ width: 8, height: 8, borderRadius: '50%', background: company.color, margin: '0 auto 4px' }} />
        <div style={{ fontSize: 7, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.5px', lineHeight: 1.3 }}>
          {company.shortName}
        </div>
      </div>
    </div>
    </div>
  )
}
