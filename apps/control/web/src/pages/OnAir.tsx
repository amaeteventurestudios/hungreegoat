import { ChevronDown, ChevronUp, MoreHorizontal, Pause, Play, Plus, RotateCcw, SkipForward, Square, X } from 'lucide-react'
import { useState } from 'react'
import { Empty, Seg, Status } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Slider } from '@/components/ui/slider'
import { useStation } from '@/lib/actions'
import { act, del, post, useBusy, useData, type J } from '@/lib/api'
import { clock, hhmm, mins, mmss, short } from '@/lib/format'
import { cover, streamState, useElapsed, useLive } from '@/lib/live'
import { listen, useAudio, volume } from '@/lib/listen'
import { go } from '@/lib/route'

export function StreamButtons() {
  const { s } = useLive()
  const st = streamState(s), a = useStation(), [busy, run] = useBusy()
  const wait = busy || st.busy
  return (
    <>
      <Button variant="outline" disabled={wait || !st.on} onClick={() => run(a.restartVideo)}><RotateCcw />Restart video</Button>
      {st.on || st.busy
        ? <Button variant="outline" className="text-destructive border-destructive/50" disabled={busy} onClick={() => run(a.stopStream)}><Square fill="currentColor" />Stop stream</Button>
        : <Button disabled={busy || s.library.empty} onClick={() => run(a.startStream)}><Play fill="currentColor" />Start stream</Button>}
    </>
  )
}
export function StreamTag({ className }: { className?: string }) {
  const { s } = useLive(), st = streamState(s)
  return <Status tone={st.on ? 'ok' : st.busy ? 'wait' : 'bad'} className={className}>{st.label}</Status>
}
export const thumb = (url?: string | null, w = 520) => (url?.startsWith('/api/') ? `${url}?w=${w}` : url ?? '')

function Progress() {
  const { s } = useLive(), e = useElapsed(), dur = s.now_playing.duration
  if (e == null) return null
  return <><div className="bar"><i style={{ transform: `scaleX(${dur ? e / dur : 0})` }} /></div><div className="times num"><span>{mmss(e)}</span><span>{dur ? `-${mmss(dur - e)}` : 'Live'}</span></div></>
}

