export type Status = 'active' | 'paused' | 'blocked' | 'done'

export type Milestone = {
  id: string
  name: string
  /** YYYY-MM-DD */
  date: string
  done?: boolean
  /** the date this milestone had when the baseline was set */
  baseline?: string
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
}

export type Summary = { text: string; at: string; size?: number }

export type View = {
  /** days shown */
  span: number
  /** days the window's left edge sits before today */
  back: number
  selected?: string
  tab: 'plan' | 'sessions' | 'inbox'
  /** text size of the chart, 1 = 100%; absent = 1.5 */
  scale?: number
  /** timeline width as a multiple of the pane; above 1 it scrolls sideways */
  wide?: number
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
