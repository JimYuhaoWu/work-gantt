import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Milestone, Plan, Project, WorkSession, Status, Summary, View } from '../types'
import { dayIso, dayNum, isDate, rel, short, todayNum } from './dates'
import { ganttChart } from './gantt'
import type { Row } from './gantt'
import { activityOf, colorOf, newId, projectOf, SEED, sessionsBy, spanOf } from './plan'
import { scanAll, tailText } from './scan'

const PANE = 'work-gantt'
const TITLE = 'Work Gantt'

const planA = atom({ plugin: 'work-gantt', key: 'plan' } as const, null, { shape: 'plan-1' })
const sessA = atom({ plugin: 'work-gantt', key: 'sessions' } as const, [], { shape: 'sess-1' })
const viewA = atom({ plugin: 'work-gantt', key: 'view' } as const, { span: 90, back: 45, tab: 'plan' }, { shape: 'view-1' })
const sumA = atom({ plugin: 'work-gantt', key: 'summaries' } as const, {}, { shape: 'sum-1' })

// ---------- paths and files ----------

const home = async ($: EngineInterface): Promise<string> =>
  (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '.'

/** joins onto home with the separator home itself uses, so it works on Windows, macOS and Linux */
const underHome = async ($: EngineInterface, ...parts: string[]): Promise<string> => {
  const h = await home($)
  const sep = h.includes('\\') ? '\\' : '/'
  return [h.replace(/[\\/]+$/, ''), ...parts].join(sep)
}

const planPath = ($: EngineInterface): Promise<string> => underHome($, '.claude', 'work-gantt', 'plan.json')
const projectsDir = ($: EngineInterface): Promise<string> => underHome($, '.claude', 'projects')

let planMtime = 0
let isScanning = false

const loadPlan = async ($: EngineInterface): Promise<Plan> => {
  const path = await planPath($)
  if (!(await $.fs.exists(path))) {
    await $.fs.write(path, `${JSON.stringify(SEED, null, 2)}\n`)
  }
  const stat = await $.fs.stat(path)
  planMtime = stat.mtimeMs
  const raw = JSON.parse(await $.fs.read(path)) as Partial<Plan>
  const plan: Plan = {
    version: 1,
    utcOffsetHours: raw.utcOffsetHours ?? 8,
    projects: (raw.projects ?? []).map(p => ({ ...p, folders: p.folders ?? [], milestones: p.milestones ?? [], status: p.status ?? 'active' })),
    assign: raw.assign ?? {},
    ignoreFolders: raw.ignoreFolders ?? [],
  }
  await update($, planA, () => plan)
  return plan
}

const savePlan = async ($: EngineInterface, plan: Plan): Promise<void> => {
  const path = await planPath($)
  await $.fs.write(path, `${JSON.stringify(plan, null, 2)}\n`)
  planMtime = (await $.fs.stat(path)).mtimeMs
  await update($, planA, () => plan)
}

const mutatePlan = async ($: EngineInterface, fn: (p: Plan) => Plan): Promise<void> => {
  const cur = (await read($, planA)) ?? (await loadPlan($))
  await savePlan($, fn(cur))
}

const mutateProject = ($: EngineInterface, id: string, fn: (p: Project) => Project): Promise<void> =>
  mutatePlan($, plan => ({ ...plan, projects: plan.projects.map(p => (p.id === id ? fn(p) : p)) }))

/** days before today at the left edge, so today shows in the visible (unscrolled) part of the timeline */
const todayBack = (span: number, wide: number): number => (wide <= 1 ? Math.round(span * 0.5) : Math.round((span / wide) * 0.35))

const setView = ($: EngineInterface, patch: Partial<View>): Promise<unknown> => update($, viewA, v => ({ ...v, ...patch }))

const fail = async ($: EngineInterface, what: string, err: unknown): Promise<void> => {
  await setView($, { busy: undefined, error: `${what}: ${err instanceof Error ? err.message : String(err)}` })
}

// ---------- sessions ----------

const rescan = async ($: EngineInterface): Promise<void> => {
  if (isScanning) return
  isScanning = true
  try {
    const plan = (await read($, planA)) ?? (await loadPlan($))
    const prev = await read($, sessA)
    await setView($, { busy: 'Reading sessions…', error: undefined })
    const list = await scanAll($, await projectsDir($), prev, plan.utcOffsetHours, async (done, total) => {
      await setView($, { busy: `Reading sessions… ${done}/${total} changed` })
    })
    await update($, sessA, () => list)
    await $.store.set('sessions', list)
    await setView($, { busy: undefined })
  } catch (err) {
    await fail($, 'Reading sessions failed', err)
  } finally {
    isScanning = false
  }
}

const ask = async ($: EngineInterface, system: string, prompt: string): Promise<string> => {
  const r = await $.model.complete({ model: 'sonnet', system, prompt, maxTokens: 700 })
  if (r.isAnswered) return r.text.trim()
  throw new Error(`no reply (${r.reason})`)
}

const SYSTEM =
  'You write terse status notes for a personal project tracker. Use only what the transcript shows; never invent results. Markdown, no preamble.'

const summarizeSession = async ($: EngineInterface, s: WorkSession): Promise<void> => {
  await setView($, { busy: `Summarizing “${s.title}”…`, error: undefined })
  try {
    const text = await tailText($, s, 14_000)
    const answer = await ask(
      $,
      SYSTEM,
      `Session "${s.title}" (folder ${s.cwd}, last active ${s.lastActive}).\nRecent transcript (newest last):\n\n${text}\n\nWrite:\n**Where it stands** — up to 3 bullets\n**Open / blocked** — up to 2 bullets (omit if none)\n**Next** — up to 2 bullets\nUnder 90 words.`,
    )
    const entry: Summary = { text: answer, at: new Date(await $.clock.now()).toISOString(), size: s.size }
    await update($, sumA, m => ({ ...m, [`s:${s.id}`]: entry }))
    await $.store.set('summaries', await read($, sumA))
    await setView($, { busy: undefined })
  } catch (err) {
    await fail($, 'Summary failed', err)
  }
}

const digestProject = async ($: EngineInterface, p: Project, list: readonly WorkSession[], today: number): Promise<void> => {
  await setView($, { busy: `Writing the digest for ${p.name}…`, error: undefined })
  try {
    const recent = list.filter(s => s.lastActive !== '' && dayNum(s.lastActive) >= today - 14).slice(0, 4)
    const parts: string[] = []
    for (const s of recent) parts.push(`### Session "${s.title}" (last active ${s.lastActive.slice(0, 10)})\n${await tailText($, s, 5_000)}`)
    const ms = p.milestones.map(m => `- ${m.done ? '[x]' : '[ ]'} ${m.name} — ${m.date}`).join('\n') || '(none)'
    const answer = await ask(
      $,
      SYSTEM,
      `Project "${p.name}" (status ${p.status}; planned ${p.start ?? '?'} → ${p.end ?? 'open'}; today ${dayIso(today)}).\nNote: ${p.note ?? '-'}\nMilestones:\n${ms}\n\n${parts.length ? parts.join('\n\n') : 'No sessions in the last 14 days.'}\n\nWrite a weekly digest:\n**Did** — up to 3 bullets\n**Blockers** — up to 2 bullets (omit if none)\n**Next** — up to 3 bullets\n**Milestone check** — only changes the transcript supports (mark done, add, move), each with a date; omit if none.\nUnder 150 words.`,
    )
    const entry: Summary = { text: answer, at: new Date(await $.clock.now()).toISOString() }
    await update($, sumA, m => ({ ...m, [`p:${p.id}`]: entry }))
    await $.store.set('summaries', await read($, sumA))
    await setView($, { busy: undefined })
  } catch (err) {
    await fail($, 'Digest failed', err)
  }
}

// ---------- the model ----------

const ORDER: Record<Status, number> = { blocked: 0, active: 1, paused: 2, done: 3 }

type Model = {
  plan: Plan
  today: number
  rows: Row[]
  by: Map<string, WorkSession[]>
  overdue: { p: Project; m: Milestone }[]
  dueSoon: { p: Project; m: Milestone }[]
  stale: Project[]
}

const buildModel = (plan: Plan, sessions: readonly WorkSession[], view: View, today: number): Model => {
  const by = sessionsBy(plan, sessions)
  const from = today - view.back
  const rows: Row[] = []
  const overdue: Model['overdue'] = []
  const dueSoon: Model['dueSoon'] = []
  const stale: Project[] = []
  plan.projects.forEach((p, i) => {
    const list = by.get(p.id) ?? []
    const act = activityOf(list)
    const span = spanOf(p, act, today)
    const isStale = p.status === 'active' && (span.lastDay === undefined || span.lastDay < today - 7)
    if (isStale) stale.push(p)
    if (p.status !== 'done') {
      for (const m of p.milestones) {
        const d = dayNum(m.date)
        if (!m.done && d < today) overdue.push({ p, m })
        else if (!m.done && d <= today + 14) dueSoon.push({ p, m })
      }
    }
    const isVisible = p.status !== 'done' || (span.end >= from && span.start <= from + view.span) || p.id === view.selected
    if (!isVisible) return
    const doneMs = p.milestones.filter(m => m.done).length
    rows.push({
      id: p.id,
      name: p.name,
      color: colorOf(p, i),
      status: p.status,
      isStale,
      isSelected: p.id === view.selected,
      span,
      baseline: p.baselineEnd ? { start: dayNum(p.baselineStart ?? p.start ?? dayIso(span.start)), end: dayNum(p.baselineEnd) } : undefined,
      milestones: p.milestones,
      activity: act,
      // a share of milestones only means progress toward a set end date
      progress: p.status === 'done' ? 1 : p.end && p.milestones.length ? doneMs / p.milestones.length : 0,
    })
  })
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.span.start - b.span.start)
  return { plan, today, rows, by, overdue, dueSoon, stale }
}

