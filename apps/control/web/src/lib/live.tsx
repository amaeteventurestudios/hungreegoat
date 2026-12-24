import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, post, act, type J } from './api'

/* The station's state. One request, every five seconds, only while the page is on screen. */
type Live = { d: J; s: J; sid: string; at: number; pick: (id: string) => void; refresh: () => Promise<void>; lost: boolean }
const Ctx = createContext<Live>(null as unknown as Live)
export const useLive = () => useContext(Ctx)

export function LiveProvider({ children, fallback }: { children: ReactNode; fallback: ReactNode }) {
  const [sid, setSid] = useState(() => localStorage.getItem('hgc.station') ?? 'lofi')
  const [d, setD] = useState<J>(null)
  const [at, setAt] = useState(0)
  const [lost, setLost] = useState(false)
  const version = useRef<string | null>(null)
  const turn = useRef(0)
  const refresh = useCallback(async () => {
    const mine = ++turn.current
    try {
      const v = await api(`/api/live?station=${sid}`)
      if (mine !== turn.current) return
      if (version.current && v.assets !== version.current && !document.querySelector('[role=dialog],[role=alertdialog]')) location.reload()
      version.current ??= v.assets
      setD(v); setAt(performance.now()); setLost(false)
    } catch { if (mine === turn.current) setLost(true) }
  }, [sid])
  useEffect(() => {
    refresh()
    const t = setInterval(() => { if (!document.hidden) refresh() }, 5000)
    const seen = () => { if (!document.hidden) refresh() }
    document.addEventListener('visibilitychange', seen)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', seen) }
  }, [refresh])
  if (!d) return <>{fallback}</>
  return <Ctx value={{ d, s: d.station, sid, at, lost, refresh, pick: (id) => { localStorage.setItem('hgc.station', id); setD(null); setSid(id) } }}>{children}</Ctx>
}

/** Seconds into the current song, moving once a second without redrawing the page around it. */
export function useElapsed() {
  const { s, at } = useLive()
  const [, tick] = useState(0)
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) tick((n) => n + 1) }, 1000); return () => clearInterval(t) }, [])
  const np = s.now_playing
  if (np.elapsed == null) return null
  const e = np.elapsed + (s.audio_running ? (performance.now() - at) / 1000 : 0)
  return np.duration ? Math.min(np.duration, e) : e
}

export function useSetting() {
  const { s, sid, refresh } = useLive()
  return { get: (k: string) => s.settings[k], set: async (k: string, v: J, done?: string) => { const r = await act(() => post(`/api/stations/${sid}/settings`, { settings: { [k]: v } }), done); await refresh(); return r } }
}

/* Is the video going out? Said once here, so every page uses the same words. */
export function streamState(s: J): { on: boolean; busy: boolean; label: string } {
  const st = s.stream, unit = st.service?.ActiveState
  if (unit === 'activating' || st.state === 'starting') return { on: false, busy: true, label: 'YouTube is starting' }
  if (unit === 'deactivating') return { on: false, busy: true, label: 'YouTube is stopping' }
  if (s.on_air) return { on: true, busy: false, label: 'Live on YouTube' }
  if (st.state === 'running' && !st.stale) return { on: true, busy: false, label: st.target === 'local' ? 'Test recording' : 'Video running, not sent out' }
  if (st.state === 'waiting') return { on: false, busy: false, label: 'Waiting for a stream key' }
  if (st.state === 'restarting') return { on: false, busy: true, label: 'Video is restarting' }
  return { on: false, busy: false, label: 'YouTube is off' }
}
export const cover = (id?: number | null, w = 96) => (id ? `/api/library/${id}/artwork?w=${w}` : `/api/artwork/default?w=${w}`)
