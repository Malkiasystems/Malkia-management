// ============================================================================
// teamToday.ts — what the dashboard may say about the team today
//
// The Team panel used to show "full house today" whenever nobody had an
// attendance row marked on leave. It never looked at who had come in, so it
// said "full house" before anyone clocked in, with half the team marked
// absent, and with people away on approved leave (a leave request does not
// write to the attendance sheet). It also read attendance through the
// viewer's own access, and most staff can only read their own row.
//
// The numbers now come from one database function, hrm_team_today(), which
// counts for the whole company and returns totals only, never names. Each
// active employee lands in exactly one state:
//
//   present     clocked in today, on time
//   late        clocked in today, late
//   on leave    approved leave covers today, or marked on leave, and has not
//               clocked in (someone who came in anyway counts as present)
//   absent      marked absent
//   not marked  nothing recorded for them yet
//
// "Full house" is only said when it is true: every active person clocked in.
// ============================================================================

export interface TeamToday {
  headcount: number
  onLeave: number
  /** False when the detailed count could not be read. Then only headcount and
   *  onLeave are meaningful, and nothing is claimed about who is in. */
  detailed: boolean
  present: number
  late: number
  absent: number
  notMarked: number
}

export type TeamTone = 'good' | 'warn' | 'bad' | 'muted'
export interface TeamChip { text: string; tone: TeamTone }

const n = (v: unknown) => Math.max(0, Math.round(Number(v) || 0))

/** Read the function's reply. Anything unexpected is treated as "not detailed". */
export function teamFromRpc(data: unknown): TeamToday | null {
  if (!data || typeof data !== 'object') return null
  const d = data as Record<string, unknown>
  if (d.headcount === undefined || d.headcount === null) return null
  return {
    headcount: n(d.headcount), onLeave: n(d.on_leave), present: n(d.present), late: n(d.late),
    absent: n(d.absent), notMarked: n(d.not_marked), detailed: true,
  }
}

/** The old reading, kept as a fallback: headcount and a leave count, no more. */
export function teamBasic(headcount: number, onLeave: number): TeamToday {
  return { headcount: n(headcount), onLeave: n(onLeave), detailed: false, present: 0, late: 0, absent: 0, notMarked: 0 }
}

/** People who are not at work today, for the hollow seats on the roster. */
export function teamAway(t: TeamToday): number {
  return Math.min(t.headcount, t.onLeave + (t.detailed ? t.absent : 0))
}

/** The short labels shown beside the headcount, most important first. */
export function teamChips(t: TeamToday): TeamChip[] {
  if (t.headcount <= 0) return []
  if (!t.detailed) {
    return t.onLeave > 0 ? [{ text: `${t.onLeave} on leave today`, tone: 'warn' }] : []
  }
  const chips: TeamChip[] = []
  const clockedIn = t.present + t.late
  if (clockedIn >= t.headcount) chips.push({ text: 'full house today', tone: 'good' })
  if (t.onLeave > 0) chips.push({ text: `${t.onLeave} on leave`, tone: 'warn' })
  if (t.absent > 0) chips.push({ text: `${t.absent} absent`, tone: 'bad' })
  if (t.late > 0) chips.push({ text: `${t.late} late`, tone: 'warn' })
  if (t.notMarked > 0) {
    chips.push(clockedIn === 0 && t.absent === 0
      ? { text: t.notMarked >= t.headcount ? 'attendance not marked yet' : `${t.notMarked} not marked yet`, tone: 'muted' }
      : { text: `${t.notMarked} not clocked in yet`, tone: 'muted' })
  }
  return chips
}

/** One line for the small Team card: "6 in · 1 on leave · 1 absent". */
export function teamLine(t: TeamToday): string {
  if (!t.detailed) return `active · ${t.onLeave} on leave today`
  const clockedIn = t.present + t.late
  if (t.headcount > 0 && t.notMarked >= t.headcount) return 'active · attendance not marked yet'
  const parts = [`${clockedIn} in${t.late > 0 ? ` (${t.late} late)` : ''}`]
  if (t.onLeave > 0) parts.push(`${t.onLeave} on leave`)
  if (t.absent > 0) parts.push(`${t.absent} absent`)
  if (t.notMarked > 0) parts.push(`${t.notMarked} not marked`)
  return `active · ${parts.join(' · ')}`
}
