import type { Milestone, Project, Summary, WorkSession } from '../types'
import { dayIso, dayNum, rel, short } from './dates'
import type { Info, Model } from './model'
import { waitOf } from './model'
import { hours, timeBy, timeKey } from './time'

// ---------- the weekly report: one page over every project, from what the pane already knows ----------

const lineOf = (m: Milestone, q: Project, p: Project, today: number): string =>
  `${q.id === p.id ? '' : `[${q.name}] `}${m.name} (${short(m.date)}${m.done ? '' : `, ${rel(dayNum(m.date), today)}`})`

/** the last 7 days, today included */
export const weeklyReport = (model: Model, sessions: readonly WorkSession[], sums: Readonly<Record<string, Summary>>, today: number): string => {
  const { plan } = model
  const from = today - 6
  const info = (p: Project): Info => model.info.get(p.id) as Info
  const own = timeBy(sessions, timeKey(plan), from, today)
  const timeOf = (p: Project): number => [p, ...info(p).desc].reduce((n, q) => n + (own.get(q.id) ?? 0), 0)
  const total = [...own.values()].reduce((a, b) => a + b, 0)
  const inWeek = (iso: string | undefined): boolean => iso !== undefined && dayNum(iso) >= from && dayNum(iso) <= today

  type Facts = { p: Project; time: number; done: string[]; late: string[]; next: string[]; sessions: WorkSession[] }
  const factsOf = (p: Project): Facts => {
    const it = info(p)
    const ms = it.ms
    return {
      p,
      time: timeOf(p),
      done: ms.filter(x => x.m.done && inWeek(x.m.doneOn)).map(x => lineOf(x.m, x.q, p, today)),
      late: ms.filter(x => !x.m.done && x.q.status !== 'done' && dayNum(x.m.date) < today).map(x => lineOf(x.m, x.q, p, today)),
      next: ms
        .filter(x => !x.m.done && dayNum(x.m.date) >= today)
        .sort((a, b) => (a.m.date < b.m.date ? -1 : 1))
        .slice(0, 3)
        .map(x => lineOf(x.m, x.q, p, today)),
      sessions: it.list.filter(s => s.lastActive !== '' && dayNum(s.lastActive.slice(0, 10)) >= from),
    }
  }

  // a top-level project is reported when it is open or something happened in it this week
  const roots = plan.projects
    .filter(p => p.parent === undefined)
    .map(factsOf)
    .filter(f => f.p.status !== 'done' || f.time > 0 || f.done.length > 0)
    .sort((a, b) => b.time - a.time || a.p.name.localeCompare(b.p.name))
  const all = roots.flatMap(f => [f, ...info(f.p).desc.map(factsOf)])
  const nDone = roots.reduce((n, f) => n + f.done.length, 0)
  const nLate = roots.reduce((n, f) => n + f.late.length, 0)
  const nSoon = model.dueSoon.length
  const waits = model.waiting
  const quiet = roots.filter(f => f.p.status === 'active' && f.time === 0)
  const risksIn = (p: Project): string[] => {
    const ids = new Set([p.id, ...info(p).desc.map(q => q.id)])
    return model.atRisk
      .filter(r => ids.has(r.ref.p.id))
      .map(r => `${r.ref.p.id === p.id ? '' : `[${r.ref.p.name}] `}${r.ref.m.name}: planned ${short(r.ref.m.date)}, not before ${short(dayIso(r.earliest))}${r.by.length ? ` (after ${r.by.map(b => b.m.name).join(', ')})` : ''}`)
  }
  const cell = (xs: string[]): string => (xs.length ? xs.join('; ').replace(/\|/g, '/') : '–')

  const out: string[] = []
  out.push(`# Weekly report · ${short(dayIso(from))} – ${short(dayIso(today))}, ${dayIso(today).slice(0, 4)}`)
  out.push('')
  out.push(
    `**${hours(total)}** of session time across ${roots.filter(f => f.time > 0).length} projects (parallel sessions split, so this is wall-clock time; it counts while a session is at work, not time at the desk). ` +
      `Milestones: ${nDone} done this week, ${nLate} late, ${nSoon} due in the next 14 days${model.atRisk.length ? `, ${model.atRisk.length} at risk from late prerequisites` : ''}.` +
      (waits.length ? ` Waiting on others in ${waits.length} project${waits.length > 1 ? 's' : ''}${waits.some(w => w.isDue) ? `, ${waits.filter(w => w.isDue).length} due a chase` : ''}.` : ''),
  )
  out.push('')
  out.push('| Project | Status | Time | Done this week | Late | Next |')
  out.push('|---|---|---|---|---|---|')
  for (const f of roots) out.push(`| ${f.p.name} | ${f.p.status} | ${hours(f.time)} | ${cell(f.done)} | ${cell(f.late)} | ${cell(f.next.slice(0, 1))} |`)
  const other = own.get('') ?? 0
  if (other > 0) out.push(`| *Not in a project* |  | ${hours(other)} |  |  |  |`)

  if (waits.length) {
    out.push('')
    out.push('## Waiting on others')
    for (const w of waits) {
      const ws = w.p.waiting
      if (ws === undefined) continue
      out.push(
        `- **${w.p.name}**: ${ws.on}, since ${short(ws.since)} (${w.days} days)${ws.chased ? `, last chased ${short(ws.chased)}` : ''}${w.isDue ? ' — **due a chase**' : ''}`,
      )
    }
  }

  for (const f of roots) {
    const p = f.p
    const it = info(p)
    out.push('')
    out.push(`## ${p.name} · ${p.status} · ${hours(f.time)}`)
    if (p.note) out.push(`*${p.note}*`)
    if (f.done.length) out.push(`- **Done this week:** ${f.done.join('; ')}`)
    if (f.late.length) out.push(`- **Late:** ${f.late.join('; ')}`)
    if (f.next.length) out.push(`- **Next:** ${f.next.join('; ')}`)
    const risks = risksIn(p)
    if (risks.length) out.push(`- **At risk:** ${risks.join('; ')}`)
    const w = waitOf(p, today)
    if (w !== undefined && p.waiting) out.push(`- **Waiting on:** ${p.waiting.on} since ${short(p.waiting.since)} (${w.days} days)${w.isDue ? ', due a chase' : ''}`)
    if (f.sessions.length) out.push(`- **Sessions:** ${f.sessions.slice(0, 5).map(s => `${s.title} (${short(s.lastActive.slice(0, 10))})`).join('; ')}${f.sessions.length > 5 ? `; +${f.sessions.length - 5} more` : ''}`)
    else out.push('- **Sessions:** none this week')
    if (it.desc.length) {
      out.push('- **Threads:**')
      for (const t of all.filter(x => it.desc.includes(x.p))) {
        const depth = t.p.parent === p.id ? 1 : 2
        const tw = waitOf(t.p, today)
        const bits = [t.p.status, hours(t.time)]
        if (t.done.length) bits.push(`done: ${t.done.join('; ')}`)
        if (t.next.length) bits.push(`next: ${t.next[0]}`)
        if (tw !== undefined && t.p.waiting) bits.push(`waiting on ${t.p.waiting.on} ${tw.days}d`)
        out.push(`${'  '.repeat(depth)}- ${t.p.name}: ${bits.join(' · ')}`)
      }
    }
    const digest = sums[`p:${p.id}`]
    if (digest) {
      const age = today - dayNum(digest.at)
      out.push(`- **State** (AI digest of ${short(digest.at.slice(0, 10))}${age > 7 ? `, ${age} days old` : ''}):`)
      out.push('')
      for (const l of digest.text.split('\n')) out.push(`  > ${l}`)
    }
  }

  if (quiet.length) {
    out.push('')
    out.push(`**Active but no session this week:** ${quiet.map(f => f.p.name).join(', ')}`)
  }
  out.push('')
  out.push(`*Work Gantt, ${dayIso(today)}. "Done this week" lists milestones ticked in the pane since v0.4, or seen ticked in the plan file by it.*`)
  return out.join('\n')
}
