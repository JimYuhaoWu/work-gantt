import type { EngineInterface } from 'claude-code'

import type { WorkSession } from '../types'
import { localDay } from './dates'
import { markSlots } from './time'

const CHUNK = 4 * 1024 * 1024

/** UTF-8 bytes of a string: the module runs without Node, so there is no Buffer or TextEncoder */
const utf8Bytes = (s: string): number => {
  let n = 0
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4
      i += 1
    } else n += 3
  }
  return n
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(b => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: string }).text ?? '') : ''))
      .join('\n')
  }
  return ''
}

const clip = (s: string, n: number): string => {
  const one = s
    .replace(/<(command-name|command-message|command-args|local-command-stdout|local-command-caveat)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

/** a prompt the person typed, not a tool result, a hook's note or a subagent's */
const isHumanPrompt = (line: string): boolean => {
  if (!line.includes('"type":"user"')) return false
  if (line.includes('"origin":{"kind":"human"}')) return true
  if (line.includes('"origin":')) return false
  return !line.includes('"toolUseResult"') && !line.includes('"isMeta":true') && !line.includes('"isSidechain":true') && !line.includes('"tool_result"')
}

const STAMP = /"timestamp":"([^"]+)"/

const fresh = (id: string, path: string): WorkSession => ({
  id,
  path,
  cwd: '',
  title: '',
  firstPrompt: '',
  lastPrompt: '',
  started: '',
  lastActive: '',
  prompts: {},
  work: {},
  prUrls: [],
  size: 0,
  scanned: 0,
})

/** reads what was added to one transcript since `prev` saw it */
export async function scanFile(
  $: EngineInterface,
  id: string,
  path: string,
  size: number,
  prev: WorkSession | undefined,
  offsetHours: number,
): Promise<WorkSession> {
  const grown = prev !== undefined && prev.path === path && size >= prev.scanned
  const info: WorkSession = grown
    ? { ...prev, prompts: { ...prev.prompts }, work: { ...prev.work }, prUrls: [...prev.prUrls] }
    : fresh(id, path)
  const slots = new Map(Object.entries(info.slots ?? {}).map(([d, l]) => [d, new Set(l)]))
  let lastMs = info.lastMs
  let titleCustom = ''
  let titleAi = ''
  let offset = info.scanned
  // inside a line longer than a chunk (a pasted image, a huge tool result): skip to its end
  let isSkipping = false
  while (offset < size) {
    const length = Math.min(CHUNK, size - offset)
    const text: string = await $.fs.read(path, { offset, length })
    const cut = text.lastIndexOf('\n')
    if (cut < 0) {
      if (offset + length >= size) break // only an unfinished line is left: read it next time
      offset += length
      isSkipping = true
      continue
    }
    let body = text.slice(0, cut)
    if (isSkipping) {
      // the chunk may start mid-character, so count the bytes kept back from the end instead
      offset += length - utf8Bytes(text.slice(cut + 1))
      const first = body.indexOf('\n')
      body = first < 0 ? '' : body.slice(first + 1)
      isSkipping = false
    } else {
      // advance by the bytes of whole lines, so a character cut at the chunk edge is read again whole
      offset += utf8Bytes(text.slice(0, cut + 1))
    }
    for (const line of body.split('\n')) {
      if (line.length < 2) continue
      if (line.startsWith('{"type":"custom-title"') || line.startsWith('{"type":"ai-title"') || line.startsWith('{"type":"last-prompt"') || line.startsWith('{"type":"pr-link"')) {
        try {
          const o = JSON.parse(line) as { customTitle?: string; aiTitle?: string; lastPrompt?: string; prUrl?: string }
          if (o.customTitle) titleCustom = o.customTitle
          if (o.aiTitle) titleAi = o.aiTitle
          if (o.lastPrompt) info.lastPrompt = clip(o.lastPrompt, 200)
          if (o.prUrl && !info.prUrls.includes(o.prUrl)) info.prUrls.push(o.prUrl)
        } catch {
          // a cut line: skip it
        }
        continue
      }
      const stamp = STAMP.exec(line)?.[1]
      if (stamp === undefined) continue
      if (info.cwd === '') {
        const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line)?.[1]
        if (cwd) info.cwd = cwd.replace(/\\\\/g, '\\')
      }
      if (info.started === '' || stamp < info.started) info.started = stamp
      if (stamp > info.lastActive) info.lastActive = stamp
      const ms = Date.parse(stamp)
      if (!Number.isNaN(ms)) {
        markSlots(slots, lastMs, ms, offsetHours)
        lastMs = Math.max(lastMs ?? ms, ms)
      }
      const day = localDay(stamp, offsetHours)
      if (isHumanPrompt(line)) {
        info.prompts[day] = (info.prompts[day] ?? 0) + 1
        if (info.firstPrompt === '') {
          try {
            const o = JSON.parse(line) as { message?: { content?: unknown } }
            const first = clip(textOf(o.message?.content), 200)
            if (!first.startsWith('This session is being continued')) info.firstPrompt = first
          } catch {
            // leave it empty
          }
        }
      } else if (line.includes('"type":"assistant"')) {
        info.work[day] = (info.work[day] ?? 0) + 1
      }
    }
  }
  info.title = clip(titleCustom || titleAi || (grown ? prev.title : '') || info.firstPrompt || id.slice(0, 8), 90)
  info.size = size
  info.scanned = offset
  info.slots = Object.fromEntries([...slots].map(([d, set]) => [d, [...set].sort((a, b) => a - b)]))
  info.lastMs = lastMs
  return info
}

