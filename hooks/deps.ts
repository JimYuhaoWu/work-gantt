import type { Milestone, Plan, Project } from '../types'
import { dayIso, dayNum, short } from './dates'
import { treeOrder } from './plan'

// ---------- milestone dependencies ----------
//
// A milestone may wait on others: `after: ["project-id/milestone-id", ...]` (a bare milestone id means one in
// its own project), and `gap` days after the last of them. From that the pane works out the earliest day each
// milestone can happen. A prerequisite not yet done counts as no earlier than today, so a late one pushes
// everything after it.

export type MsRef = { p: Project; m: Milestone; key: string }

export const keyOf = (p: Project, m: Milestone): string => `${p.id}/${m.id}`

export type Deps = {
  index: Map<string, MsRef>
  /** dependent key -> its prerequisites' keys (only ones that exist, no self) */
  prereqs: Map<string, string[]>
  /** prerequisite key -> the keys that wait on it */
  dependents: Map<string, string[]>
  /** the earliest day each milestone with prerequisites can happen (absent: no prerequisites) */
  earliest: Map<string, number>
  /** prerequisite -> dependent pairs, for drawing */
  links: { from: string; to: string }[]
}

export const depsOf = (plan: Plan, today: number): Deps => {
  const index = new Map<string, MsRef>()
  for (const p of plan.projects) for (const m of p.milestones) index.set(keyOf(p, m), { p, m, key: keyOf(p, m) })
  const prereqs = new Map<string, string[]>()
  const dependents = new Map<string, string[]>()
  const links: Deps['links'] = []
  for (const r of index.values()) {
    const list: string[] = []
    for (const raw of r.m.after ?? []) {
      const k = raw.includes('/') ? raw : `${r.p.id}/${raw}`
      if (k === r.key || !index.has(k) || list.includes(k)) continue
      list.push(k)
      dependents.set(k, [...(dependents.get(k) ?? []), r.key])
      links.push({ from: k, to: r.key })
    }
    if (list.length) prereqs.set(r.key, list)
  }
  // a loop of prerequisites is cut where the walk meets it again
  const earliest = new Map<string, number>()
  const busy = new Set<string>()
  const projected = (k: string): number => {
    const r = index.get(k) as MsRef
    const e = earliestOf(k)
    return e === undefined ? dayNum(r.m.date) : Math.max(dayNum(r.m.date), e)
  }
  /** the day a prerequisite counts as reached */
  const reached = (k: string): number => {
    const r = index.get(k) as MsRef
    if (r.m.done) return dayNum(r.m.doneOn ?? r.m.date)
    return Math.max(projected(k), today)
  }
  function earliestOf(k: string): number | undefined {
    if (earliest.has(k)) return earliest.get(k)
    const list = prereqs.get(k)
    if (list === undefined || busy.has(k)) return undefined
    busy.add(k)
    const gap = (index.get(k) as MsRef).m.gap ?? 0
    const e = Math.max(...list.map(reached)) + gap
    busy.delete(k)
    earliest.set(k, e)
    return e
  }
  for (const k of prereqs.keys()) earliestOf(k)
  return { index, prereqs, dependents, earliest, links }
}

/** a milestone that cannot keep its date: its prerequisites end too late */
export type Risk = { ref: MsRef; earliest: number; by: MsRef[] }

export const risksOf = (d: Deps): Risk[] => {
  const out: Risk[] = []
  for (const [k, e] of d.earliest) {
    const r = d.index.get(k) as MsRef
    if (r.m.done || r.p.status === 'done' || e <= dayNum(r.m.date)) continue
    out.push({ ref: r, earliest: e, by: (d.prereqs.get(k) ?? []).map(x => d.index.get(x) as MsRef).filter(x => !x.m.done) })
  }
  return out.sort((a, b) => a.earliest - dayNum(a.ref.m.date) - (b.earliest - dayNum(b.ref.m.date)) || a.ref.m.date.localeCompare(b.ref.m.date))
}

/** every milestone that waits on `key`, directly or not */
export const downstreamOf = (d: Deps, key: string): Set<string> => {
  const out = new Set<string>()
  const stack = [...(d.dependents.get(key) ?? [])]
  while (stack.length) {
    const k = stack.pop() as string
    if (out.has(k)) continue
    out.add(k)
    stack.push(...(d.dependents.get(k) ?? []))
  }
  return out
}

/**
 * After `key` moved: every milestone waiting on it (at any depth) that can no longer keep its date moves to the
 * earliest day it can. Nothing moves earlier, and nothing outside what waits on `key` moves.
 */
export const pushAfter = (plan: Plan, key: string, today: number): { plan: Plan; moved: string[] } => {
  let cur = plan
  const moved: string[] = []
  for (let round = 0; round < 50; round += 1) {
    const d = depsOf(cur, today)
    const down = downstreamOf(d, key)
    const late = [...down].filter(k => {
      const r = d.index.get(k) as MsRef
      const e = d.earliest.get(k)
      return !r.m.done && e !== undefined && e > dayNum(r.m.date)
    })
    if (late.length === 0) break
    cur = {
      ...cur,
      projects: cur.projects.map(p => ({
        ...p,
        milestones: p.milestones.map(m => {
          const k = keyOf(p, m)
          if (!late.includes(k)) return m
          if (!moved.includes(k)) moved.push(k)
          return { ...m, date: dayIso(d.earliest.get(k) as number) }
        }),
      })),
    }
  }
  return { plan: cur, moved }
}

/** a menu of milestones `key` could wait on: not itself, nor one that already waits on it */
export const prereqOptions = (plan: Plan, d: Deps, key: string): { value: string; label: string }[] => {
  const down = downstreamOf(d, key)
  const have = new Set(d.prereqs.get(key) ?? [])
  return treeOrder(plan).flatMap(({ p, depth }) =>
    [...p.milestones]
      .sort((a, b) => a.date.localeCompare(b.date))
      .filter(m => keyOf(p, m) !== key && !down.has(keyOf(p, m)) && !have.has(keyOf(p, m)))
      .map(m => ({ value: keyOf(p, m), label: `${'  '.repeat(depth)}${p.name}: ${m.name} (${short(m.date)}${m.done ? ', done' : ''})` })),
  )
}

/** removes every reference to a milestone that is gone */
export const dropRefs = (plan: Plan, key: string): Plan => ({
  ...plan,
  projects: plan.projects.map(p => ({
    ...p,
    milestones: p.milestones.map(m => {
      if (!m.after?.length) return m
      const after = m.after.filter(raw => (raw.includes('/') ? raw : `${p.id}/${raw}`) !== key)
      return after.length === m.after.length ? m : { ...m, after: after.length ? after : undefined }
    }),
  })),
})
