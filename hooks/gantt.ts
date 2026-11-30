import type { Milestone, Status } from '../types'
import { dayIso, dayNum, monthName, short } from './dates'
import type { Activity, Span } from './plan'

export type Row = {
  id: string
  name: string
  color: string
  status: Status
  isStale: boolean
  isSelected: boolean
  span: Span
  baseline?: { start: number; end: number }
  milestones: Milestone[]
  activity: Activity[]
  progress: number
}

export type ChartSize = {
  /** CSS pixels the pane gives the chart */
  paneWidth: number
  /** magnification of everything drawn: text, rows, bars, markers (1 = 100%) */
  scale: number
  /** timeline width as a multiple of what fits beside the names; above 1 it scrolls sideways */
  wide: number
}

/** two drawings that line up row for row: the names (fixed) and the timeline (may scroll) */
export type Chart = {
  labels: string
  plot: string
  /** CSS pixels */
  labelWidth: number
  plotWidth: number
  height: number
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const STATUS_COLOR: Record<Status, string> = { active: '#2ea36f', paused: '#9aa0a6', blocked: '#e0453a', done: '#4f7cff' }

const ROW = 36
const HEAD = 34

const STYLE = [
  '<style>',
  '.bg{fill:#ffffff}.ms{stroke:#ffffff}.t{fill:#1f2328}.d{fill:#6e7781}.g{stroke:#d0d7de}.w{fill:#f6f7f9}.bl{fill:#8c959f}.row:hover .hl{fill:rgba(127,127,127,.10)}.sel{fill:rgba(79,124,255,.10)}',
  '@media (prefers-color-scheme: dark){.bg{fill:#16181d}.ms{stroke:#16181d}.t{fill:#e6edf3}.d{fill:#9198a1}.g{stroke:#353b44}.w{fill:#1c1f25}.bl{fill:#8b949e}}',
  '</style>',
].join('')

const open = (w: number, h: number, k: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w * k)}" height="${Math.round(h * k)}" viewBox="0 0 ${w.toFixed(1)} ${h}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">${STYLE}<rect class="bg" x="0" y="0" width="${w.toFixed(1)}" height="${h}"/>`

