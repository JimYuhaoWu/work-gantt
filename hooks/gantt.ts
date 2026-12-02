import type { Milestone, Status } from '../types'

/** a milestone as a row draws it: `key` places dependency arrows; `earliest` is set when its prerequisites make it late */
export type RowMilestone = Milestone & { key?: string; earliest?: number }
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
  milestones: RowMilestone[]
  activity: Activity[]
  progress: number
  /** 0 = top level; a thread is drawn indented under its parent */
  depth: number
  /** threads under it: drawn as a summary bracket over theirs */
  kids: number
  /** its threads are shown below it */
  isOpen: boolean
  /** drawn taller: milestone names always, a taller activity band, a detail line */
  isHighlighted: boolean
  /** the detail lines (\n between) under a highlighted row's name */
  detail?: string
  /** waiting on someone since `since` (a day number): hatched to today, amber once due a chase */
  waiting?: { since: number; on: string; days: number; isDue: boolean }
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

export const STATUS_COLOR: Record<Status, string> = { active: '#2ea36f', paused: '#9aa0a6', blocked: '#e0453a', done: '#4f7cff' }

const ROW = 36
/** a highlighted row: room for detail lines and a taller activity band */
const ROW_HI = 58
const HEAD = 34

const STYLE = [
  '<style>',
  '.bg{fill:#ffffff}.ms{stroke:#ffffff}.t{fill:#1f2328}.d{fill:#6e7781}.g{stroke:#d0d7de}.w{fill:#f6f7f9}.bl{fill:#8c959f}.row:hover .hl{fill:rgba(127,127,127,.10)}.sel{fill:rgba(79,124,255,.10)}.hi{fill:rgba(212,160,23,.07)}',
  '@media (prefers-color-scheme: dark){.bg{fill:#16181d}.ms{stroke:#16181d}.t{fill:#e6edf3}.d{fill:#9198a1}.g{stroke:#353b44}.w{fill:#1c1f25}.bl{fill:#8b949e}}',
  '</style>',
].join('')

const open = (w: number, h: number, k: number): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w * k)}" height="${Math.round(h * k)}" viewBox="0 0 ${w.toFixed(1)} ${h}" font-family="system-ui,-apple-system,Segoe UI,sans-serif">${STYLE}<rect class="bg" x="0" y="0" width="${w.toFixed(1)}" height="${h}"/>`

/**
 * `links`: prerequisite -> dependent milestone keys; an arrow is drawn for each pair whose diamonds are both on
 * screen, red when the dependent cannot keep its date.
 */
