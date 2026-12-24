import { Activity, ArrowLeftRight, CalendarDays, Image, Menu, Music2, Radio, SlidersHorizontal, SunMoon, Tv } from 'lucide-react'
import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { Asker, Loading, Modal } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Toaster } from '@/components/ui/sonner'
import { api, post, setSignedOut } from '@/lib/api'
import { LiveProvider, useLive } from '@/lib/live'
import { go, toggleTheme, useRoute } from '@/lib/route'
import OnAir from '@/pages/OnAir'

const PAGES = {
  'on-air': OnAir,
  music: lazy(() => import('@/pages/Music')),
  schedule: lazy(() => import('@/pages/Schedule')),
  visuals: lazy(() => import('@/pages/Visuals')),
  youtube: lazy(() => import('@/pages/YouTube')),
  health: lazy(() => import('@/pages/Health')),
  settings: lazy(() => import('@/pages/Settings')),
}
type Page = keyof typeof PAGES
const NAV: [Page, string, typeof Radio][] = [['on-air', 'On air', Radio], ['music', 'Music', Music2], ['schedule', 'Schedule', CalendarDays], ['visuals', 'Visuals', Image], ['youtube', 'YouTube', Tv], ['health', 'Health', Activity]]
const TABS: Page[] = ['on-air', 'music', 'visuals', 'schedule']
const MORE: [Page, string][] = [['youtube', 'YouTube'], ['health', 'Health'], ['settings', 'Settings']]
const MOVED = [['Dashboard, Streams, Queue, Outputs', 'On air and YouTube'], ['Library, Playlists, Workout DJ', 'Music'], ['Schedules', 'Schedule'], ['Player Skins, Broadcast Visuals', 'Visuals'], ['YouTube Setup', 'YouTube'], ['Monitoring and Alerts, Alerts, Logs', 'Health'], ['Sources, Metadata, Playback Rules, Jingles, Settings', 'Settings'], ['The Afrobeats station', 'Hidden until it has songs. Settings can open it.']]

function Shell() {
  const { d, sid, pick, lost } = useLive()
  const [first] = useRoute()
  const page = (first in PAGES ? first : 'on-air') as Page
  const View = PAGES[page]
  const [more, setMore] = useState(false)
  const [moved, setMoved] = useState(false)
  const bad = d.alerts.bad as number
  const stations = d.stations.filter((x: { tracks: number; id: string }) => x.tracks || x.id === sid)
  useEffect(() => { document.querySelector('main')?.scrollTo(0, 0) }, [page])
  const open = (p: Page) => { setMore(false); go(p) }
  return (
    <>
      <div id="app">
        <aside className="side">
          <div className="mark"><img src="/brand/goat.png" alt="" width="38" height="48" /><span>HUNGREE Goat<small>Control</small></span></div>
          {stations.length > 1 && <div className="stations">{stations.map((x: { id: string; short: string }) => <button key={x.id} className="nav" aria-current={x.id === sid || undefined} onClick={() => pick(x.id)}>{x.short}</button>)}</div>}
          <nav aria-label="Main">{NAV.map(([k, l, I]) => <button key={k} className="nav" aria-current={page === k ? 'page' : undefined} onClick={() => open(k)}><I aria-hidden />{l}{k === 'health' && bad > 0 && <span className="dot">{bad}</span>}</button>)}</nav>
          <div className="end">
            <button className="nav" onClick={() => setMoved(true)}><ArrowLeftRight aria-hidden />What moved</button>
            <button className="nav" aria-current={page === 'settings' ? 'page' : undefined} onClick={() => open('settings')}><SlidersHorizontal aria-hidden />Settings</button>
            <button className="nav" onClick={toggleTheme}><SunMoon aria-hidden />Dark or light</button>
          </div>
        </aside>
        <main tabIndex={-1}>
          {lost && <div className="lost" role="alert">Can’t reach the station right now. Trying again.</div>}
          <Oops key={`${page}${sid}`}><Suspense fallback={<Loading />}><View /></Suspense></Oops>
        </main>
      </div>
      <nav className="tabs-m" aria-label="Main">
        {TABS.map((k) => { const [, l, I] = NAV.find((n) => n[0] === k)!; return <button key={k} aria-current={page === k ? 'page' : undefined} onClick={() => open(k)}><I aria-hidden />{l}</button> })}
        <button aria-current={TABS.includes(page) ? undefined : 'page'} onClick={() => setMore(true)}><Menu aria-hidden />More{bad > 0 && <span className="dot" />}</button>
      </nav>
      <Modal open={more} onClose={() => setMore(false)} title="More">
        <div className="grid gap-2">
          {stations.length > 1 && stations.map((x: { id: string; short: string }) => <Button key={x.id} variant={x.id === sid ? 'default' : 'outline'} className="h-12" onClick={() => { setMore(false); pick(x.id) }}>{x.short}</Button>)}
          {MORE.map(([k, l]) => <Button key={k} variant="outline" className="h-12" onClick={() => open(k)}>{l}{k === 'health' && bad > 0 ? ` (${bad} to look at)` : ''}</Button>)}
          <Button variant="outline" className="h-12" onClick={toggleTheme}>Dark or light</Button>
          <Button variant="outline" className="h-12" onClick={() => { setMore(false); setMoved(true) }}>What moved</Button>
        </div>
      </Modal>
      <Modal open={moved} onClose={() => setMoved(false)} title="Where everything went" note="17 menu items became 7. Nothing was taken away.">
        <table className="moved"><tbody>{MOVED.map(([a, b]) => <tr key={a}><td>{a}</td><td>{b}</td></tr>)}</tbody></table>
      </Modal>
    </>
  )
}

