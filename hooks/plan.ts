import type { Plan, Project, WorkSession } from '../types'
import { dayNum } from './dates'

export const PALETTE = ['#4f7cff', '#e0703a', '#2ea36f', '#b05fd6', '#d4a017', '#e04f7d', '#2aa3b8', '#8a8f3c', '#7b6cf0', '#c2593f']

export const colorOf = (p: Project, i: number): string => p.color ?? PALETTE[i % PALETTE.length]

const norm = (s: string): string => s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

const under = (cwd: string, folder: string): boolean => {
  const c = norm(cwd)
  const f = norm(folder)
  return f !== '' && (c === f || c.startsWith(`${f}\\`))
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** whole-word for latin keywords; plain substring for CJK, which has no word breaks */
const hasWord = (hay: string, word: string): boolean =>
  /^[\x00-\x7f]+$/.test(word) ? new RegExp(`(^|[^a-z0-9])${escRe(word.toLowerCase())}($|[^a-z0-9])`).test(hay) : hay.includes(word.toLowerCase())

/**
 * Which project a session belongs to: a pinned assignment, else the longest
 * project folder holding its cwd, else the first project with a keyword in its
 * title or first prompt.
 */
export const projectOf = (plan: Plan, s: WorkSession): string | undefined => {
  const pinned = plan.assign[s.id]
  if (pinned !== undefined) return pinned
  let best: { id: string; len: number } | undefined
  for (const p of plan.projects) {
    if ((p.exclude ?? []).some(x => under(s.cwd, x))) continue
    for (const f of p.folders) {
      if (under(s.cwd, f) && (best === undefined || f.length > best.len)) best = { id: p.id, len: f.length }
    }
  }
  if (best) return best.id
  const hay = `${s.title} ${s.firstPrompt}`.toLowerCase()
  return plan.projects.find(p => (p.keywords ?? []).some(k => k.trim() !== '' && hasWord(hay, k.trim())))?.id
}

export const sessionsBy = (plan: Plan, sessions: readonly WorkSession[]): Map<string, WorkSession[]> => {
  const m = new Map<string, WorkSession[]>()
  for (const s of sessions) {
    const id = projectOf(plan, s) ?? ''
    const list = m.get(id) ?? []
    list.push(s)
    m.set(id, list)
  }
  return m
}

export type Activity = { day: number; prompts: number; work: number }

export const activityOf = (list: readonly WorkSession[]): Activity[] => {
  const m = new Map<number, Activity>()
  for (const s of list) {
    for (const [d, n] of Object.entries(s.prompts)) {
      const k = dayNum(d)
      const a = m.get(k) ?? { day: k, prompts: 0, work: 0 }
      a.prompts += n
      m.set(k, a)
    }
    for (const [d, n] of Object.entries(s.work)) {
      const k = dayNum(d)
      const a = m.get(k) ?? { day: k, prompts: 0, work: 0 }
      a.work += n
      m.set(k, a)
    }
  }
  return [...m.values()].sort((a, b) => a.day - b.day)
}

export type Span = { start: number; end: number; isOpenEnd: boolean; firstDay?: number; lastDay?: number }

/** the bar's days: the plan's dates where set, else what the sessions show */
export const spanOf = (p: Project, act: readonly Activity[], today: number): Span => {
  const firstDay = act[0]?.day
  const lastDay = act.at(-1)?.day
  const msDays = p.milestones.map(m => dayNum(m.date))
  const start = p.start ? dayNum(p.start) : Math.min(firstDay ?? today, ...msDays, today)
  if (p.end) return { start, end: dayNum(p.end), isOpenEnd: false, firstDay, lastDay }
  const last = Math.max(lastDay ?? start, ...msDays, start)
  const end = p.status === 'done' ? last : Math.max(last, today) + 7
  return { start, end, isOpenEnd: p.status !== 'done', firstDay, lastDay }
}

export const newId = (name: string, taken: readonly string[]): string => {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'p'
  let id = base
  for (let i = 2; taken.includes(id); i += 1) id = `${base}-${i}`
  return id
}

/** first-run plan: no projects yet; the Inbox tab offers each folder you work in */
export const SEED: Plan = {
  version: 1,
  // days are counted in this time zone; edit plan.json if you travel
  utcOffsetHours: Math.round(-new Date().getTimezoneOffset() / 30) / 2,
  assign: {},
  projects: [],
}