export const ganttChart = (
  rows: readonly Row[],
  from: number,
  days: number,
  today: number,
  size: ChartSize,
  links: readonly { from: string; to: string }[] = [],
): Chart => {
  const k = Math.min(4, Math.max(0.75, size.scale))
  const paneW = Math.max(300, size.paneWidth) / k
  // threads indent and highlighted rows carry detail lines: give the names more room
  const isRich = rows.some(r => r.isHighlighted || r.depth > 0)
  const LABEL = Math.round(Math.min(isRich ? 240 : 200, Math.max(110, paneW * (isRich ? 0.36 : 0.3))))
  const plotW = Math.max(200, (paneW - LABEL - 4) * Math.max(1, size.wide))
  const px = plotW / days
  const x = (d: number): number => (d - from) * px
  const clampX = (d: number): number => Math.min(Math.max(x(d), 0), plotW)
  // a highlighted row that waits on someone needs one more line under its name
  const heights = rows.map(r => (r.isHighlighted ? ROW_HI + (r.waiting ? 12 : 0) : ROW))
  const tops: number[] = []
  let y = HEAD
  for (const h of heights) {
    tops.push(y)
    y += h
  }
  const H = Math.max(y, HEAD + ROW) + 18
  const cut = (t: string, n: number): string => (t.length > n ? `${t.slice(0, Math.max(1, n - 1))}…` : t)

  // the names column
  const L: string[] = [open(LABEL, H, k)]
  L.push(`<line class="g" x1="0" y1="${HEAD}" x2="${LABEL}" y2="${HEAD}" stroke-width="1"/>`)
  rows.forEach((r, i) => {
    const top = tops[i]
    const rh = heights[i]
    const mid = top + 13
    const x0 = 4 + Math.min(r.depth, 4) * 12
    const dot = x0 + 13
    const nx = dot + 12
    const threads = r.kids ? ` · ${r.kids} thread${r.kids > 1 ? 's' : ''}${r.isOpen ? '' : ' (folded)'}` : ''
    L.push(`<g class="row"><title>${esc(`${r.name}${threads}`)}</title>`)
    L.push(`<rect class="${r.isSelected ? 'sel' : r.isHighlighted ? 'hi' : 'hl'}" x="0" y="${top}" width="${LABEL}" height="${rh}" fill="transparent"/>`)
    // a thread's tie to its parent
    if (r.depth > 0) L.push(`<path class="g" d="M${x0 - 5} ${top} V${mid} H${x0 + 5}" fill="none" stroke-width="1"/>`)
    if (r.kids > 0) L.push(`<text class="d" x="${x0}" y="${mid + 3.5}" font-size="9">${r.isOpen ? '▾' : '▸'}</text>`)
    L.push(`<circle cx="${dot}" cy="${mid}" r="4.5" fill="${STATUS_COLOR[r.status]}"/>`)
    if (r.isStale) L.push(`<circle cx="${dot}" cy="${mid}" r="7" fill="none" stroke="#d4a017" stroke-width="1.5"/>`)
    if (r.waiting) L.push(`<circle cx="${dot}" cy="${mid}" r="7" fill="none" stroke="${r.waiting.isDue ? '#d4a017' : '#9aa0a6'}" stroke-width="1.5" stroke-dasharray="2 2"/>`)
    const room = Math.max(6, Math.floor((LABEL - nx - 4) / 7) - (r.isHighlighted ? 2 : 0))
    const star = r.isHighlighted ? '<tspan fill="#d4a017">★ </tspan>' : ''
    L.push(`<text class="t" x="${nx}" y="${mid + 4}" font-size="${r.depth > 0 ? 12 : 12.5}" font-weight="${r.isSelected || r.isHighlighted ? 700 : 500}">${star}${esc(cut(r.name, room))}</text>`)
    if (r.isHighlighted && r.detail) {
      r.detail
        .split('\n')
        .slice(0, 2)
        .forEach((t, j) => L.push(`<text class="d" x="${nx}" y="${top + 31 + j * 13}" font-size="10">${esc(cut(t, Math.floor((LABEL - nx - 2) / 5)))}</text>`))
    }
    // who it waits on, under the name (and under a highlighted row's detail lines)
    if (r.waiting) {
      const wy = r.isHighlighted ? top + 31 + (r.detail ? r.detail.split('\n').slice(0, 2).length : 0) * 13 : top + 29
      L.push(
        `<text x="${nx}" y="${wy}" font-size="10" font-weight="600" fill="${r.waiting.isDue ? '#b8860b' : '#8c959f'}">${esc(cut(`⏳ ${r.waiting.days}d${r.waiting.isDue ? ', chase' : ''} · ${r.waiting.on}`, Math.floor((LABEL - nx - 2) / 6.2)))}</text>`,
      )
    }
    L.push('</g>')
    L.push(`<line class="g" x1="0" y1="${top + rh}" x2="${LABEL}" y2="${top + rh}" stroke-width="0.5"/>`)
  })
  L.push('</svg>')

  // the timeline
  const out: string[] = [open(plotW, H, k)]
  out.push(
    '<defs><pattern id="wg-wait-g" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2.2" height="6" fill="#9aa0a6" fill-opacity="0.75"/></pattern>' +
      '<pattern id="wg-wait-a" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2.2" height="6" fill="#d4a017"/></pattern></defs>',
  )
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

  /** where each milestone's diamond is drawn, for the dependency arrows */
  const pos = new Map<string, { cx: number; cy: number; isRisk: boolean }>()
  rows.forEach((r, i) => {
    const top = tops[i]
    const rh = heights[i]
    const mid = top + 13
    const threads = r.kids ? ` · ${r.kids} thread${r.kids > 1 ? 's' : ''}` : ''
    const wait = r.waiting ? ` · waiting on ${r.waiting.on} ${r.waiting.days}d${r.waiting.isDue ? ' (chase)' : ''}` : ''
    const tip = `${r.name} · ${r.status}${threads}${wait}${r.isStale ? ' · no session in 7+ days' : ''} · ${short(dayIso(r.span.start))} → ${r.span.isOpenEnd ? 'open' : short(dayIso(r.span.end))}`
    out.push(`<g class="row"><title>${esc(tip)}</title>`)
    out.push(`<rect class="${r.isSelected ? 'sel' : r.isHighlighted ? 'hi' : 'hl'}" x="0" y="${top}" width="${plotW}" height="${rh}" fill="transparent"/>`)
    const s = r.span
    if (s.end >= from && s.start <= from + days) {
      const bx = clampX(s.start)
      const bw = Math.max(3, clampX(s.end + 1) - bx)
      // a project with threads is their summary: a slimmer bar with brackets at its ends
      const isSum = r.kids > 0
      const by = isSum ? top + 9 : top + 7
      const bh = isSum ? 8 : 12
      const rx = isSum ? 2 : 4
      out.push(
        `<rect x="${bx.toFixed(1)}" y="${by}" width="${bw.toFixed(1)}" height="${bh}" rx="${rx}" fill="${r.color}" fill-opacity="${r.status === 'done' ? 0.25 : 0.3}"${s.isOpenEnd ? ` stroke="${r.color}" stroke-dasharray="3 2"` : ''}/>`,
      )
      const pw = bw * Math.min(1, Math.max(0, r.progress))
      if (pw > 0) out.push(`<rect x="${bx.toFixed(1)}" y="${by}" width="${pw.toFixed(1)}" height="${bh}" rx="${rx}" fill="${r.color}" fill-opacity="0.85"/>`)
      if (isSum) {
        if (x(s.start) >= 0) out.push(`<path d="M${bx.toFixed(1)} ${by} v${bh + 5} l5 -5 z" fill="${r.color}"/>`)
        if (!s.isOpenEnd && x(s.end + 1) <= plotW) out.push(`<path d="M${(bx + bw).toFixed(1)} ${by} v${bh + 5} l-5 -5 z" fill="${r.color}"/>`)
      }
    }
    // waiting on someone: hatched from the day it began to today, with who beside it
    if (r.waiting && r.waiting.since <= today && today >= from && r.waiting.since <= from + days) {
      const wx = clampX(r.waiting.since)
      const ww = Math.max(4, clampX(today + 1) - wx)
      const color = r.waiting.isDue ? '#d4a017' : '#9aa0a6'
      out.push(
        `<rect x="${wx.toFixed(1)}" y="${top + 4}" width="${ww.toFixed(1)}" height="18" rx="2" fill="url(#wg-wait-${r.waiting.isDue ? 'a' : 'g'})" stroke="${color}" stroke-width="1"><title>${esc(`Waiting on ${r.waiting.on} since ${short(dayIso(r.waiting.since))} (${r.waiting.days}d)${r.waiting.isDue ? ' · due a chase' : ''}`)}</title></rect>`,
      )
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
    // a highlighted row gives the days worked a taller band
    const band = r.isHighlighted ? 20 : 8
    for (const a of r.activity) {
      if (a.day < from || a.day >= from + days) continue
      const h = Math.min(band, 2 + (a.prompts * 0.8 + a.work / 40) * (band / 8))
      out.push(
        `<rect x="${(x(a.day) + px * 0.15).toFixed(1)}" y="${(top + rh - 3 - h).toFixed(1)}" width="${Math.max(1.5, px * 0.7).toFixed(1)}" height="${h.toFixed(1)}" fill="${r.color}" fill-opacity="0.9"><title>${esc(short(dayIso(a.day)))}: ${a.prompts} prompts, ${a.work} Claude replies</title></rect>`,
      )
    }
    for (const m of r.milestones) {
      const d = dayNum(m.date)
      if (d < from || d > from + days) continue
      const cx = x(d) + px / 2
      const late = !m.done && d < today
      // its prerequisites end too late: a dashed diamond at the earliest day it can happen
      const isRisk = !m.done && m.earliest !== undefined && m.earliest > d
      if (m.key !== undefined) pos.set(m.key, { cx, cy: top + 13, isRisk })
      if (isRisk && m.earliest !== undefined) {
        const gx = Math.min(x(m.earliest) + px / 2, plotW - 9)
        out.push(`<line x1="${(cx + 8).toFixed(1)}" y1="${top + 13}" x2="${(gx - 8).toFixed(1)}" y2="${top + 13}" stroke="#d4a017" stroke-width="1.5" stroke-dasharray="2 2"/>`)
        out.push(
          `<path d="M${gx.toFixed(1)} ${top + 5} l8 8 l-8 8 l-8 -8 z" fill="none" stroke="#d4a017" stroke-width="1.6" stroke-dasharray="3 2"><title>${esc(m.name)}: cannot be before ${esc(short(dayIso(m.earliest)))} (its prerequisites), planned ${esc(short(m.date))}</title></path>`,
        )
      }
      const look = m.done
        ? `class="ms" fill="${r.color}" stroke-width="2"`
        : late
          ? 'fill="#e0453a" stroke="#e0453a" stroke-width="1.6"'
          : `class="bg" stroke="${r.color}" stroke-width="2"`
      out.push(
        `<path d="M${cx.toFixed(1)} ${top + 5} l8 8 l-8 8 l-8 -8 z" ${look}><title>${esc(m.name)} · ${esc(short(m.date))}${m.done ? ' · done' : late ? ' · OVERDUE' : ''}${m.baseline && m.baseline !== m.date ? ` · was ${esc(short(m.baseline))}` : ''}</title></path>`,
      )
      // with room, or on a highlighted row, name the milestone beside its diamond
      if (px * 7 >= 60 || r.isHighlighted) out.push(`<text class="d" x="${(cx + 11).toFixed(1)}" y="${top + 16}" font-size="9.5">${esc(m.name.length > 22 ? `${m.name.slice(0, 21)}…` : m.name)}</text>`)
    }
    out.push('</g>')
    out.push(`<line class="g" x1="0" y1="${top + rh}" x2="${plotW}" y2="${top + rh}" stroke-width="0.5"/>`)
  })
  // dependency arrows: from a prerequisite's diamond to the one that waits on it
  for (const l of links) {
    const a = pos.get(l.from)
    const b = pos.get(l.to)
    if (a === undefined || b === undefined) continue
    const color = b.isRisk ? '#e0453a' : '#8c959f'
    const x1 = a.cx + 9
    const x2 = b.cx - 9
    const xm = x2 - 6 > x1 ? x2 - 6 : x1 + 6
    const d = a.cy === b.cy ? `M${x1.toFixed(1)} ${a.cy} H${x2.toFixed(1)}` : `M${x1.toFixed(1)} ${a.cy} H${xm.toFixed(1)} V${b.cy} H${x2.toFixed(1)}`
    out.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="1.3"${b.isRisk ? ' stroke-dasharray="4 2"' : ''}/>`)
    out.push(`<path d="M${x2.toFixed(1)} ${b.cy} l-5 -3.2 v6.4 z" fill="${color}"/>`)
  }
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
