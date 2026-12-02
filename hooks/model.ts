import type { Milestone, Plan, Project, Status, View, WorkSession } from '../types'
import { dayIso, dayNum, isDate, rel, short } from './dates'
import type { Row } from './gantt'
import { depsOf, keyOf, risksOf } from './deps'
import type { Deps, Risk } from './deps'
import { activityOf, colorOf, descendantsOf, kidsOf, sessionsBy, spanOf } from './plan'
import type { Activity, Span } from './plan'

// ---------- what the pane draws, from the plan and the sessions ----------

const ORDER: Record<Status, number> = { blocked: 0, active: 1, paused: 2, done: 3 }

/** a project with its threads rolled in: their sessions, days, milestones and extent */
export type Info = {
  /** its own sessions and its threads', newest first */
  list: WorkSession[]
  act: Activity[]
  span: Span
  kids: Project[]
  /** every thread below it, at any depth */
  desc: Project[]
  /** its milestones and its threads', each with the project it sits on */
  ms: { m: Milestone; q: Project }[]
  /** it, or a project above it, is highlighted */
  inStar: boolean
}

/** a project waiting on someone: days since it began, and whether it is due a chase */
export type Wait = { p: Project; days: number; isDue: boolean }

export const waitOf = (p: Project, today: number): Wait | undefined => {
  const w = p.waiting
  if (w === undefined || p.status === 'done' || !isDate(w.since)) return undefined
  const last = w.chased !== undefined && isDate(w.chased) ? dayNum(w.chased) : dayNum(w.since)
  return { p, days: today - dayNum(w.since), isDue: today - last >= (w.every ?? 7) }
}

export type Model = {
  plan: Plan
  today: number
  rows: Row[]
  by: Map<string, WorkSession[]>
  info: Map<string, Info>
  overdue: { p: Project; m: Milestone }[]
  dueSoon: { p: Project; m: Milestone }[]
  stale: Project[]
  waiting: Wait[]
  deps: Deps
  /** milestones whose prerequisites end too late for their dates */
  atRisk: Risk[]
  /** every project's colour: a thread takes its parent's unless it sets its own */
  colors: Map<string, string>
}

/** threads shown: as the person last set it, else shown inside a highlighted project or when they hold the selected one */
export const isOpenIn = (view: View, p: Project, it: Info): boolean =>
  view.open?.[p.id] ?? (it.inStar || (view.selected !== undefined && it.desc.some(d => d.id === view.selected)))

