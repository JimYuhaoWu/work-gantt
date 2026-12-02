export type Status = 'active' | 'paused' | 'blocked' | 'done'

export type Milestone = {
  id: string
  name: string
  /** YYYY-MM-DD */
  date: string
  done?: boolean
  /** the date this milestone had when the baseline was set */
  baseline?: string
  /** YYYY-MM-DD it was ticked done (set by the pane; absent for ones ticked before v0.4) */
  doneOn?: string
  /** milestones this one waits on: "project-id/milestone-id", or a bare milestone id in the same project */
  after?: string[]
  /** days after the last prerequisite before this one can happen; absent = 0 */
  gap?: number
}

/** someone or something the project waits on */
export type Waiting = {
  /** who or what: "sequencing facility", "reviewer 2", "contractor" */
  on: string
  /** YYYY-MM-DD the wait began */
  since: string
  /** YYYY-MM-DD you last chased it */
  chased?: string
  /** days after `since` (or the last chase) before it is due a chase; absent = 7 */
  every?: number
}

export type Project = {
  id: string
  name: string
  status: Status
  /** YYYY-MM-DD; absent: the first session in its folders */
  start?: string
  /** YYYY-MM-DD; absent: open-ended (drawn dashed) */
  end?: string
  baselineStart?: string
  baselineEnd?: string
  /** session working directories that belong to this project (prefix match, longest wins) */
  folders: string[]
  /** folders under `folders` that belong elsewhere */
  exclude?: string[]
  /** words that claim a session by its title or first prompt when no folder does (case-insensitive, whole words) */
  keywords?: string[]
  milestones: Milestone[]
  note?: string
  color?: string
  /** the id of the project this one is a thread (sub-project) of; absent = top level */
  parent?: string
  /** highlighted: drawn taller with more detail, listed first, its threads shown */
  highlight?: boolean
  /** waiting on someone else: drawn hatched from `since` to today, amber once due a chase */
  waiting?: Waiting
}

export type Plan = {
  version: 1
  /** hours east of UTC, for turning session timestamps into days */
  utcOffsetHours: number
  projects: Project[]
  /** session id -> project id, overriding the folder match ('-' hides it) */
  assign: Record<string, string>
  /** session folders the Inbox no longer lists */
  ignoreFolders?: string[]
}

export type WorkSession = {
  id: string
  path: string
  cwd: string
  title: string
  firstPrompt: string
  lastPrompt: string
  /** ISO */
  started: string
  lastActive: string
  /** local day -> human prompts that day */
  prompts: Record<string, number>
  /** local day -> assistant messages that day */
  work: Record<string, number>
  prUrls: string[]
  size: number
  scanned: number
  /** local day -> the 5-minute slots (0-287) the session was at work in; absent: scanned before v0.4 */
  slots?: Record<string, number[]>
  /** epoch ms of the newest line read, to bridge a gap across scans */
  lastMs?: number
}

export type Summary = { text: string; at: string; size?: number; path?: string }

export type View = {
  /** days shown */
  span: number
  /** days the window's left edge sits before today */
  back: number
  selected?: string
  tab: 'plan' | 'sessions' | 'inbox' | 'time' | 'report'
  /** weeks the Time tab shows; absent = 8 */
  weeks?: number
  /** text size of the chart, 1 = 100%; absent = 1.5 */
  scale?: number
  /** timeline width as a multiple of the pane; above 1 it scrolls sideways */
  wide?: number
  /** 'starred': only highlighted projects (and their threads) */
  show?: 'all' | 'starred'
  /** project id -> threads shown (true) or folded (false); absent = shown when highlighted */
  open?: Record<string, boolean>
  busy?: string
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'work-gantt': {
      plan: Shaped<Plan | null>
      sessions: Shaped<WorkSession[]>
      view: Shaped<View>
      summaries: Shaped<Record<string, Summary>>
    }
  }
}