function Now() {
  const { s, d, sid } = useLive()
  const np = s.now_playing, a = useStation(), au = useAudio(), [busy, run] = useBusy()
  const hearing = au.mode === 'live'
  const title = np.title || (s.audio_running ? 'Getting the next song' : 'Nothing is playing')
  const vis = d.visual.current_visual
  const odd = s.audio_running && np.source && np.source !== 'main' ? ({ backup: 'Backup music', emergency: 'Emergency music', live: 'You are live', remote: 'Another stream' } as Record<string, string>)[np.source] : null
  return (
    <section className="now">
      <div className="ph"><img src="/brand/goat.png" alt="" /><StreamTag /></div>
      <img className="cover" src={cover(np.track_id, 720)} alt={np.title ? `Cover of ${np.title}` : ''} />
      <div className="min-w-0">
        <StreamTag className="d" />
        <h1 className={title.length > 14 ? 'longname' : ''}>{title}</h1>
        <p className="album">{[odd, np.album || np.artist].filter(Boolean).join('. ')}</p>
        <Progress />
        <div className="ctl">
          {s.audio_running
            ? <><Button onClick={() => listen(sid)}>{hearing ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}{hearing ? (au.wait ? 'Connecting' : 'Stop listening') : 'Listen'}</Button>
              <Button variant="outline" disabled={busy} onClick={() => run(a.skip)}><SkipForward fill="currentColor" />Skip</Button></>
            : <Button disabled={busy || s.library.empty} onClick={() => run(a.startMusic)}><Play fill="currentColor" />Start music</Button>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline" className="slim w-11 px-0" aria-label="More for the music"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {np.track_id && <DropdownMenuItem onSelect={() => go(`music/songs/${np.track_id}`)}>Edit this song</DropdownMenuItem>}
              <DropdownMenuItem onSelect={a.backup}>{s.fallback.forced ? 'Go back to the schedule' : 'Switch to backup music'}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => go('settings')}>Go live yourself</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={a.restartMusic}>Restart music</DropdownMenuItem>
              <DropdownMenuItem onSelect={a.restartAll}>Restart music and video</DropdownMenuItem>
              {s.audio_running && <DropdownMenuItem variant="destructive" onSelect={a.stopMusic}>Stop music</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {hearing && <label className="mt-4 flex items-center gap-3 soft max-sm:justify-center">Volume<Slider className="w-40" aria-label="Volume" max={1} step={0.02} value={[au.vol]} onValueChange={([v]) => volume(v)} /></label>}
        <div className="ytl">
          <button className="ytv" onClick={() => go('visuals')} aria-label="Open Visuals">{vis?.thumbnail ? <img src={thumb(vis.thumbnail, 520)} alt="" /> : <img src="/brand/og.png" alt="" />}</button>
          <div className="min-w-0"><b>YouTube video</b><small className="cut">{vis?.name ?? 'The original goat loop'}</small></div>
        </div>
        <div className="ctl yt2"><StreamButtons /></div>
      </div>
    </section>
  )
}

function Next() {
  const { s, sid, refresh } = useLive()
  const [tab, setTab] = useState<'next' | 'played'>('next')
  const a = useStation(), [busy, run] = useBusy()
  const played = useData<J[]>(tab === 'played' ? `/api/history?station=${sid}&limit=40` : null, 30000)
  const q: J[] = s.queue, p = `/api/stations/${sid}/queue`
  const rows = [...s.prepared.map((t: J) => ({ t, k: 'ready' })), ...q.map((t, i) => ({ t, k: 'asked', i })), ...s.planned.map((t: J, i: number) => ({ t, k: 'plan', i }))]
  const shift = (i: number, by: number) => run(async () => { const o = q.map((x) => x.qid); [o[i], o[i + by]] = [o[i + by], o[i]]; await act(() => post(`${p}/reorder`, { order: o })); await refresh() })
  return (
    <section className="next">
      <div className="t">
        <Seg label="Songs" value={tab} onChange={setTab} items={[['next', 'Up next'], ['played', 'Played']]} />
        {q.length > 1 && tab === 'next' ? <Button size="sm" variant="outline" onClick={() => run(async () => { await act(() => post(`${p}/clear`), 'Your picks are cleared'); await refresh() })}>Clear picks</Button>
          : <Button size="sm" variant="outline" onClick={() => go('music')}><Plus />Add song</Button>}
      </div>
      <div className="list">
        {tab === 'next' ? rows.length ? rows.map(({ t, k, i }: J) => (
          <div className="row" key={`${k}${t.qid ?? t.id ?? t.title}${i ?? ''}`}>
            <img src={cover(t.id)} alt="" />
            <div className="g"><b className="cut">{t.title}</b><small className="cut">{k === 'asked' ? 'You picked this' : t.album || t.artist}</small></div>
            {k === 'asked' && <span className="flex">
              <Button size="icon-sm" variant="ghost" disabled={busy || i === 0} aria-label={`Move ${t.title} up`} onClick={() => shift(i, -1)}><ChevronUp /></Button>
              <Button size="icon-sm" variant="ghost" disabled={busy || i === q.length - 1} aria-label={`Move ${t.title} down`} onClick={() => shift(i, 1)}><ChevronDown /></Button></span>}
            {k !== 'ready' && <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={`Take ${t.title} off`} onClick={() => run(async () => { await act(() => (k === 'asked' ? del(`${p}/${t.qid}`) : post(`${p}/planned/${i}/remove`))); await refresh() })}><X /></Button>}
            <span className="soft num">{mmss(t.duration)}</span>
          </div>
        )) : <Empty title="Nothing lined up">Songs show here once the music is running.</Empty>
          : played.data?.length ? played.data.map((t) => (
            <div className="row" key={t.id}>
              <img src={cover(t.track_id)} alt="" loading="lazy" /><div className="g"><b className="cut">{t.title}</b><small>{clock(t.started_at)}</small></div>
              {t.track_id && <Button size="sm" variant="outline" disabled={busy} onClick={() => run(() => a.queue(t.track_id, true, t.title))}>Play next</Button>}
            </div>)) : <Empty title={played.data ? 'Nothing played yet' : 'Loading'} />}
      </div>
    </section>
  )
}

/** The day as the station will really play it: at every change of hour the strongest show wins. */
export function daySegments(entries: J[]) {
  const span = (e: J): [number, number][] => { const a = mins(e.start_time), b = mins(e.end_time); return b > a ? [[a, b]] : [[a, 1440], [0, b]] }
  const cuts = [...new Set([0, 1440, ...entries.flatMap((e) => span(e).flat())])].sort((x, y) => x - y)
  const out: { a: number; b: number; e: J | null }[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]]
    const e = entries.filter((x) => span(x).some(([p, q]) => a >= p && a < q)).sort((x, y) => y.priority - x.priority || mins(x.start_time) - mins(y.start_time))[0] ?? null
    const last = out[out.length - 1]
    if (last && last.e?.id === e?.id) last.b = b; else out.push({ a, b, e })
  }
  return out
}

function Day() {
  const { d, s, sid, refresh } = useLive()
  const here = new Date(d.ts * 1000 + d.utc_offset_min * 60000), now = here.getUTCHours() * 60 + here.getUTCMinutes()
  const seg = daySegments(d.today), ov = s.schedule.override, st = s.stream, run = st.state === 'running'
  return (
    <section className="day">
      <div className="min-w-0"><h2>Today</h2>
        {ov && <p className="mt-1">{s.schedule.current?.name ?? 'Your pick'} is on until {clock(ov.until)}. <button className="underline" onClick={async () => { await act(() => del(`/api/stations/${sid}/schedule-override`), 'Back to the schedule'); await refresh() }}>End it now</button></p>}
        <div className="strip">
          <span className="done" style={{ width: `${(now / 1440) * 100}%` }} /><span className="pin" style={{ left: `${(now / 1440) * 100}%` }} />
          {seg.map(({ a, b, e }) => { const on = now >= a && now < b; const t = (m: number) => hhmm(`${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`)
            return <div key={a} className={on && !ov ? 'on' : ''} style={{ width: `${((b - a) / 1440) * 100}%` }}><b className="cut" title={e?.name}>{e?.name ?? 'All your songs'}</b><span className="cut block">{on && !ov ? `On now, until ${t(b)}` : `${t(a)} to ${t(b)}`}</span></div> })}
        </div>
      </div>
      <div className="facts num">
        <div><b>{run ? `${Math.round(st.fps ?? 0)} fps` : 'Off'}</b><span>Picture</span></div>
        <div><b>{run ? `${((st.bitrate_kbps ?? 0) / 1000).toFixed(1)} Mbps` : '0'}</b><span>Sending</span></div>
        <div><b>{run ? short(st.uptime_sec) : 'Off'}</b><span>Running</span></div>
      </div>
    </section>
  )
}

export default function OnAir() { return <div className="air"><Now /><Next /><Day /></div> }
