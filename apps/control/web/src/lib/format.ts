const pad = (n: number) => String(n).padStart(2, '0')
export const mmss = (s?: number | null) => { if (s == null || isNaN(s)) return ''; s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600); return h ? `${h}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}` }
const n = (v: number, w: string) => `${v} ${w}${v === 1 ? '' : 's'}`
export function long(s?: number | null) {
  if (s == null) return 'Unknown'
  s = Math.round(s)
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60)
  if (d) return d > 2 || !h ? n(d, 'day') : `${n(d, 'day')} ${n(h, 'hour')}`
  if (h) return m ? `${n(h, 'hour')} ${n(m, 'minute')}` : n(h, 'hour')
  return m ? n(m, 'minute') : n(s, 'second')
}
export const short = (s?: number | null) => { if (s == null) return ''; const h = Math.floor(s / 3600); return h >= 48 ? n(Math.floor(h / 24), 'day') : h ? n(h, 'hour') : n(Math.max(1, Math.floor(s / 60)), 'minute') }
export const size = (b?: number | null) => { if (b == null) return ''; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (b >= 1000 && i < 4) { b /= 1000; i++ } return `${b.toFixed(i >= 3 ? 1 : 0)} ${u[i]}` }
export const day = (ts: number) => new Date(ts * 1000).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })
export const clock = (ts: number) => new Date(ts * 1000).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
export const when = (ts: number) => `${day(ts)}, ${clock(ts)}`
/** "18:30" as 6:30 PM, "00:00" as 12 AM */
export const hhmm = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}${m ? ':' + pad(m) : ''} ${h % 24 < 12 ? 'AM' : 'PM'}` }
export const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
export const plural = n