class Oops extends Component<{ children: ReactNode }, { e: Error | null }> {
  state = { e: null as Error | null }
  static getDerivedStateFromError(e: Error) { return { e } }
  render() {
    if (!this.state.e) return this.props.children
    return <div className="empty" role="alert"><b>This page didn’t open</b>{this.state.e.message}<br /><Button variant="outline" onClick={() => location.reload()}>Load it again</Button></div>
  }
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [keep, setKeep] = useState(true)
  return (
    <div className="signin">
      <form onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr('')
        const f = new FormData(e.currentTarget)
        try { await post('/api/login', { username: f.get('username'), password: f.get('password'), remember: keep }); onDone() }
        catch (x) { const m = (x as Error).message; setErr(m === 'invalid credentials' ? 'That name or password isn’t right.' : m) }
        setBusy(false)
      }}>
        <img src="/brand/goat.png" alt="" width="108" height="137" /><h1>HUNGREE Goat<br />Control</h1>
        <label className="f">Name<Input name="username" defaultValue="operator" autoComplete="username" autoCapitalize="none" required /></label>
        <label className="f">Password<Input name="password" type="password" autoComplete="current-password" autoFocus required aria-invalid={!!err} /></label>
        {err && <p className="bad" role="alert">{err}</p>}
        <label className="flex items-center justify-center gap-2"><Checkbox checked={keep} onCheckedChange={(v) => setKeep(v === true)} />Stay signed in for a year</label>
        <Button type="submit" size="lg" disabled={busy}>{busy ? 'Signing in' : 'Sign in'}</Button>
      </form>
    </div>
  )
}

export default function App() {
  const [user, setUser] = useState<string | null | undefined>(undefined)
  useEffect(() => { setSignedOut(() => setUser(null)); api('/api/me').then((r) => setUser(r.user), () => setUser(null)) }, [])
  return (
    <>
      {user === undefined ? null : user === null ? <SignIn onDone={() => setUser('operator')} /> : <LiveProvider fallback={<div className="signin"><Loading error="Connecting to the station" /></div>}><Shell /></LiveProvider>}
      <Asker /><Toaster />
    </>
  )
}
