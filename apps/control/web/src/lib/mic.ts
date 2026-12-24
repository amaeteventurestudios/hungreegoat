import { useSyncExternalStore } from 'react'
import { act, post, type J } from './api'

/* Going live from this device: microphone → raw 48 kHz sound over a WebSocket → the station.
   Lives outside React so changing pages never cuts you off. */
export type Mic = { state: 'off' | 'asking' | 'ready' | 'joining' | 'sending' | 'error'; air: boolean; err: string; heard: boolean; level: number; gain: number; mute: boolean; self: boolean; device: string; devices: { id: string; label: string }[] }
let st: Mic = { state: 'off', air: false, err: '', heard: false, level: 0, gain: 1, mute: false, self: false, device: '', devices: [] }
const subs = new Set<() => void>(), set = (p: Partial<Mic>) => { st = { ...st, ...p }; subs.forEach((f) => f()) }
export const useMic = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f) }, () => st)
let ctx: AudioContext | null = null, stream: MediaStream | null = null, gain: GainNode | null = null, self: GainNode | null = null, proc: ScriptProcessorNode | null = null, ws: WebSocket | null = null, ping = 0, drawn = 0

function shut() { clearInterval(ping); ws?.close(); if (proc) proc.onaudioprocess = null; stream?.getTracks().forEach((t) => t.stop()); ctx?.close().catch(() => {}); ctx = stream = gain = self = proc = ws = null }
export async function prepare(id?: string) {
  shut(); set({ state: 'asking', err: '', level: 0 })
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Open this page at https://control.hungreegoat.com to use the microphone.')
    stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: id ? { exact: id } : undefined, echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput').map((d) => ({ id: d.deviceId, label: d.label || 'Microphone' }))
    ctx = new AudioContext({ sampleRate: 48000 })
    const src = ctx.createMediaStreamSource(stream)
    gain = ctx.createGain(); gain.gain.value = st.gain; self = ctx.createGain(); self.gain.value = st.self ? 1 : 0
    proc = ctx.createScriptProcessor(4096, 1, 1)
    src.connect(gain); gain.connect(proc); proc.connect(self); self.connect(ctx.destination)
    proc.onaudioprocess = (e) => {
      const x = e.inputBuffer.getChannelData(0), o = e.outputBuffer.getChannelData(0)
      let sum = 0
      for (let i = 0; i < x.length; i++) { sum += x[i] * x[i]; o[i] = st.mute ? 0 : x[i] }
      if (ws?.readyState === 1 && !st.mute) { const b = new Int16Array(x.length); for (let i = 0; i < x.length; i++) { const v = Math.max(-1, Math.min(1, x[i])); b[i] = v < 0 ? v * 32768 : v * 32767 } ws.send(b.buffer) }
      if (performance.now() - drawn > 150) { drawn = performance.now(); set({ level: Math.min(1, Math.sqrt(sum / x.length) * 2.5) }) }
    }
    set({ state: 'ready', devices, device: stream.getAudioTracks()[0].getSettings().deviceId ?? id ?? '' })
  } catch (e) { shut(); set({ state: 'error', err: (e as Error).name === 'NotAllowedError' ? 'Your browser blocked the microphone. Allow it for this site, then try again.' : (e as Error).message }) }
}
export async function goLive(sid: string) {
  if (!ctx) return
  set({ state: 'joining', err: '' })
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/stations/${sid}/dj/ws?rate=${ctx.sampleRate}&channels=1`)
  ws.binaryType = 'arraybuffer'
  const mine = ws
  ws.onopen = () => { set({ state: 'sending' }); ping = window.setInterval(() => { if (mine.readyState === 1) mine.send('ping') }, 4000) }
  ws.onmessage = (e) => { try { const m = JSON.parse(e.data) as J; if (m.error) { set({ state: 'error', err: m.error, air: false }) } else set({ heard: !!m.live }) } catch { /* not for us */ } }
  ws.onclose = () => { clearInterval(ping); if (ws !== mine) return; ws = null; set(st.air ? { state: 'error', air: false, heard: false, err: 'The connection to the station dropped. Go live again.' } : { state: ctx ? 'ready' : 'off', heard: false }) }
  if (await act(() => post(`/api/stations/${sid}/dj/take`, { live: true }), 'You’re live')) set({ air: true }); else { ws?.close() }
}
export async function goBack(sid: string) { await act(() => post(`/api/stations/${sid}/dj/take`, { live: false }), 'Back to your music'); set({ air: false }); ws?.close() }
export async function micOff(sid: string) { if (st.air) await goBack(sid); shut(); set({ state: 'off', level: 0, heard: false }) }
export const setGain = (v: number) => { if (gain) gain.gain.value = v; set({ gain: v }) }
export const setMute = (v: boolean) => set({ mute: v })
export const setSelf = (v: boolean) => { if (self) self.gain.value = v ? 1 : 0; set({ self: v }) }
