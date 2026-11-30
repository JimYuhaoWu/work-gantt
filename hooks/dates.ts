const DAY = 86_400_000

/** YYYY-MM-DD -> days since epoch */
export const dayNum = (iso: string): number => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  return Math.round(Date.UTC(y, m - 1, d) / DAY)
}

/** days since epoch -> YYYY-MM-DD */
export const dayIso = (n: number): string => new Date(n * DAY).toISOString().slice(0, 10)

/** an ISO timestamp (UTC) -> the local day, given hours east of UTC */
export const localDay = (stamp: string, offsetHours: number): string => {
  const t = Date.parse(stamp)
  if (Number.isNaN(t)) return stamp.slice(0, 10)
  return new Date(t + offsetHours * 3_600_000).toISOString().slice(0, 10)
}

export const todayNum = (nowMs: number, offsetHours: number): number =>
  Math.floor((nowMs + offsetHours * 3_600_000) / DAY)

export const isDate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export const monthName = (n: number): string => MONTHS[new Date(n * DAY).getUTCMonth()]

/** "Nov 30" */
export const short = (iso: string): string => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`

/** "3d ago", "today", "in 5d" */
export const rel = (n: number, today: number): string => {
  const d = n - today
  if (d === 0) return 'today'
  if (d < 0) return -d < 60 ? `${-d}d ago` : `${Math.round(-d / 30)}mo ago`
  return d < 60 ? `in ${d}d` : `in ${Math.round(d / 30)}mo`
}
