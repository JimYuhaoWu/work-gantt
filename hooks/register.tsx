import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Milestone, Plan, Project, WorkSession, Status, Summary, View } from '../types'
import { dayIso, dayNum, isDate, rel, short, todayNum } from './dates'
import { ganttChart, STATUS_COLOR } from './gantt'
import { dropRefs, keyOf, prereqOptions, pushAfter } from './deps'
import type { MsRef } from './deps'
import { buildModel, isOpenIn, waitOf } from './model'
import type { Info } from './model'
import { fixParents, newId, projectOf, projectOptions, SEED } from './plan'
import { weeklyReport } from './report'
import { scanAll, tailText } from './scan'
import { hours, timeChart, timeTable } from './time'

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
    projects: fixParents((raw.projects ?? []).map(p => ({ ...p, folders: p.folders ?? [], milestones: p.milestones ?? [], status: p.status ?? 'active' }))),
    assign: raw.assign ?? {},
    ignoreFolders: raw.ignoreFolders ?? [],
  }
  // a milestone another session ticked in the file since the last load: note the day, for the weekly report
  const prev = await read($, planA)
  if (prev !== null) {
    const was = new Map(prev.projects.flatMap(p => p.milestones.map(m => [`${p.id}/${m.id}`, m.done === true] as const)))
    const day = dayIso(todayNum(await $.clock.now(), plan.utcOffsetHours))
    let isStamped = false
    plan.projects = plan.projects.map(p => ({
      ...p,
      milestones: p.milestones.map(m => {
        if (m.done !== true || m.doneOn !== undefined || was.get(`${p.id}/${m.id}`) !== false) return m
        isStamped = true
        return { ...m, doneOn: day }
      }),
    }))
    if (isStamped) {
      await savePlan($, plan)
      return plan
    }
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

const digestProject = async ($: EngineInterface, p: Project, list: readonly WorkSession[], today: number, threads: readonly Project[]): Promise<void> => {
  await setView($, { busy: `Writing the digest for ${p.name}…`, error: undefined })
  try {
    const recent = list.filter(s => s.lastActive !== '' && dayNum(s.lastActive) >= today - 14).slice(0, 4)
    const parts: string[] = []
    for (const s of recent) parts.push(`### Session "${s.title}" (last active ${s.lastActive.slice(0, 10)})\n${await tailText($, s, 5_000)}`)
    const ms =
      [p, ...threads]
        .flatMap(q => q.milestones.map(m => `- ${m.done ? '[x]' : '[ ]'} ${q === p ? '' : `[${q.name}] `}${m.name} — ${m.date}`))
        .join('\n') || '(none)'
    const th = threads.length ? `Threads: ${threads.map(q => `${q.name} (${q.status})`).join('; ')}\n` : ''
    const answer = await ask(
      $,
      SYSTEM,
      `Project "${p.name}" (status ${p.status}; planned ${p.start ?? '?'} → ${p.end ?? 'open'}; today ${dayIso(today)}).\nNote: ${p.note ?? '-'}\n${th}Milestones:\n${ms}\n\n${parts.length ? parts.join('\n\n') : 'No sessions in the last 14 days.'}\n\nWrite a weekly digest:\n**Did** — up to 3 bullets\n**Blockers** — up to 2 bullets (omit if none)\n**Next** — up to 3 bullets\n**Milestone check** — only changes the transcript supports (mark done, add, move), each with a date; omit if none.\nUnder 150 words.`,
    )
    const entry: Summary = { text: answer, at: new Date(await $.clock.now()).toISOString() }
    await update($, sumA, m => ({ ...m, [`p:${p.id}`]: entry }))
    await $.store.set('summaries', await read($, sumA))
    await setView($, { busy: undefined })
  } catch (err) {
    await fail($, 'Digest failed', err)
  }
}

// ---------- the weekly report ----------

const writeReport = async ($: EngineInterface, isFresh: boolean): Promise<{ text: string; path: string }> => {
  const plan = (await read($, planA)) ?? (await loadPlan($))
  const today = todayNum(await $.clock.now(), plan.utcOffsetHours)
  if (isFresh) {
    // a fresh AI digest for each top-level project with a session this week
    const before = buildModel(plan, await read($, sessA), await read($, viewA), today)
    for (const p of plan.projects.filter(q => q.parent === undefined)) {
      const it = before.info.get(p.id)
      if (it === undefined || !it.list.some(s => s.lastActive !== '' && dayNum(s.lastActive.slice(0, 10)) >= today - 6)) continue
      await digestProject($, p, it.list, today, it.desc)
    }
  }
  await setView($, { busy: 'Writing the weekly report…' })
  const sessions = await read($, sessA)
  const model = buildModel(plan, sessions, await read($, viewA), today)
  const text = weeklyReport(model, sessions, await read($, sumA), today)
  const path = await underHome($, '.claude', 'work-gantt', 'reports', `${dayIso(today)}.md`)
  await $.fs.write(path, `${text}\n`)
  const entry: Summary = { text, at: new Date(await $.clock.now()).toISOString(), path }
  await update($, sumA, m => ({ ...m, 'r:latest': entry }))
  await $.store.set('summaries', await read($, sumA))
  await setView($, { busy: undefined, tab: 'report' })
  return { text, path }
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
    await $.command.register({
      name: 'gantt',
      description: 'Open the Work Gantt pane (projects, milestones, session activity); "/gantt report" writes the weekly report',
      argumentHint: '[report]',
    })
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

  on('command.run', { command: 'gantt' }, async ($, e) => {
    if (e.args.trim().toLowerCase() === 'report') {
      try {
        const r = await writeReport($, false)
        await $.ui.open({ id: PANE, title: TITLE })
        return { text: `${r.text}\n\nSaved to ${r.path}` }
      } catch (err) {
        await setView($, { busy: undefined })
        return { text: `Writing the report failed: ${err instanceof Error ? err.message : String(err)}` }
      }
    }
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: `Work Gantt pane opened. Plan file: ${await planPath($)}. "/gantt report" writes the weekly report.` }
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
    const infoOf = (p: Project): Info => model.info.get(p.id) as Info
    const parents = plan.projects.filter(p => infoOf(p).kids.length > 0)
    const allOpen = parents.length > 0 && parents.every(p => isOpenIn(view, p, infoOf(p)))
    const toggleOpen = (id: string, isOpen: boolean): Promise<unknown> =>
      update($, viewA, v => {
        const p = plan.projects.find(q => q.id === id)
        // folding away the selected project selects its parent instead
        const isHidingSel = isOpen && p !== undefined && v.selected !== undefined && infoOf(p).desc.some(d => d.id === v.selected)
        return { ...v, open: { ...(v.open ?? {}), [id]: !isOpen }, selected: isHidingSel ? id : v.selected }
      })
    const setHighlight = (id: string, isOn: boolean): Promise<void> => mutateProject($, id, q => ({ ...q, highlight: isOn || undefined }))

    // session time per week, threads rolled into their projects
    const tt = timeTable(plan, sessions, id => model.info.get(id)?.desc ?? [], today, Math.max(4, view.weeks ?? 8))
    const lastWk = tt.starts.length - 1
    /** hours over the last `n` weeks (1 = this week so far) */
    const hoursOf = (id: string, n: number): number => tt.rolled.slice(Math.max(0, lastWk - n + 1)).reduce((a, m) => a + (m.get(id) ?? 0), 0)
    /** a milestone gets a new date; whatever waits on it and can no longer keep its date moves after it */
    const moveMs = (pid: string, mid: string, date: string): Promise<void> =>
      mutatePlan($, pl => {
        const next = { ...pl, projects: pl.projects.map(q => (q.id === pid ? { ...q, milestones: q.milestones.map(x => (x.id === mid ? { ...x, date } : x)) } : q)) }
        // only a slip pushes: moving a milestone earlier leaves the rest where they are
        const was = pl.projects.find(q => q.id === pid)?.milestones.find(x => x.id === mid)?.date
        if (was === undefined || date <= was) return next
        const r = pushAfter(next, `${pid}/${mid}`, today)
        if (r.moved.length) {
          const names = r.moved.map(k => {
            const [qid, xid] = [k.slice(0, k.indexOf('/')), k.slice(k.indexOf('/') + 1)]
            const q = r.plan.projects.find(y => y.id === qid)
            const x = q?.milestones.find(y => y.id === xid)
            return x ? `${x.name} → ${short(x.date)}` : k
          })
          void $.ui.toast(`Moved what waits on it: ${names.join(', ')}`)
        }
        return r.plan
      })
    const waitText = (p: Project): string => {
      const w = waitOf(p, today)
      return w !== undefined && p.waiting ? `⏳ ${p.waiting.on} ${w.days}d${w.isDue ? ' (chase)' : ''}` : ''
    }

    const header = (
      <Box flexDirection="column" gap={0}>
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          <Text bold size="heading">Work Gantt</Text>
          <Text dimColor>{dayIso(today)}</Text>
          {model.overdue.length > 0 && <Text color="#e0453a" bold>{model.overdue.length} overdue</Text>}
          <Text dimColor>
            · {model.dueSoon.length} due in 14d · {model.stale.length} active with no session in 7d · {sessions.length} sessions · {hours(tt.total[lastWk])} session time this week
          </Text>
        </Box>
        {model.atRisk.length > 0 && (
          <Text color="#b8860b" maxLines={2}>
            At risk (prerequisites end too late):{' '}
            {model.atRisk.map(r => `${r.ref.p.name}: ${r.ref.m.name} ${short(r.ref.m.date)} → ${short(dayIso(r.earliest))}`).join(' · ')}
          </Text>
        )}
        {model.waiting.length > 0 && (
          <Text color={model.waiting.some(w => w.isDue) ? '#b8860b' : undefined} dimColor={!model.waiting.some(w => w.isDue)} maxLines={2}>
            Waiting: {model.waiting.map(w => `${w.p.name} on ${w.p.waiting?.on ?? '?'}, ${w.days}d${w.isDue ? ' (chase)' : ''}`).join(' · ')}
          </Text>
        )}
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
        <Button key="tab-time" variant={view.tab === 'time' ? 'primary' : 'secondary'} onPress={() => void setView($, { tab: 'time' })}>Time</Button>
        <Button key="tab-report" variant={view.tab === 'report' ? 'primary' : 'secondary'} onPress={() => void setView($, { tab: 'report' })}>Report</Button>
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
        <Select
          key="show"
          value={view.show ?? 'all'}
          options={[
            { value: 'all', label: 'Show: all projects' },
            { value: 'starred', label: 'Show: highlighted ★ only' },
          ]}
          onSelect={(v: string) => void setView($, { show: v === 'starred' ? 'starred' : 'all' })}
        />
        {parents.length > 0 && (
          <Button key="fold-all" onPress={() => void setView($, { open: Object.fromEntries(parents.map(q => [q.id, !allOpen])) })}>
            {allOpen ? 'Fold all threads' : 'Unfold all threads'}
          </Button>
        )}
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

    const g = ganttChart(
      model.rows,
      from,
      view.span,
      today,
      { paneWidth: Math.min(2400, Math.max(360, cols * 7.6)), scale: view.scale ?? 1.5, wide: view.wide ?? 1 },
      model.deps.links,
    )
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
      <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
        {model.rows.map(r => (
          <Box key={`chip-${r.id}`} flexDirection="row" alignItems="center">
            {r.kids > 0 && (
              <Button key={`fold-${r.id}`} plain onPress={() => void toggleOpen(r.id, r.isOpen)}>
                {r.isOpen ? '▾' : '▸'}
              </Button>
            )}
            <Button
              key={`pick-${r.id}`}
              variant={r.id === view.selected ? 'primary' : 'secondary'}
              onPress={() => void update($, viewA, v => ({ ...v, selected: v.selected === r.id ? undefined : r.id }))}
            >
              {`${r.depth > 0 ? '↳ ' : ''}${r.isHighlighted ? '★ ' : ''}${r.waiting ? '⏳ ' : ''}${r.name}`}
            </Button>
          </Box>
        ))}
        {view.show === 'starred' && model.rows.length === 0 && <Text dimColor>No highlighted projects: pick one and press ☆ Highlight.</Text>}
      </Box>
    )

    // ---- highlighted projects: one card each, with their threads ----
    const statusText = (st: Status) => <Text color={STATUS_COLOR[st]}>{st}</Text>
    const nextOf = (it: Info) => it.ms.filter(x => !x.m.done).sort((a, b) => (a.m.date < b.m.date ? -1 : 1))
    const threadLines = (p: Project, depth: number): any[] =>
      [...infoOf(p).kids].flatMap(k => {
        const it = infoOf(k)
        const next = nextOf(it)[0]
        const doneN = it.ms.filter(x => x.m.done).length
        return [
          <Box key={`th-${k.id}`} flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Text dimColor>{`${'   '.repeat(depth)}↳`}</Text>
            <Button key={`thp-${k.id}`} plain onPress={() => void setView($, { selected: k.id, tab: 'plan' })}>
              {`${k.highlight ? '★ ' : ''}${k.name}`}
            </Button>
            {statusText(k.status)}
            <Text dimColor>
              {doneN}/{it.ms.length} ◆{next ? ` · next ${next.m.name} ${short(next.m.date)} (${rel(dayNum(next.m.date), today)})` : ''} · {it.list.length} sessions · active{' '}
              {it.span.lastDay !== undefined ? rel(it.span.lastDay, today) : 'never'} · {hours(hoursOf(k.id, 1))} this week
            </Text>
            {waitText(k) !== '' && <Text color="#b8860b">{waitText(k)}</Text>}
          </Box>,
          ...(depth < 3 ? threadLines(k, depth + 1) : []),
        ]
      })
    const focusCard = (p: Project) => {
      const it = infoOf(p)
      const next = nextOf(it).slice(0, 4)
      const doneN = it.ms.filter(x => x.m.done).length
      const digest = sums[`p:${p.id}`]
      return (
        <Box key={`card-${p.id}`} flexDirection="column" borderStyle="round" paddingX={1}>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Text bold color="#d4a017">★</Text>
            <Text bold>{p.name}</Text>
            {statusText(p.status)}
            <Text dimColor>
              {short(dayIso(it.span.start))} → {it.span.isOpenEnd ? 'open' : short(dayIso(it.span.end))} · {doneN}/{it.ms.length} milestones · {it.list.length} sessions · active{' '}
              {it.span.lastDay !== undefined ? rel(it.span.lastDay, today) : 'never'} · {hours(hoursOf(p.id, 1))} this week, {hours(hoursOf(p.id, 4))} in 4 weeks
            </Text>
            <Button key={`cedit-${p.id}`} plain onPress={() => void setView($, { selected: p.id, tab: 'plan' })}>Edit</Button>
            <Button key={`cstar-${p.id}`} plain dimColor onPress={() => void setHighlight(p.id, false)}>Unhighlight</Button>
          </Box>
          {p.note && <Text maxLines={2}>{p.note}</Text>}
          {waitText(p) !== '' && <Text color="#b8860b">Waiting on {waitText(p).slice(2)}</Text>}
          {next.length > 0 && (
            <Text>
              Next:{' '}
              {next.map((x, i) => (
                <Text key={`cn-${p.id}-${x.q.id}-${x.m.id}`} color={dayNum(x.m.date) < today ? '#e0453a' : undefined}>
                  {i > 0 ? ' · ' : ''}◆ {x.q.id === p.id ? '' : `${x.q.name}: `}{x.m.name} {short(x.m.date)} ({rel(dayNum(x.m.date), today)})
                  {(model.deps.earliest.get(keyOf(x.q, x.m)) ?? 0) > dayNum(x.m.date) && (
                    <Text color="#b8860b"> → {short(dayIso(model.deps.earliest.get(keyOf(x.q, x.m)) as number))} at the earliest</Text>
                  )}
                </Text>
              ))}
            </Text>
          )}
          {it.kids.length > 0 && <Text bold>Threads</Text>}
          {threadLines(p, 0)}
          {it.list.length > 0 && (
            <Text dimColor maxLines={3}>
              Latest sessions: {it.list.slice(0, 3).map(s => `${s.title} (${rel(dayNum(s.lastActive.slice(0, 10)), today)})`).join(' · ')}
            </Text>
          )}
          {digest && (
            <Box flexDirection="column">
              <Text dimColor>Digest written {rel(dayNum(digest.at), today)}</Text>
              {Markdown ? <Markdown text={digest.text} /> : <Text>{digest.text}</Text>}
            </Box>
          )}
        </Box>
      )
    }
    const starred = model.rows.length > 0 || view.show !== 'starred' ? plan.projects.filter(p => p.highlight === true) : []
    const focus = starred.length > 0 && (
      <Box flexDirection="column" gap={1}>
        <Text bold>Highlighted</Text>
        {starred.map(focusCard)}
      </Box>
    )

    // ---- plan tab: the selected project ----
    const projectPanel = (p: Project) => {
      const it = infoOf(p)
      const list = it.list
      const span = it.span
      const up = plan.projects.find(q => q.id === p.parent)
      const wait = waitOf(p, today)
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
            <Button key={`star-${p.id}`} onPress={() => void setHighlight(p.id, !p.highlight)}>{p.highlight ? '★ Highlighted' : '☆ Highlight'}</Button>
            <Button key={`digest-${p.id}`} variant="primary" onPress={() => void digestProject($, p, list, today, it.desc)}>Weekly digest (AI)</Button>
          </Box>
          {up && (
            <Box flexDirection="row" gap={1} alignItems="center">
              <Text dimColor>Thread of</Text>
              <Button key={`up-${p.id}`} plain onPress={() => void setView($, { selected: up.id })}>{up.name}</Button>
            </Box>
          )}
          <Text dimColor>
            Planned {p.start ? short(p.start) : `${short(dayIso(span.start))} (from sessions)`} → {p.end ? short(p.end) : 'open-ended'}
            {slip !== undefined ? ` · ${slip > 0 ? `slipped ${slip}d` : slip < 0 ? `${-slip}d ahead` : 'on baseline'}` : ''} · {list.length} sessions{it.desc.length ? ' (with threads)' : ''} · last active{' '}
            {span.lastDay !== undefined ? rel(span.lastDay, today) : 'never'} · {hours(hoursOf(p.id, 1))} session time this week, {hours(hoursOf(p.id, 4))} in 4 weeks
          </Text>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Input
              key={`wait-${p.id}`}
              label="Waiting on"
              placeholder="who or what, e.g. sequencing facility (add: since 2026-11-20; blank clears)"
              value={p.waiting?.on ?? ''}
              submitLabel="set"
              onSubmit={(v: string) => {
                const m = /^(.*?)\s+since\s+(\d{4}-\d{2}-\d{2})\s*$/i.exec(v.trim())
                const who = (m ? m[1] : v).trim()
                if (m && !isDate(m[2])) return void setView($, { error: 'Write the date as YYYY-MM-DD' })
                void mutateProject($, p.id, q => ({
                  ...q,
                  waiting: who ? { ...(q.waiting ?? {}), on: who, since: m ? m[2] : (q.waiting?.since ?? dayIso(today)) } : undefined,
                }))
              }}
            />
            {p.waiting && wait && (
              <Text color={wait.isDue ? '#b8860b' : undefined} dimColor={!wait.isDue}>
                since {short(p.waiting.since)} ({wait.days}d){p.waiting.chased ? ` · chased ${short(p.waiting.chased)}` : ''}
                {wait.isDue ? ' · due a chase' : ''}
              </Text>
            )}
            {p.waiting && (
              <Button key={`chased-${p.id}`} onPress={() => void mutateProject($, p.id, q => ({ ...q, waiting: q.waiting && { ...q.waiting, chased: dayIso(today) } }))}>
                Chased today
              </Button>
            )}
            {p.waiting && (
              <Button key={`gotit-${p.id}`} onPress={() => void mutateProject($, p.id, q => ({ ...q, waiting: undefined }))}>
                Got it (stop waiting)
              </Button>
            )}
          </Box>
          <Text dimColor>Folders: {p.folders.length ? p.folders.join(', ') : 'none (assign sessions from the Inbox)'}</Text>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Select
              key={`parent-${p.id}`}
              label="Thread of"
              value={p.parent ?? ''}
              options={[{ value: '', label: '(none: top level)' }, ...projectOptions(plan, new Set([p.id, ...it.desc.map(d => d.id)]))]}
              onSelect={(v: string) => void mutateProject($, p.id, q => ({ ...q, parent: v || undefined }))}
            />
          </Box>
          <Text bold>Threads</Text>
          {it.kids.length === 0 && <Text dimColor>None. A thread is a sub-project with its own dates, milestones and sessions; its parent's bar covers them all.</Text>}
          {threadLines(p, 0)}
          <Input
            key={`addthread-${p.id}`}
            label="Add thread"
            placeholder="Name (optionally: Name | D:\folder)"
            value=""
            submitLabel="add"
            onSubmit={(v: string) => {
              const [name, folder] = v.split('|').map(x => x.trim())
              if (!name) return
              void mutatePlan($, pl => ({
                ...pl,
                projects: [...pl.projects, { id: newId(name, pl.projects.map(x => x.id)), name, status: 'active', parent: p.id, folders: folder ? [folder] : [], milestones: [] }],
              })).then(() => update($, viewA, cur => ({ ...cur, open: { ...(cur.open ?? {}), [p.id]: true } })))
            }}
          />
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
              const key = keyOf(p, m)
              const pre = (model.deps.prereqs.get(key) ?? []).map(k => model.deps.index.get(k) as MsRef)
              const nWaiting = (model.deps.dependents.get(key) ?? []).length
              const e = model.deps.earliest.get(key)
              const isRisk = !m.done && e !== undefined && e > d
              const setAfter = (fn: (after: string[]) => string[]) =>
                mutateProject($, p.id, q => ({
                  ...q,
                  milestones: q.milestones.map(x => {
                    if (x.id !== m.id) return x
                    const after = fn(x.after ?? [])
                    return { ...x, after: after.length ? after : undefined }
                  }),
                }))
              return (
                <Box key={`ms-${p.id}-${m.id}`} flexDirection="column">
                  <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
                    <Button
                      key={`msd-${p.id}-${m.id}`}
                      plain
                      onPress={() =>
                        void mutateProject($, p.id, q => ({
                          ...q,
                          milestones: q.milestones.map(x => (x.id === m.id ? { ...x, done: !x.done, doneOn: x.done ? undefined : dayIso(today) } : x)),
                        }))
                      }
                    >
                      {m.done ? '☑' : '☐'} {m.name} <Text dimColor={!late} color={late ? '#e0453a' : undefined}>{short(m.date)} · {m.done ? 'done' : rel(d, today)}</Text>
                    </Button>
                    <Button key={`msm-${p.id}-${m.id}`} plain dimColor onPress={() => void moveMs(p.id, m.id, shiftDate(m.date, -7))}>−1w</Button>
                    <Button key={`msp-${p.id}-${m.id}`} plain dimColor onPress={() => void moveMs(p.id, m.id, shiftDate(m.date, 7))}>+1w</Button>
                    <Select
                      key={`msa-${p.id}-${m.id}`}
                      label="after"
                      value=""
                      options={[{ value: '', label: '…' }, ...prereqOptions(plan, model.deps, key)]}
                      onSelect={(v: string) => {
                        if (v !== '') void setAfter(after => [...after, v])
                      }}
                    />
                    <Button key={`msx-${p.id}-${m.id}`} plain dimColor onPress={() => void mutatePlan($, pl => dropRefs({ ...pl, projects: pl.projects.map(q => (q.id === p.id ? { ...q, milestones: q.milestones.filter(x => x.id !== m.id) } : q)) }, key))}>
                      ✕
                    </Button>
                  </Box>
                  {(pre.length > 0 || nWaiting > 0) && (
                    <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center" paddingLeft={3}>
                      {pre.length > 0 && <Text dimColor>⛓ after</Text>}
                      {pre.map(r => (
                        <Button
                          key={`msr-${p.id}-${m.id}-${r.key}`}
                          plain
                          dimColor
                          onPress={() => void setAfter(after => after.filter(raw => (raw.includes('/') ? raw : `${p.id}/${raw}`) !== r.key))}
                        >
                          {`${r.p.id === p.id ? '' : `${r.p.name}: `}${r.m.name} (${r.m.done ? 'done' : short(r.m.date)}) ✕`}
                        </Button>
                      ))}
                      {m.gap ? <Text dimColor>+{m.gap}d</Text> : null}
                      {nWaiting > 0 && <Text dimColor>· {nWaiting} milestone{nWaiting > 1 ? 's wait' : ' waits'} on it</Text>}
                      {isRisk && e !== undefined && <Text color="#b8860b">· cannot be before {short(dayIso(e))}</Text>}
                      {isRisk && e !== undefined && (
                        <Button key={`msmv-${p.id}-${m.id}`} onPress={() => void moveMs(p.id, m.id, dayIso(e))}>
                          Move to {short(dayIso(e))}
                        </Button>
                      )}
                    </Box>
                  )}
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
            <Button key={`del-${p.id}`} plain dimColor onPress={() =>
                void mutatePlan($, pl => ({
                  ...pl,
                  // its threads move up to its own parent
                  projects: pl.projects.filter(x => x.id !== p.id).map(x => (x.parent === p.id ? { ...x, parent: p.parent } : x)),
                  assign: Object.fromEntries(Object.entries(pl.assign).filter(([, v]) => v !== p.id)),
                })).then(() => setView($, { selected: undefined }))
              }
            >
              {it.kids.length ? 'Delete project (its threads move up)' : 'Delete project'}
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
              options={[{ value: '', label: '(by folder)' }, ...projectOptions(plan), { value: '-', label: '(hide)' }]}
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
      const list = sel ? infoOf(sel).list : sessions
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>
            {sel ? `${list.length} sessions in ${sel.name}` : `All ${list.length} sessions, newest first. Pick a project above to narrow.`}
          </Text>
          {list.slice(0, 25).map(sessionRow)}
        </Box>
      )
    }

    // ---- time tab: session time per week and per project ----
    const timeTab = () => {
      const tc = timeChart(plan, tt, id => model.colors.get(id) ?? '#888888', { paneWidth: Math.min(2400, Math.max(360, cols * 7.6)), scale: view.scale ?? 1.5 })
      const isMeasuring = sessions.some(s => s.slots === undefined)
      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Select
              key="weeks"
              value={String(Math.max(4, view.weeks ?? 8))}
              options={[
                { value: '4', label: 'Last 4 weeks' },
                { value: '8', label: 'Last 8 weeks' },
                { value: '12', label: 'Last 12 weeks' },
                { value: '26', label: 'Last 26 weeks' },
              ]}
              onSelect={(v: string) => void setView($, { weeks: Number(v) })}
            />
            <Text dimColor>
              Session time: a session counts while it writes something at least every 15 minutes, so a long job Claude runs alone counts too. Sessions running side by side
              in two projects split the time, so the totals are wall-clock hours. Threads count toward their project.
            </Text>
          </Box>
          {isMeasuring && <Text color="#4f7cff">Measuring older sessions: the next rescan reads them once more from the start.</Text>}
          {Svg ? (
            <Svg source={tc.svg} alt={`Session time per week for the last ${tt.starts.length} weeks`} width={tc.width} height={tc.height} isInteractive />
          ) : (
            <Box flexDirection="column">
              {tt.starts.map((st, i) => (
                <Text key={`tw-${st}`}>
                  {short(dayIso(st))}: {hours(tt.total[i])}
                </Text>
              ))}
            </Box>
          )}
        </Box>
      )
    }

    // ---- report tab: the weekly report ----
    const reportTab = () => {
      const r = sums['r:latest']
      const go = (isFresh: boolean) => () => void writeReport($, isFresh).catch(err => fail($, 'Writing the report failed', err))
      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="row" gap={1} flexWrap="wrap" alignItems="center">
            <Button key="rep-write" variant="primary" onPress={go(false)}>Write this week's report</Button>
            <Button key="rep-fresh" onPress={go(true)}>Refresh AI digests, then write (slower)</Button>
          </Box>
          <Text dimColor>
            The last 7 days: time, milestones done, late and next, who you are waiting on, sessions and each project's latest digest. It is saved as a Markdown file;
            typing /gantt report in any chat writes it too, and Claude can then turn it into an email or slides.
          </Text>
          {r ? (
            <Box flexDirection="column" gap={1}>
              <Text dimColor>
                Written {rel(dayNum(r.at), today)}
                {r.path ? ` · ${r.path}` : ''}
              </Text>
              {Markdown ? <Markdown text={r.text} /> : <Text>{r.text}</Text>}
            </Box>
          ) : (
            <Text dimColor>No report yet.</Text>
          )}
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
                        options={[{ value: '', label: '…' }, ...projectOptions(plan), { value: '-', label: '(not a project)' }]}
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
                    options={[{ value: '', label: '…' }, ...projectOptions(plan)]}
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
          Bar = plan (dashed = open-ended; with an end date, the solid part = share of milestones done) · bracketed bar = a project over its threads (▸ folded, ▾ open) · ★ = highlighted, drawn taller · ◆ milestone (red = overdue) · grey line = baseline · ticks = days you worked in Claude Code · gold ring = active but idle 7+ days · hatched = waiting on someone (⏳; amber = due a chase)
        </Text>
        {chips}
        {view.tab === 'plan' && (sel ? projectPanel(sel) : <Box flexDirection="column" gap={1}><Text dimColor>Pick a project above to edit it; ☆ Highlight in its panel gives it a card here and a taller row.</Text>{newProject}</Box>)}
        {view.tab === 'plan' && focus}
        {view.tab === 'sessions' && sessionsTab()}
        {view.tab === 'inbox' && inboxTab()}
        {view.tab === 'time' && timeTab()}
        {view.tab === 'report' && reportTab()}
        <Text dimColor>Plan file (any Claude session can edit it too): {'~/.claude/work-gantt/plan.json'}</Text>
      </Box>
    )
  })
}