// ---------- parsing what the person types ----------

/** "Name @ 2026-12-20" or "Name 2026-12-20" */
const parseMilestone = (text: string): { name: string; date: string } | undefined => {
  const m = /^(.*?)\s*@?\s*(\d{4}-\d{2}-\d{2})\s*$/.exec(text.trim())
  if (!m || !isDate(m[2]) || m[1].trim() === '') return undefined
  return { name: m[1].replace(/@\s*$/, '').trim(), date: m[2] }
}

const shiftDate = (iso: string, days: number): string => dayIso(dayNum(iso) + days)

// ---------- drawing ----------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'gantt', description: 'Open the Work Gantt pane (projects, milestones, session activity)' })
    try {
      const cached = (await $.store.get('sessions')) as WorkSession[] | undefined
      if (Array.isArray(cached)) await update($, sessA, () => cached)
      const sums = (await $.store.get('summaries')) as Record<string, Summary> | undefined
      if (sums && typeof sums === 'object') await update($, sumA, () => sums)
      await loadPlan($)
    } catch (err) {
      await fail($, 'Loading the plan failed', err)
    }
    void $.ui.open({ id: PANE, title: TITLE })
    void rescan($)
    $.clock.every(15_000, () => {
      void (async () => {
        const path = await planPath($)
        const stat = await $.fs.stat(path).catch(() => undefined)
        if (stat && stat.mtimeMs !== planMtime) await loadPlan($).catch(err => fail($, 'Reloading the plan failed', err))
      })()
    })
    $.clock.every(300_000, () => void rescan($))
    return next(e)
  })

  on('command.run', { command: 'gantt' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: `Work Gantt pane opened. Plan file: ${await planPath($)}` }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const el = $.ui.resolve(e) as unknown as Record<string, any>
    const { Box, Text, Button, Input, Select } = el
    const Svg = el.Svg
    const Markdown = el.Markdown
    const plan = await read($, planA)
    const sessions = await read($, sessA)
    const view = await read($, viewA)
    const sums = await read($, sumA)
    if (plan === null) return <Text dimColor>Loading the plan…</Text>
    const today = todayNum(await $.clock.now(), plan.utcOffsetHours)
    const model = buildModel(plan, sessions, view, today)
    const from = today - view.back
    const cols = e.props.bodyColumns ?? 120
    const sel = plan.projects.find(p => p.id === view.selected)

    const header = (
      <Box flexDirection="column" gap={0}>
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          <Text bold size="heading">Work Gantt</Text>
          <Text dimColor>{dayIso(today)}</Text>
          {model.overdue.length > 0 && <Text color="#e0453a" bold>{model.overdue.length} overdue</Text>}
          <Text dimColor>· {model.dueSoon.length} due in 14d · {model.stale.length} active with no session in 7d · {sessions.length} sessions</Text>
        </Box>
        {model.overdue.length > 0 && (
          <Text color="#e0453a" maxLines={2}>
            Overdue: {model.overdue.map(o => `${o.p.name}: ${o.m.name} (${short(o.m.date)})`).join(' · ')}
          </Text>
        )}
        {model.dueSoon.length > 0 && (
          <Text dimColor maxLines={2}>
            Coming up: {model.dueSoon.map(o => `${o.p.name}: ${o.m.name} ${rel(dayNum(o.m.date), today)}`).join(' · ')}
          </Text>
        )}
      </Box>
    )

    const toolbar = (
      <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
        <Button key="tab-plan" variant={view.tab === 'plan' ? 'primary' : 'secondary'} onPress={() => void setView($, { tab: 'plan' })}>Plan</Button>
        <Button key="tab-sessions" variant={view.tab === 'sessions' ? 'primary' : 'secondary'} onPress={() => void setView($, { tab: 'sessions' })}>Sessions</Button>
        <Button key="tab-inbox" variant={view.tab === 'inbox' ? 'primary' : 'secondary'} onPress={() => void setView($, { tab: 'inbox' })}>
          Inbox ({(model.by.get('') ?? []).filter(s => !(plan.ignoreFolders ?? []).includes(s.cwd)).length})
        </Button>
        <Text dimColor>│</Text>
        <Select
          key="zoom"
          value={String(view.span)}
          options={[
            { value: '42', label: '6 weeks' },
            { value: '90', label: '3 months' },
            { value: '180', label: '6 months' },
            { value: '365', label: '1 year' },
          ]}
          onSelect={(v: string) => void update($, viewA, cur => ({ ...cur, span: Number(v), back: todayBack(Number(v), cur.wide ?? 1) }))}
        />
        <Button key="prev" onPress={() => void update($, viewA, v => ({ ...v, back: v.back + Math.round(v.span / (v.wide ?? 1) / 3) }))}>◀</Button>
        <Button key="today" onPress={() => void update($, viewA, v => ({ ...v, back: todayBack(v.span, v.wide ?? 1) }))}>Today</Button>
        <Button key="next" onPress={() => void update($, viewA, v => ({ ...v, back: v.back - Math.round(v.span / (v.wide ?? 1) / 3) }))}>▶</Button>
        <Text dimColor>│</Text>
        <Text dimColor>│ Text</Text>
        <Button key="text-down" onPress={() => void setView($, { scale: Math.max(1, (view.scale ?? 1.5) - 0.25) })}>A−</Button>
        <Text>{Math.round((view.scale ?? 1.5) * 100)}%</Text>
        <Button key="text-up" onPress={() => void setView($, { scale: Math.min(3, (view.scale ?? 1.5) + 0.25) })}>A+</Button>
        <Select
          key="wide"
          value={String(view.wide ?? 1)}
          options={[
            { value: '1', label: 'Timeline: fit pane' },
            { value: '1.5', label: 'Timeline: 1.5× wide' },
            { value: '2', label: 'Timeline: 2× wide' },
            { value: '3', label: 'Timeline: 3× wide' },
            { value: '4', label: 'Timeline: 4× wide' },
          ]}
          onSelect={(v: string) => void update($, viewA, cur => ({ ...cur, wide: Number(v), back: todayBack(cur.span, Number(v)) }))}
        />
        <Text dimColor>│</Text>
        <Button key="rescan" onPress={() => void rescan($)}>Rescan sessions</Button>
        <Button key="reload" onPress={() => void loadPlan($).catch(err => fail($, 'Reloading the plan failed', err))}>Reload plan file</Button>
      </Box>
    )

    const status = (
      <Box flexDirection="column">
        {view.busy && <Text color="#4f7cff">{view.busy}</Text>}
        {view.error && (
          <Box flexDirection="row" gap={1}>
            <Text color="#e0453a">{view.error}</Text>
            <Button key="clear-err" plain onPress={() => void setView($, { error: undefined })}>dismiss</Button>
          </Box>
        )}
      </Box>
    )

    const g = ganttChart(model.rows, from, view.span, today, { paneWidth: Math.min(2400, Math.max(360, cols * 7.6)), scale: view.scale ?? 1.5, wide: view.wide ?? 1 })
    const chart = Svg ? (
      <Box flexDirection="row">
        <Box flexShrink={0}>
          <Svg source={g.labels} alt={`Projects: ${model.rows.map(r => r.name).join(', ')}`} width={g.labelWidth} height={g.height} isInteractive />
        </Box>
        <Box flexGrow={1} flexShrink={1} overflowX="scroll">
          <Svg source={g.plot} alt={`Gantt of ${model.rows.length} projects from ${dayIso(from)} for ${view.span} days`} width={g.plotWidth} height={g.height} isInteractive />
        </Box>
      </Box>
    ) : (
      <Box flexDirection="column">
        {model.rows.map(r => (
          <Text key={r.id}>
            {r.status.padEnd(7)} {r.name.padEnd(26)} {dayIso(r.span.start)} → {r.span.isOpenEnd ? 'open' : dayIso(r.span.end)} · {r.milestones.filter(m => m.done).length}/{r.milestones.length} milestones
          </Text>
        ))}
      </Box>
    )

    const chips = (
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        {model.rows.map(r => (
          <Button
            key={`pick-${r.id}`}
            variant={r.id === view.selected ? 'primary' : 'secondary'}
            onPress={() => void update($, viewA, v => ({ ...v, selected: v.selected === r.id ? undefined : r.id }))}
          >
            {r.name}
          </Button>
        ))}
      </Box>
    )

    // ---- plan tab: the selected project ----
    const projectPanel = (p: Project) => {
      const list = model.by.get(p.id) ?? []
      const act = activityOf(list)
      const span = spanOf(p, act, today)
      const week = act.filter(a => a.day > today - 7).reduce((n, a) => n + a.prompts, 0)
      const slip = p.baselineEnd && p.end ? dayNum(p.end) - dayNum(p.baselineEnd) : undefined
      const digest = sums[`p:${p.id}`]
      return (
        <Box flexDirection="column" gap={1} borderStyle="round" padding={1}>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Text bold size="heading">{p.name}</Text>
            <Select
              key={`status-${p.id}`}
              value={p.status}
              options={[{ value: 'active' }, { value: 'paused' }, { value: 'blocked' }, { value: 'done' }]}
              onSelect={(v: string) => void mutateProject($, p.id, q => ({ ...q, status: v as Status }))}
            />
            <Button key={`digest-${p.id}`} variant="primary" onPress={() => void digestProject($, p, list, today)}>Weekly digest (AI)</Button>
          </Box>
          <Text dimColor>
            Planned {p.start ? short(p.start) : `${short(dayIso(span.start))} (from sessions)`} → {p.end ? short(p.end) : 'open-ended'}
            {slip !== undefined ? ` · ${slip > 0 ? `slipped ${slip}d` : slip < 0 ? `${-slip}d ahead` : 'on baseline'}` : ''} · {list.length} sessions · last active{' '}
            {span.lastDay !== undefined ? rel(span.lastDay, today) : 'never'} · {week} prompts this week
          </Text>
          <Text dimColor>Folders: {p.folders.length ? p.folders.join(', ') : 'none (assign sessions from the Inbox)'}</Text>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Input
              key={`dates-${p.id}`}
              label="Dates"
              placeholder="start end, e.g. 2026-12-01 2027-02-28 (blank clears)"
              value={[p.start ?? '', p.end ?? ''].join(' ').trim()}
              submitLabel="set"
              onSubmit={(v: string) => {
                const parts = v.trim().split(/\s+/).filter(Boolean)
                if (parts.some(x => !isDate(x))) return void setView($, { error: 'Dates must be YYYY-MM-DD' })
                void mutateProject($, p.id, q => ({ ...q, start: parts[0], end: parts[1] }))
              }}
            />
            {p.end && <Button key={`end-m-${p.id}`} onPress={() => void mutateProject($, p.id, q => ({ ...q, end: shiftDate(q.end ?? dayIso(today), -7) }))}>End −1w</Button>}
            {p.end && <Button key={`end-p-${p.id}`} onPress={() => void mutateProject($, p.id, q => ({ ...q, end: shiftDate(q.end ?? dayIso(today), 7) }))}>End +1w</Button>}
            <Button
              key={`baseline-${p.id}`}
              onPress={() =>
                void mutateProject($, p.id, q => ({
                  ...q,
                  baselineStart: q.start ?? dayIso(span.start),
                  baselineEnd: q.end ?? dayIso(span.end),
                  milestones: q.milestones.map(m => ({ ...m, baseline: m.date })),
                }))
              }
            >
              {p.baselineEnd ? 'Reset baseline' : 'Set baseline'}
            </Button>
          </Box>
          <Text bold>Milestones</Text>
          {p.milestones.length === 0 && <Text dimColor>None yet.</Text>}
          {[...p.milestones]
            .sort((a, b) => (a.date < b.date ? -1 : 1))
            .map(m => {
              const d = dayNum(m.date)
              const late = !m.done && d < today
              return (
                <Box key={`ms-${p.id}-${m.id}`} flexDirection="row" gap={1} alignItems="center">
                  <Button
                    key={`msd-${p.id}-${m.id}`}
                    plain
                    onPress={() => void mutateProject($, p.id, q => ({ ...q, milestones: q.milestones.map(x => (x.id === m.id ? { ...x, done: !x.done } : x)) }))}
                  >
                    {m.done ? '☑' : '☐'} {m.name} <Text dimColor={!late} color={late ? '#e0453a' : undefined}>{short(m.date)} · {m.done ? 'done' : rel(d, today)}</Text>
                  </Button>
                  <Button key={`msm-${p.id}-${m.id}`} plain dimColor onPress={() => void mutateProject($, p.id, q => ({ ...q, milestones: q.milestones.map(x => (x.id === m.id ? { ...x, date: shiftDate(x.date, -7) } : x)) }))}>−1w</Button>
                  <Button key={`msp-${p.id}-${m.id}`} plain dimColor onPress={() => void mutateProject($, p.id, q => ({ ...q, milestones: q.milestones.map(x => (x.id === m.id ? { ...x, date: shiftDate(x.date, 7) } : x)) }))}>+1w</Button>
                  <Button key={`msx-${p.id}-${m.id}`} plain dimColor onPress={() => void mutateProject($, p.id, q => ({ ...q, milestones: q.milestones.filter(x => x.id !== m.id) }))}>✕</Button>
                </Box>
              )
            })}
          <Input
            key={`addms-${p.id}`}
            label="Add milestone"
            placeholder="Submit revision @ 2026-12-20"
            value=""
            submitLabel="add"
            onSubmit={(v: string) => {
              const parsed = parseMilestone(v)
              if (!parsed) return void setView($, { error: 'Write it as: name @ YYYY-MM-DD' })
              void mutateProject($, p.id, q => ({
                ...q,
                milestones: [...q.milestones, { id: newId(parsed.name, q.milestones.map(x => x.id)), name: parsed.name, date: parsed.date }],
              }))
            }}
          />
          <Input
            key={`note-${p.id}`}
            label="Note"
            placeholder="What matters about this project right now"
            value={p.note ?? ''}
            submitLabel="save"
            onSubmit={(v: string) => void mutateProject($, p.id, q => ({ ...q, note: v.trim() || undefined }))}
          />
          {digest && (
            <Box flexDirection="column">
              <Text dimColor>Digest written {rel(dayNum(digest.at), today)}</Text>
              {Markdown ? <Markdown text={digest.text} /> : <Text>{digest.text}</Text>}
            </Box>
          )}
          <Box flexDirection="row" gap={1}>
            <Button key={`del-${p.id}`} plain dimColor onPress={() => void mutatePlan($, pl => ({ ...pl, projects: pl.projects.filter(x => x.id !== p.id), assign: Object.fromEntries(Object.entries(pl.assign).filter(([, v]) => v !== p.id)) })).then(() => setView($, { selected: undefined }))}>
              Delete project
            </Button>
          </Box>
        </Box>
      )
    }

    const newProject = (
      <Input
        key="newproj"
        label="New project"
        placeholder="Name (optionally: Name | D:\folder)"
        value=""
        submitLabel="add"
        onSubmit={(v: string) => {
          const [name, folder] = v.split('|').map(x => x.trim())
          if (!name) return
          void mutatePlan($, pl => {
            const id = newId(name, pl.projects.map(x => x.id))
            void setView($, { selected: id })
            return { ...pl, projects: [...pl.projects, { id, name, status: 'active', folders: folder ? [folder] : [], milestones: [] }] }
          })
        }}
      />
    )

    // ---- sessions tab ----
    const sessionRow = (s: WorkSession) => {
      const sum = sums[`s:${s.id}`]
      const total = Object.values(s.prompts).reduce((a, b) => a + b, 0)
      const pid = projectOf(plan, s)
      return (
        <Box key={`sr-${s.id}`} flexDirection="column" borderStyle="single" paddingX={1}>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Text bold>{s.title}</Text>
            <Text dimColor>
              {s.lastActive ? rel(dayNum(s.lastActive.slice(0, 10)), today) : ''} · {total} prompts · {s.cwd}
            </Text>
            <Button key={`sum-${s.id}`} onPress={() => void summarizeSession($, s)}>{sum ? 'Re-summarize' : 'Summarize'}</Button>
            <Select
              key={`as-${s.id}`}
              label="Project"
              value={pid ?? ''}
              options={[{ value: '', label: '(by folder)' }, ...plan.projects.map(p => ({ value: p.id, label: p.name })), { value: '-', label: '(hide)' }]}
              onSelect={(v: string) =>
                void mutatePlan($, pl => {
                  const assign = { ...pl.assign }
                  if (v === '') delete assign[s.id]
                  else assign[s.id] = v
                  return { ...pl, assign }
                })
              }
            />
          </Box>
          {s.lastPrompt && <Text dimColor maxLines={2}>Last ask: {s.lastPrompt}</Text>}
          {sum && (Markdown ? <Markdown text={sum.text} /> : <Text>{sum.text}</Text>)}
          {sum && sum.size !== undefined && sum.size < s.size && <Text dimColor>(the session has moved on since this summary)</Text>}
          <Text dimColor>Resume in a terminal: claude --resume {s.id}</Text>
          {s.prUrls.slice(-3).map(u => (el.Link ? <el.Link key={`pr-${s.id}-${u}`} href={u} label={u.replace('https://github.com/', '')} /> : <Text key={`pr-${s.id}-${u}`}>{u}</Text>))}
        </Box>
      )
    }

    const sessionsTab = () => {
      const list = sel ? (model.by.get(sel.id) ?? []) : sessions
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>
            {sel ? `${list.length} sessions in ${sel.name}` : `All ${list.length} sessions, newest first. Pick a project above to narrow.`}
          </Text>
          {list.slice(0, 25).map(sessionRow)}
        </Box>
      )
    }

    // ---- inbox tab: sessions no project claims, by folder ----
    const inboxTab = () => {
      const groups = new Map<string, WorkSession[]>()
      for (const s of model.by.get('') ?? []) {
        if ((plan.ignoreFolders ?? []).includes(s.cwd)) continue
        const l = groups.get(s.cwd) ?? []
        l.push(s)
        groups.set(s.cwd, l)
      }
      const ordered = [...groups.entries()].sort((a, b) => (a[1][0].lastActive < b[1][0].lastActive ? 1 : -1))
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>Sessions no project claims, by folder. Track a folder as a project, add it to one, or hide it.</Text>
          {ordered.length === 0 && <Text dimColor>Nothing here: every session belongs to a project.</Text>}
          {ordered.map(([cwd, list]) => {
            const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd
            // a drive root or the home folder holds unrelated work: sort it one session at a time
            const isMixed = cwd === '' || cwd === '/' || /^[A-Za-z]:\\?$/.test(cwd) || /[\\/](Users|home)[\\/][^\\/]+[\\/]?$/i.test(cwd)
            if (isMixed) {
              return (
                <Box key={`ib-${cwd}`} flexDirection="column" borderStyle="single" paddingX={1}>
                  <Text bold>
                    {cwd || '(unknown folder)'} <Text dimColor>· {list.length} sessions, sorted one by one</Text>
                  </Text>
                  {list.slice(0, 20).map(s => (
                    <Box key={`ibm-${s.id}`} flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                      <Text maxLines={1}>
                        {s.title} <Text dimColor>({rel(dayNum(s.lastActive.slice(0, 10)), today)})</Text>
                      </Text>
                      <Select
                        key={`ibma-${s.id}`}
                        label="Add to"
                        value=""
                        options={[{ value: '', label: '…' }, ...plan.projects.map(p => ({ value: p.id, label: p.name })), { value: '-', label: '(not a project)' }]}
                        onSelect={(v: string) => {
                          if (v === '') return
                          void mutatePlan($, pl => ({ ...pl, assign: { ...pl.assign, [s.id]: v } }))
                        }}
                      />
                      <Button
                        key={`ibmn-${s.id}`}
                        plain
                        dimColor
                        onPress={() =>
                          void mutatePlan($, pl => {
                            const id = newId(s.title, pl.projects.map(x => x.id))
                            return {
                              ...pl,
                              assign: { ...pl.assign, [s.id]: id },
                              projects: [...pl.projects, { id, name: s.title.slice(0, 40), status: 'active', folders: [], milestones: [] }],
                            }
                          })
                        }
                      >
                        new project
                      </Button>
                    </Box>
                  ))}
                </Box>
              )
            }
            return (
              <Box key={`ib-${cwd}`} flexDirection="column" borderStyle="single" paddingX={1}>
                <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                  <Text bold>{cwd || '(unknown folder)'}</Text>
                  <Text dimColor>
                    {list.length} sessions · last {rel(dayNum(list[0].lastActive.slice(0, 10)), today)}
                  </Text>
                  <Button
                    key={`ibt-${cwd}`}
                    variant="primary"
                    onPress={() =>
                      void mutatePlan($, pl => ({
                        ...pl,
                        projects: [...pl.projects, { id: newId(name, pl.projects.map(x => x.id)), name, status: 'active', folders: [cwd], milestones: [] }],
                      }))
                    }
                  >
                    Track as project
                  </Button>
                  <Select
                    key={`iba-${cwd}`}
                    label="Add to"
                    value=""
                    options={[{ value: '', label: '…' }, ...plan.projects.map(p => ({ value: p.id, label: p.name }))]}
                    onSelect={(v: string) => {
                      if (v === '') return
                      void mutateProject($, v, q => ({ ...q, folders: [...q.folders, cwd] }))
                    }}
                  />
                  <Button key={`ibh-${cwd}`} plain dimColor onPress={() => void mutatePlan($, pl => ({ ...pl, ignoreFolders: [...(pl.ignoreFolders ?? []), cwd] }))}>
                    Hide
                  </Button>
                </Box>
                {list.slice(0, 4).map(s => (
                  <Text key={`ibs-${s.id}`} dimColor maxLines={1}>
                    · {s.title} ({rel(dayNum(s.lastActive.slice(0, 10)), today)})
                  </Text>
                ))}
              </Box>
            )
          })}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1} padding={1}>
        {header}
        {toolbar}
        {status}
        {chart}
        <Text dimColor>
          Bar = plan (dashed = open-ended; with an end date, the solid part = share of milestones done) · ◆ milestone (red = overdue) · grey line = baseline · ticks = days you worked in Claude Code · gold ring = active but idle 7+ days
        </Text>
        {chips}
        {view.tab === 'plan' && (sel ? projectPanel(sel) : <Box flexDirection="column" gap={1}><Text dimColor>Pick a project above to edit it.</Text>{newProject}</Box>)}
        {view.tab === 'sessions' && sessionsTab()}
        {view.tab === 'inbox' && inboxTab()}
        <Text dimColor>Plan file (any Claude session can edit it too): {'~/.claude/work-gantt/plan.json'}</Text>
      </Box>
    )
  })
}
