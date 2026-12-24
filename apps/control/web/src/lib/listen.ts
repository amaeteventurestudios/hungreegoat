import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'

/* Hearing things: the live station, or a short preview of one song. One <audio>, one owner. */
type State = { mode: 'off' | 'live' | 'song'; id: number; wait: boolean; vol: number }
let st: State = { mode: 'off', id: 0, wait: false, vol: Number(localStorage.getItem('hgc.vol') ?? 0.9) }
const subs = new Set<() => void>()
const set = (p: Partial<State>) => { st = { ...st, ...p }; subs.forEach((f) => f()) }
let el: HTMLAudioElement | null = null
let sid = 'lofi', retry = 0, timer = 0

function audio() {
  if (el) return el
  el = new Audio()
  el.addEventListener('playing', () => { retry = 0; clearTimeout(timer); set({ wait: false }) })
  el.addEventListener('waiting', () => set({ wait: true }))
  const lost = () => {
    if (st.mode === 'song') return stop()
    if (st.mode !== 'live') return
    set({ wait: true }); clearTimeout(timer)
    if (retry > 6) { stop(); toast.error('The station’s sound isn’t coming through.'); return }
    timer = window.setTimeout(() => { if (st.mode === 'live') start(`/api/stations/${sid}/listen.mp3?t=${Date.now()}`) }, Math.min(15000, 1000 * 2 ** retry++))
  }
  el.addEventListener('error', lost); el.addEventListener('ended', lost)
  return el
}
function start(src: string) {
  const a = audio()
  a.src = src; a.volume = st.vol
  a.play().catch((e: Error) => { if (e.name === 'NotAllowedError') { stop(); toast.error('Your browser blocked the sound. Press Listen again.') } })
}
export function stop() { clearTimeout(timer); set({ mode: 'off', id: 0, wait: false }); if (el) { el.pause(); el.removeAttribute('src'); el.load() } }
export function listen(station: string) { if (st.mode === 'live') return stop(); sid = station; retry = 0; set({ mode: 'live', id: 0, wait: true }); start(`/api/stations/${sid}/listen.mp3?t=${Date.now()}`) }
export function preview(id: number) { if (st.mode === 'song' && st.id === id) return stop(); set({ mode: 'song', id, wait: true }); start(`/api/library/${id}/preview.mp3?t=${Date.now()}`) }
export function volume(v: number) { set({ vol: v }); try { localStorage.setItem('hgc.vol', String(v)) } catch { /* private window */ } if (el) el.volume = v }
export const useAudio = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f) }, () => st)
