import type { Plan, Project, WorkSession } from '../types'
import { dayIso, dayNum, short } from './dates'
import { projectOf, treeOrder } from './plan'

// ---------- how long sessions were at work ----------
//
// A session counts as at work in a 5-minute slot when it wrote a line then, and a quiet
// stretch of up to 15 minutes between two lines counts too (a long tool run, reading a reply).
// This is session time, not time at the desk: a session working through a long job alone counts.

const DAY_MS = 86_400_000
const SLOT_MS = 300_000
export const GAP_MS = 15 * 60_000
const SLOT_HOURS = SLOT_MS / 3_600_000

/** marks the slots from the line before (when the gap is short) to this line */
export const markSlots = (slots: Map<string, Set<number>>, prevMs: number | undefined, ms: number, offsetHours: number): void => {
  const off = offsetHours * 3_600_000
  const fromMs = prevMs !== undefined && ms > prevMs && ms - prevMs <= GAP_MS ? prevMs : ms
  for (let t = Math.floor((fromMs + off) / SLOT_MS) * SLOT_MS; t <= ms + off; t += SLOT_MS) {
    const day = dayIso(Math.floor(t / DAY_MS))
    let set = slots.get(day)
    if (set === undefined) {
      set = new Set()
      slots.set(day, set)
    }
    set.add(Math.floor((t % DAY_MS) / SLOT_MS))
  }
}

/** the project a session's time goes to: '' when none claims it, undefined when it is hidden */
export const timeKey =
  (plan: Plan) =>
  (s: WorkSession): string | undefined => {
    const id = projectOf(plan, s) ?? ''
    if (id === '-') return undefined
    return id === '' || plan.projects.some(p => p.id === id) ? id : ''
  }

/**
 * Hours per key in each of `n` periods of `len` days from `from` (up to `to`). A slot two keys
 * share (parallel sessions in two projects) counts half to each, so the hours add up to wall-clock time.
 */
const timeByPeriod = (
  sessions: readonly WorkSession[],
  keyOf: (s: WorkSession) => string | undefined,
  from: number,
  to: number,
  len: number,
): Map<string, number>[] => {
  const slotKeys = new Map<number, Set<string>>()
  for (const s of sessions) {
    if (s.slots === undefined) continue
    const key = keyOf(s)
    if (key === undefined) continue
    for (const [day, list] of Object.entries(s.slots)) {
      const d = dayNum(day)
      if (d < from || d > to) continue
      for (const n of list) {
        const k = d * 288 + n
        let set = slotKeys.get(k)
        if (set === undefined) {
          set = new Set()
          slotKeys.set(k, set)
        }
        set.add(key)
      }
    }
  }
  const out = Array.from({ length: Math.max(1, Math.ceil((to - from + 1) / len)) }, () => new Map<string, number>())
  for (const [k, keys] of slotKeys) {
    const m = out[Math.floor((Math.floor(k / 288) - from) / len)]
    for (const key of keys) m.set(key, (m.get(key) ?? 0) + SLOT_HOURS / keys.size)
  }
  return out
}

/** hours per key over the days [from, to], split as `timeByPeriod` splits them */
export const timeBy = (sessions: readonly WorkSession[], keyOf: (s: WorkSession) => string | undefined, from: number, to: number): Map<string, number> =>
  timeByPeriod(sessions, keyOf, from, to, to - from + 1)[0]

export const mondayOf = (d: number): number => d - ((new Date(d * DAY_MS).getUTCDay() + 6) % 7)

export type TimeTable = {
  /** each week's Monday, oldest first; the last is this week */
  starts: number[]
  /** per week: project id ('' = no project) -> hours, its threads' included */
  rolled: Map<string, number>[]
  /** per week: all hours */
  total: number[]
}

/** `descOf(id)`: every thread under a project, at any depth */
export const timeTable = (
  plan: Plan,
  sessions: readonly WorkSession[],
  descOf: (id: string) => readonly Project[],
  today: number,
  weeks: number,
): TimeTable => {
  const keyOf = timeKey(plan)
  const thisMonday = mondayOf(today)
  const starts = Array.from({ length: weeks }, (_, i) => thisMonday - (weeks - 1 - i) * 7)
  const perWeek = timeByPeriod(sessions, keyOf, starts[0], today, 7)
  const rolled: Map<string, number>[] = []
  const total: number[] = []
  starts.forEach((_, i) => {
    const own = perWeek[i] ?? new Map<string, number>()
    const m = new Map<string, number>()
    for (const p of plan.projects) {
      const h = [p, ...descOf(p.id)].reduce((n, q) => n + (own.get(q.id) ?? 0), 0)
      if (h > 0) m.set(p.id, h)
    }
    if ((own.get('') ?? 0) > 0) m.set('', own.get('') as number)
    rolled.push(m)
    total.push([...own.values()].reduce((a, b) => a + b, 0))
  })
  return { starts, rolled, total }
}

/** "3.5 h", "40 min" */
export const hours = (h: number): string => (h <= 0 ? '–' : h < 1 ? `${Math.round(h * 60)} min` : `${h < 10 ? h.toFixed(1) : Math.round(h)} h`)

// ---------- the drawing ----------

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const STYLE = [
  '<style>',
  '.bg{fill:#ffffff}.t{fill:#1f2328}.d{fill:#6e7781}.g{stroke:#d0d7de}.tr{fill:#eef0f3}',
  '@media (prefers-color-scheme: dark){.bg{fill:#16181d}.t{fill:#e6edf3}.d{fill:#9198a1}.g{stroke:#353b44}.tr{fill:#252931}}',
  '</style>',
].join('')

const OTHER = '#9aa0a6'