export const ganttChart = (rows: readonly Row[], from: number, days: number, today: number, size: ChartSize): Chart => {
  const k = Math.min(4, Math.max(0.75, size.scale))
  const paneW = Math.max(300, size.paneWidth) / k
  const LABEL = Math.round(Math.min(200, Math.max(110, paneW * 0.3)))
  const nameMax = Math.max(10, Math.floor((LABEL - 26) / 7))
  const plotW = Math.max(200, (paneW - LABEL - 4) * Math.max(1, size.wide))
  const px = plotW / days
  const x = (d: number): number => (d - from) * px
  const clampX = (d: number): number => Math.min(Math.max(x(d), 0), plotW)
  const H = HEAD + Math.max(1, rows.length) * ROW + 18

  // the names column
  const L: string[] = [open(LABEL, H, k)]
  L.push(`<line class="g" x1="0" y1="${HEAD}" x2="${LABEL}" y2="${HEAD}" stroke-width="1"/>`)
  rows.forEach((r, i) => {
    const top = HEAD + i * ROW
    const mid = top + 13
    L.push(`<g class="row"><title>${esc(r.name)}</title>`)
    L.push(`<rect class="${r.isSelected ? 'sel' : 'hl'}" x="0" y="${top}" width="${LABEL}" height="${ROW}" fill="transparent"/>`)
    L.push(`<circle cx="10" cy="${mid}" r="4.5" fill="${STATUS_COLOR[r.status]}"/>`)
    if (r.isStale) L.push(`<circle cx="10" cy="${mid}" r="7" fill="none" stroke="#d4a017" stroke-width="1.5"/>`)
    const name = r.name.length > nameMax ? `${r.name.slice(0, nameMax - 1)}…` : r.name
    L.push(`<text class="t" x="22" y="${mid + 4}" font-size="12.5" font-weight="${r.isSelected ? 700 : 500}">${esc(name)}</text>`)
    L.push('</g>')
    L.push(`<line class="g" x1="0" y1="${top + ROW}" x2="${LABEL}" y2="${top + ROW}" stroke-width="0.5"/>`)
  })
  L.push('</svg>')

  // the timeline
  const out: string[] = [open(plotW, H, k)]
  if (px >= 6) {
    for (let d = from; d < from + days; d += 1) {
      const wd = new Date(d * 86_400_000).getUTCDay()
      if (wd === 0 || wd === 6) out.push(`<rect class="w" x="${x(d).toFixed(1)}" y="${HEAD}" width="${px.toFixed(1)}" height="${H - HEAD}"/>`)
    }
  }
  for (let d = from; d <= from + days; d += 1) {
    const iso = dayIso(d)
    const isMonth = iso.endsWith('-01')
    const isMonday = new Date(d * 86_400_000).getUTCDay() === 1
    if (isMonth) {
      out.push(`<line class="g" x1="${x(d).toFixed(1)}" y1="2" x2="${x(d).toFixed(1)}" y2="${H}" stroke-width="1"/>`)
      out.push(`<text class="t" x="${(x(d) + 3).toFixed(1)}" y="12" font-size="11" font-weight="600">${monthName(d)}${iso.slice(5, 7) === '01' ? ` ${iso.slice(0, 4)}` : ''}</text>`)
    } else if (isMonday && px * 7 > 14) {
      out.push(`<line class="g" x1="${x(d).toFixed(1)}" y1="${HEAD - 6}" x2="${x(d).toFixed(1)}" y2="${H}" stroke-width="0.5" stroke-dasharray="2 3"/>`)
    }
    // day numbers: every day when days are wide enough, else every Monday when weeks are
    const label = px >= 16 || (isMonday && px * 7 > 30)
    if (label && !isMonth) out.push(`<text class="d" x="${(x(d) + 2).toFixed(1)}" y="${HEAD - 8}" font-size="9">${Number(iso.slice(8, 10))}</text>`)
  }
  out.push(`<line class="g" x1="0" y1="${HEAD}" x2="${plotW}" y2="${HEAD}" stroke-width="1"/>`)
  if (rows.length === 0) out.push(`<text class="d" x="8" y="${HEAD + 22}" font-size="12">No projects yet.</text>`)

  rows.forEach((r, i) => {
    const top = HEAD + i * ROW
    const mid = top + 13
    const tip = `${r.name} · ${r.status}${r.isStale ? ' · no session in 7+ days' : ''} · ${short(dayIso(r.span.start))} → ${r.span.isOpenEnd ? 'open' : short(dayIso(r.span.end))}`
    out.push(`<g class="row"><title>${esc(tip)}</title>`)
    out.push(`<rect class="${r.isSelected ? 'sel' : 'hl'}" x="0" y="${top}" width="${plotW}" height="${ROW}" fill="transparent"/>`)
    const s = r.span
    if (s.end >= from && s.start <= from + days) {
      const bx = clampX(s.start)
      const bw = Math.max(3, clampX(s.end + 1) - bx)
      out.push(
        `<rect x="${bx.toFixed(1)}" y="${top + 7}" width="${bw.toFixed(1)}" height="12" rx="4" fill="${r.color}" fill-opacity="${r.status === 'done' ? 0.25 : 0.3}"${s.isOpenEnd ? ` stroke="${r.color}" stroke-dasharray="3 2"` : ''}/>`,
      )
      const pw = bw * Math.min(1, Math.max(0, r.progress))
      if (pw > 0) out.push(`<rect x="${bx.toFixed(1)}" y="${top + 7}" width="${pw.toFixed(1)}" height="12" rx="4" fill="${r.color}" fill-opacity="0.85"/>`)
    }
    if (r.baseline) {
      const b = r.baseline
      const bx = clampX(b.start)
      const bw = Math.max(2, clampX(b.end + 1) - bx)
      out.push(`<rect class="bl" x="${bx.toFixed(1)}" y="${top + 21}" width="${bw.toFixed(1)}" height="2.5" rx="1"><title>Baseline ${esc(short(dayIso(b.start)))} → ${esc(short(dayIso(b.end)))}</title></rect>`)
      const slip = s.end - b.end
      if (slip !== 0 && !s.isOpenEnd) {
        const sx = Math.min(clampX(s.end + 1) + 4, plotW - 34)
        out.push(`<text x="${sx.toFixed(1)}" y="${mid + 4}" font-size="10" font-weight="600" fill="${slip > 0 ? '#e0453a' : '#2ea36f'}">${slip > 0 ? '+' : ''}${slip}d</text>`)
      }
    }
    for (const a of r.activity) {
      if (a.day < from || a.day >= from + days) continue
      const h = Math.min(8, 2 + a.prompts * 0.8 + a.work / 40)
      out.push(
        `<rect x="${(x(a.day) + px * 0.15).toFixed(1)}" y="${(top + ROW - 3 - h).toFixed(1)}" width="${Math.max(1.5, px * 0.7).toFixed(1)}" height="${h.toFixed(1)}" fill="${r.color}" fill-opacity="0.9"><title>${esc(short(dayIso(a.day)))}: ${a.prompts} prompts, ${a.work} Claude replies</title></rect>`,
      )
    }
    for (const m of r.milestones) {
      const d = dayNum(m.date)
      if (d < from || d > from + days) continue
      const cx = x(d) + px / 2
      const late = !m.done && d < today
      const look = m.done
        ? `class="ms" fill="${r.color}" stroke-width="2"`
        : late
          ? 'fill="#e0453a" stroke="#e0453a" stroke-width="1.6"'
          : `class="bg" stroke="${r.color}" stroke-width="2"`
      out.push(
        `<path d="M${cx.toFixed(1)} ${top + 5} l8 8 l-8 8 l-8 -8 z" ${look}><title>${esc(m.name)} · ${esc(short(m.date))}${m.done ? ' · done' : late ? ' · OVERDUE' : ''}${m.baseline && m.baseline !== m.date ? ` · was ${esc(short(m.baseline))}` : ''}</title></path>`,
      )
      // with room, name the milestone beside its diamond
      if (px * 7 >= 60) out.push(`<text class="d" x="${(cx + 11).toFixed(1)}" y="${top + 16}" font-size="9.5">${esc(m.name.length > 22 ? `${m.name.slice(0, 21)}…` : m.name)}</text>`)
    }
    out.push('</g>')
    out.push(`<line class="g" x1="0" y1="${top + ROW}" x2="${plotW}" y2="${top + ROW}" stroke-width="0.5"/>`)
  })
  if (today >= from && today <= from + days) {
    const tx = x(today) + px / 2
    out.push(`<line x1="${tx.toFixed(1)}" y1="${HEAD - 4}" x2="${tx.toFixed(1)}" y2="${H - 14}" stroke="#e0453a" stroke-width="1.5"/>`)
    out.push(`<text x="${Math.max(12, tx).toFixed(1)}" y="${H - 4}" font-size="9.5" font-weight="700" fill="#e0453a" text-anchor="middle">today</text>`)
  }
  out.push('</svg>')
  return {
    labels: L.join(''),
    plot: out.join(''),
    labelWidth: Math.round(LABEL * k),
    plotWidth: Math.round(plotW * k),
    height: Math.round(H * k),
  }
}