/** project folders under ~/.claude/projects that hold real work, not temp runs */
const isWorkDir = (name: string): boolean => !/-AppData-Local-Temp|^-tmp-|^-private-var-folders-|^-var-folders-/i.test(name)

export async function scanAll(
  $: EngineInterface,
  projectsDir: string,
  prev: readonly WorkSession[],
  offsetHours: number,
  onProgress: (done: number, total: number) => Promise<void>,
): Promise<WorkSession[]> {
  const SEP = projectsDir.includes('\\') ? '\\' : '/'
  const byId = new Map(prev.map(s => [s.id, s]))
  const files: { id: string; path: string; size: number }[] = []
  for (const dir of await $.fs.list(projectsDir)) {
    if (dir.kind !== 'dir' || !isWorkDir(dir.name)) continue
    const base = `${projectsDir}${SEP}${dir.name}`
    for (const f of await $.fs.list(base)) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl')) {
        files.push({ id: f.name.slice(0, -6), path: `${base}${SEP}${f.name}`, size: f.size })
      }
    }
  }
  const out: WorkSession[] = []
  let done = 0
  for (const f of files) {
    // one scanned before session time was measured is read again from the start
    const had = byId.get(f.id)
    const old = had?.slots !== undefined ? had : undefined
    if (old !== undefined && old.path === f.path && old.size === f.size) {
      out.push(old)
    } else {
      try {
        const info = await scanFile($, f.id, f.path, f.size, old, offsetHours)
        if (info.started !== '') out.push(info)
      } catch {
        if (had !== undefined) out.push(had)
      }
      done += 1
      await onProgress(done, files.length)
    }
  }
  return out.sort((a, b) => (a.lastActive < b.lastActive ? 1 : -1))
}

/** the newest prompts and replies of one transcript, as plain text for a summary */
export async function tailText($: EngineInterface, s: WorkSession, budget: number): Promise<string> {
  const length = Math.min(s.size, 600_000)
  const start = s.size - length
  const raw = await $.fs.read(s.path, { offset: start, length })
  const rows: string[] = []
  for (const line of raw.split('\n').slice(start > 0 ? 1 : 0)) {
    const human = isHumanPrompt(line)
    if (!human && !line.includes('"type":"assistant"')) continue
    try {
      const o = JSON.parse(line) as { message?: { content?: unknown } }
      const t = textOf(o.message?.content).trim()
      if (t !== '') rows.push(`${human ? 'USER' : 'CLAUDE'}: ${t.length > 1500 ? `${t.slice(0, 1500)}…` : t}`)
    } catch {
      // skip a cut line
    }
  }
  let text = ''
  for (let i = rows.length - 1; i >= 0 && text.length < budget; i -= 1) text = `${rows[i]}\n\n${text}`
  return text.slice(-budget)
}