/** stacked hours per week (top-level projects), then a table of every project with time in the window */
export const timeChart = (
  plan: Plan,
  t: TimeTable,
  colorOf: (id: string) => string,
  size: { paneWidth: number; scale: number },
): { svg: string; width: number; height: number } => {
  const k = Math.min(4, Math.max(0.75, size.scale))
  const W = Math.max(320, Math.min(900, size.paneWidth / k))
  const n = t.starts.length
  const last = n - 1
  const roots = plan.projects.filter(p => p.parent === undefined)
  const sum = (id: string): number => t.rolled.reduce((a, m) => a + (m.get(id) ?? 0), 0)
  const order = [...roots].filter(p => sum(p.id) > 0).sort((a, b) => sum(b.id) - sum(a.id))
  const max = Math.max(1, ...t.total)
  const out: string[] = []
  let y = 16
  out.push(`<text class="t" x="0" y="${y}" font-size="13" font-weight="700">Session time per week</text>`)
  y += 10
  const LX = 66
  const RX = W - 52
  const BH = 16
  const ROWH = 22
  t.starts.forEach((start, i) => {
    const top = y + i * ROWH
    const label = i === last ? 'this week' : i === last - 1 ? 'last week' : short(dayIso(start))
    out.push(`<text class="${i >= last - 1 ? 't' : 'd'}" x="0" y="${top + 12}" font-size="11"${i === last ? ' font-weight="700"' : ''}>${label}</text>`)
    out.push(`<rect class="tr" x="${LX}" y="${top}" width="${(RX - LX).toFixed(1)}" height="${BH}" rx="3"/>`)
    let x = LX
    const parts = [...order.map(p => ({ id: p.id, name: p.name })), { id: '', name: 'Not in a project' }]
    for (const part of parts) {
      const h = t.rolled[i].get(part.id) ?? 0
      if (h <= 0) continue
      const w = ((RX - LX) * h) / max
      out.push(
        `<rect x="${x.toFixed(1)}" y="${top}" width="${Math.max(0.5, w).toFixed(1)}" height="${BH}" fill="${part.id === '' ? OTHER : colorOf(part.id)}" fill-opacity="${part.id === '' ? 0.5 : 0.85}"><title>${esc(`${part.name}: ${hours(h)} (week of ${short(dayIso(start))})`)}</title></rect>`,
      )
      x += w
    }
    out.push(`<text class="t" x="${(RX + 6).toFixed(1)}" y="${top + 12}" font-size="11" font-weight="600">${t.total[i] > 0 ? hours(t.total[i]) : '–'}</text>`)
  })
  y += n * ROWH + 18

  // the table: every project with time in the window, in tree order
  const C3 = W
  const C2 = W - 64
  const C1 = W - 128
  out.push(`<text class="d" x="0" y="${y}" font-size="10.5" font-weight="600">PROJECT</text>`)
  out.push(`<text class="d" x="${C1}" y="${y}" font-size="10.5" font-weight="600" text-anchor="end">THIS WK</text>`)
  out.push(`<text class="d" x="${C2}" y="${y}" font-size="10.5" font-weight="600" text-anchor="end">LAST WK</text>`)
  out.push(`<text class="d" x="${C3}" y="${y}" font-size="10.5" font-weight="600" text-anchor="end">${n} WKS</text>`)
  y += 6
  out.push(`<line class="g" x1="0" y1="${y}" x2="${W}" y2="${y}" stroke-width="1"/>`)
  const rows = treeOrder(plan)
    .filter(o => sum(o.p.id) > 0)
    .map(o => ({ id: o.p.id, name: o.p.name, depth: o.depth }))
  if (sum('') > 0) rows.push({ id: '', name: 'Not in a project (Inbox)', depth: 0 })
  const room = Math.max(8, Math.floor((C1 - 50) / 6.4))
  for (const r of rows) {
    y += 20
    const x0 = r.depth * 14
    const color = r.id === '' ? OTHER : colorOf(r.id)
    if (r.depth > 0) out.push(`<path class="g" d="M${x0 - 8} ${y - 16} V${y - 4} H${x0 - 2}" fill="none" stroke-width="1"/>`)
    out.push(`<rect x="${x0}" y="${y - 10}" width="10" height="10" rx="2" fill="${color}"/>`)
    const name = r.name.length > room - r.depth * 2 ? `${r.name.slice(0, room - r.depth * 2 - 1)}…` : r.name
    out.push(`<text class="t" x="${x0 + 15}" y="${y}" font-size="12"${r.depth === 0 ? ' font-weight="600"' : ''}>${esc(name)}</text>`)
    const a = t.rolled[last].get(r.id) ?? 0
    const b = last > 0 ? (t.rolled[last - 1].get(r.id) ?? 0) : 0
    out.push(`<text class="t" x="${C1}" y="${y}" font-size="12" text-anchor="end">${hours(a)}</text>`)
    out.push(`<text class="d" x="${C2}" y="${y}" font-size="12" text-anchor="end">${hours(b)}</text>`)
    out.push(`<text class="d" x="${C3}" y="${y}" font-size="12" text-anchor="end">${hours(sum(r.id))}</text>`)
  }
  if (rows.length === 0) {
    y += 20
    out.push(`<text class="d" x="0" y="${y}" font-size="12">No session time yet: the next rescan measures it.</text>`)
  }
  const H = y + 12
  const vw = Math.round(W + 8)
  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(vw * k)}" height="${Math.round(H * k)}" viewBox="-4 0 ${vw} ${H}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">${STYLE}<rect class="bg" x="-4" y="0" width="${vw}" height="${H}"/>${out.join('')}</svg>`,
    width: Math.round(vw * k),
    height: Math.round(H * k),
  }
}
