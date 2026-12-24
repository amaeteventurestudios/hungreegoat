import { ask } from '@/components/kit'
import { act, post, reload } from './api'
import { useLive } from './live'

/** The things you can do to the station from more than one page. */
export function useStation() {
  const { sid, s, refresh } = useLive()
  const p = `/api/stations/${sid}`
  // The engine needs a moment, so look now and once more shortly after.
  const after = async <T,>(r: T) => { await refresh(); setTimeout(refresh, 1500); return r }
  const service = async (path: string, done: string) => {
    const r = await act(async () => { const x = await post(path); if (x.ok === false) throw new Error(x.stderr || 'The station refused. Look at Health for the reason.'); return x }, done)
    return after(r)
  }
  return {
    p,
    skip: async () => after(await act(() => post(`${p}/skip`), 'Skipped')),
    startStream: () => service(`${p}/stream/start`, 'Stream starting'),
    stopStream: async () => { if (await ask({ title: 'Stop the YouTube stream?', note: 'Viewers will see the stream end. The website player keeps playing.', yes: 'Stop stream', danger: true })) await service(`${p}/stream/stop`, 'Stream stopped') },
    restartVideo: async () => { if (await ask({ title: 'Restart the video?', note: 'Use this when the YouTube picture freezes. Viewers see a short gap. The music keeps playing.', yes: 'Restart video' })) await service(`${p}/stream/restart`, 'Video restarting') },
    startMusic: () => service(`${p}/liquidsoap/start`, 'Music starting'),
    stopMusic: async () => { if (await ask({ title: 'Stop the music?', note: 'The website player and YouTube both go quiet until you start it again.', yes: 'Stop music', danger: true })) await service(`${p}/liquidsoap/stop`, 'Music stopped') },
    restartMusic: async () => { if (await ask({ title: 'Restart the music?', note: 'The sound drops for a few seconds everywhere.', yes: 'Restart music' })) await service(`${p}/liquidsoap/restart`, 'Music restarting') },
    restartAll: async () => { if (await ask({ title: 'Restart music and video?', note: 'Listeners and viewers both get a short gap.', yes: 'Restart both' })) after(await act(() => post(`${p}/restart-all`), 'Music and video restarting')) },
    backup: async () => {
      const on = !s.fallback.forced
      if (on && !(await ask({ title: 'Switch to the backup music?', note: `${s.fallback.backup.name} plays until you switch back to the schedule.`, yes: 'Switch to backup' }))) return
      after(await act(() => post(`${p}/fallback`, { force: on }), on ? 'Backup music is on' : 'Back to the schedule'))
    },
    queue: async (id: number, next: boolean, title: string) => { await act(() => post(`${p}/queue`, { track_id: id, play_next: next }), next ? `${title} plays next` : `${title} added`); await Promise.all([refresh(), reload('/api/history')]) },
  }
}