export const buildModel = (plan: Plan, sessions: readonly WorkSession[], view: View, today: number): Model => {
  const by = sessionsBy(plan, sessions)
  const kids = kidsOf(plan)
  const byId = new Map(plan.projects.map(p => [p.id, p]))
  const from = today - view.back
  const info = new Map<string, Info>()
  const starredAbove = (p: Project): boolean => {
    for (let up = p.parent !== undefined ? byId.get(p.parent) : undefined, n = 0; up !== undefined && n < 20; n += 1) {
      if (up.highlight === true) return true
      up = up.parent !== undefined ? byId.get(up.parent) : undefined
    }
    return false
  }
  const fill = (p: Project): Info => {
    const had = info.get(p.id)
    if (had !== undefined) return had
    const sub = kids.get(p.id) ?? []
    const subInfo = sub.map(fill)
    const list = [...(by.get(p.id) ?? []), ...subInfo.flatMap(i => i.list)].sort((a, b) => (a.lastActive < b.lastActive ? 1 : -1))
    const act = activityOf(list)
    const it: Info = {
      list,
      act,
      span: spanOf(p, act, today, subInfo.flatMap(i => [i.span.start, i.span.end])),
      kids: sub,
      desc: descendantsOf(kids, p.id),
      ms: [...p.milestones.map(m => ({ m, q: p })), ...subInfo.flatMap(i => i.ms)],
      inStar: p.highlight === true || starredAbove(p),
    }
    info.set(p.id, it)
    return it
  }
  plan.projects.forEach(fill)

  // a thread takes its parent's colour unless it sets its own
  const colorFor = (p: Project): string => {
    const up = p.parent !== undefined ? byId.get(p.parent) : undefined
    return p.color ?? (up !== undefined ? colorFor(up) : colorOf(p, plan.projects.indexOf(p)))
  }

  const deps = depsOf(plan, today)
  const overdue: Model['overdue'] = []
  const dueSoon: Model['dueSoon'] = []
  const stale: Project[] = []
  const waiting: Wait[] = []
  for (const p of plan.projects) {
    const it = info.get(p.id) as Info
    const w = waitOf(p, today)
    if (w !== undefined) waiting.push(w)
    // a project waiting on someone is not idle by choice
    if (w === undefined && p.status === 'active' && (it.span.lastDay === undefined || it.span.lastDay < today - 7)) stale.push(p)
    if (p.status === 'done') continue
    for (const m of p.milestones) {
      const d = dayNum(m.date)
      if (!m.done && d < today) overdue.push({ p, m })
      else if (!m.done && d <= today + 14) dueSoon.push({ p, m })
    }
  }

  const ordered = (list: readonly Project[]): Project[] =>
    [...list].sort(
      (a, b) =>
        Number(b.highlight === true) - Number(a.highlight === true) ||
        ORDER[a.status] - ORDER[b.status] ||
        (info.get(a.id) as Info).span.start - (info.get(b.id) as Info).span.start,
    )
  const roots = view.show === 'starred' ? plan.projects.filter(p => p.highlight === true && !starredAbove(p)) : (kids.get('') ?? [])

  const rows: Row[] = []
  const visit = (p: Project, depth: number): void => {
    const it = info.get(p.id) as Info
    const span = it.span
    const isVisible = p.status !== 'done' || (span.end >= from && span.start <= from + view.span) || p.id === view.selected
    if (!isVisible) return
    const isOpen = it.kids.length > 0 && isOpenIn(view, p, it)
    const all = it.ms.map(x => x.m)
    const doneMs = all.filter(m => m.done).length
    const isHighlighted = p.highlight === true
    let detail: string | undefined
    if (isHighlighted) {
      const next = it.ms.filter(x => !x.m.done).sort((a, b) => (a.m.date < b.m.date ? -1 : 1))[0]
      detail = [
        `◆ ${doneMs}/${all.length}${next ? ` · ${dayNum(next.m.date) < today ? 'late' : 'next'} ${short(next.m.date)}` : ''}`,
        it.kids.length
          ? `${it.desc.length} thread${it.desc.length > 1 ? 's' : ''} · ${it.list.length} sessions`
          : `${it.list.length} session${it.list.length === 1 ? '' : 's'}${span.lastDay !== undefined ? ` · ${rel(span.lastDay, today)}` : ''}`,
      ].join('\n')
    }
    const w = waitOf(p, today)
    const tag = (q: Project, m: Milestone) => ({ ...m, key: keyOf(q, m), earliest: deps.earliest.get(keyOf(q, m)) })
    const baseStart = p.baselineStart ?? p.start ?? dayIso(span.start)
    rows.push({
      id: p.id,
      name: p.name,
      color: colorFor(p),
      status: p.status,
      isStale: stale.includes(p),
      isSelected: p.id === view.selected,
      span,
      baseline: p.baselineEnd ? { start: dayNum(baseStart), end: dayNum(p.baselineEnd) } : undefined,
      // folded, a project shows its threads' milestones on its own row
      milestones: isOpen ? p.milestones.map(m => tag(p, m)) : it.ms.map(x => tag(x.q, x.m)),
      activity: it.act,
      // a share of milestones only means progress toward a set end date
      progress: p.status === 'done' ? 1 : p.end && all.length ? doneMs / all.length : 0,
      depth,
      kids: it.kids.length,
      isOpen,
      isHighlighted,
      detail,
      waiting: w !== undefined && p.waiting !== undefined ? { since: dayNum(p.waiting.since), on: p.waiting.on, days: w.days, isDue: w.isDue } : undefined,
    })
    if (isOpen) for (const k of ordered(it.kids)) visit(k, depth + 1)
  }
  for (const p of ordered(roots)) visit(p, 0)
  const colors = new Map(plan.projects.map(p => [p.id, colorFor(p)]))
  return { plan, today, rows, by, info, overdue, dueSoon, stale, waiting: waiting.sort((a, b) => Number(b.isDue) - Number(a.isDue) || b.days - a.days), colors, deps, atRisk: risksOf(deps) }
}
