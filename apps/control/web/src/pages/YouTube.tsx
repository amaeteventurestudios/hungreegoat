import { useState } from 'react'
import { ask, Chart, Head, Loading, Modal, Seg, SetRow, Status } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { act, api, post, reload, useBusy, useData, type J } from '@/lib/api'
import { long } from '@/lib/format'
import { useLive, useSetting } from '@/lib/live'
import { go } from '@/lib/route'
import { StreamButtons, StreamTag } from './OnAir'

const STAGE: Record<string, string> = { music: 'Music is playing', audio: 'Sound reaches the video', video: 'Video is running', bg: 'Visuals are moving', send: 'Sending to YouTube', receive: 'YouTube is receiving it', live: 'Viewers can watch' }
const tone = (s: string) => (s === 'ok' ? 'ok' : s === 'err' ? 'bad' : s === 'warn' ? 'wait' : 'none') as 'ok' | 'bad' | 'wait' | 'none'
const WORD: Record<string, string> = { ok: 'Good', warn: 'Look at this', err: 'Not working', off: 'Off', unverified: 'Can’t tell' }
export const RANGES: [string, string][] = [['30m', '30 minutes'], ['1h', '1 hour'], ['6h', '6 hours'], ['24h', '1 day'], ['7d', '7 days']]
const CYCLE: Record<string, string> = { live: 'Live', testing: 'Testing', ready: 'Ready to start', created: 'Made, not ready yet', liveStarting: 'Going live', complete: 'Ended', revoked: 'Removed by YouTube' }

export function Lines({ what }: { what: 'bitrate' | 'all' }) {
  const { sid } = useLive(), [r, setR] = useState('30m'), { data } = useData<J>(`/api/monitoring/telemetry?station=${sid}&range=${r}`, 30000), pts: J[] = data?.points ?? []
  const col = (k: string) => pts.map((p) => p[k] as number | null), mb = (v: number) => `${(v / 1000).toFixed(1)} Mbps`
  return <>
    <div className="mb-3 flex flex-wrap items-center gap-3 max-sm:justify-center"><h2 className="text-[17px]">{what === 'all' ? 'How the video has been running' : 'Speed to YouTube'}</h2><div className="sm:ml-auto max-w-full"><Seg label="How far back" value={r} onChange={setR} items={RANGES} /></div></div>
    {data?.freshness === 'stale' && <p className="soft mb-3">The last reading is {long(data.last_sample_age_sec)} old.</p>}
    {!data ? <Loading /> : <><Chart label="Speed to YouTube" points={col('bitrate_kbps')} color="var(--blue)" unit={mb} />
      {data.bitrate_kbps.avg != null && <p className="soft num mt-3">Now {mb(data.bitrate_kbps.current ?? 0)}, average {mb(data.bitrate_kbps.avg)}, lowest {mb(data.bitrate_kbps.min)}. A steady line is good.</p>}
      {what === 'all' && <div className="split mt-8"><div><h3 className="mb-3">Pictures a second (30 is right)</h3><Chart label="Pictures a second" points={col('fps')} color="var(--green)" target={30} unit={(v) => v.toFixed(0)} /></div><div className="max-sm:mt-8"><h3 className="mb-3">Keeping up (1.0 is right)</h3><Chart label="Keeping up" points={col('speed')} color="var(--amber)" target={1} unit={(v) => v.toFixed(1)} /></div></div>}</>}
  </>
}

export default function YouTube() {
  const { sid, s } = useLive(), p = `/api/stations/${sid}/youtube`
  const y = useData<J>(p, 10000), oauth = useData<J>('/api/youtube/oauth/status'), bc = useData<J>(`${p}/broadcast`, 30000), set = useSetting()
  const [key, setKey] = useState(false), [words, setWords] = useState(false), [test, setTest] = useState(''), [raw, setRaw] = useState(false), [busy, run] = useBusy()
  const again = () => reload(p, '/api/youtube')
  if (!y.data) return <div className="page"><Head title="YouTube" /><Loading error={y.error} /></div>
  const d = y.data, h: J = d.health ?? {}, o: J = h.overall ?? {}, rec: J = h.auto_recovery ?? {}, dg: J = h.diagnostics ?? {}, a: J = oauth.data ?? {}, b: J = bc.data ?? {}
  const level = ({ healthy: 'ok', warning: 'wait', critical: 'bad' } as Record<string, 'ok' | 'wait' | 'bad'>)[o.level] ?? 'none'
  const HEAD: Record<string, [string, string]> = { 'Verified Live — YouTube Live': ['YouTube says you’re live', 'YouTube is getting the stream and showing it to viewers.'], 'Verified — YouTube Receiving': ['YouTube is getting the stream', 'It isn’t live to viewers yet. Press Go live below.'], 'YouTube Broadcast Ended': ['This YouTube broadcast has ended', 'Your side is fine, but YouTube closed it. Make a new broadcast in YouTube Studio, then press Connect again below.'], 'Degraded — YouTube Not Receiving': ['YouTube isn’t getting the stream', 'The video is running here. Try Restart video.'], 'Local Output Active — YouTube Verification Unavailable': ['The video is being sent', 'Connect your YouTube account below and this page can also check that YouTube receives it.'], 'Stream Degraded': ['The video is struggling', 'It is running slowly or skipping pictures.'], 'Local Output Not Running': ['The video isn’t running', d.last_error || 'Press Restart video or look at Health.'], Stopped: ['The stream is off', 'Press Start stream when you’re ready.'], 'No Stream Key': ['No stream key yet', 'Add the key from YouTube Studio below.'], 'YouTube Output Off': ['Sending to YouTube is off', 'Change it below under Where the video goes.'], 'No Media': ['No songs yet', 'Upload music before you stream.'] }
  const [t1, t2] = HEAD[o.title] ?? [o.title, o.message]
  const move = (status: string) => run(async () => {
    const T: Record<string, [string, string, string]> = { testing: ['Start a test on YouTube?', 'Only you can see it in YouTube Studio.', 'Start test'], live: ['Go live on YouTube?', 'Everyone can watch right away.', 'Go live'], complete: ['End this broadcast for good?', 'YouTube closes it and it can’t be started again. To pause for a while, use Stop stream instead.', 'End broadcast'] }
    const [title, note, yes] = T[status]
    if (await ask({ title, note, yes, danger: status === 'complete' })) { await act(() => post(`${p}/broadcast/${b.broadcast_id}/transition`, { status }), 'YouTube has it'); await again() }
  })
  return (
    <div className="page">
      <Head title="YouTube" right={<><Button variant="outline" asChild><a href="https://studio.youtube.com" target="_blank" rel="noopener">Open YouTube Studio</a></Button><StreamButtons /></>}><StreamTag /></Head>
      <div className="mb-7 flex flex-wrap items-center gap-x-4 gap-y-1 max-sm:justify-center max-sm:text-center"><Status tone={level}><span className="text-[17px]">{t1}</span></Status><span className="soft">{t2}</span></div>
      <Lines what="bitrate" />
      <div className="split mt-8">
        <div><h2 className="group first">Step by step</h2>{(h.pipeline ?? []).map((q: J) => <SetRow key={q.key} title={STAGE[q.key] ?? q.label}><Status tone={tone(q.status)}>{WORD[q.status] ?? q.status}</Status></SetRow>)}
          <SetRow title="If the video freezes" note={rec.armed ? `It restarts by itself. ${rec.attempts_this_run ? `Done ${rec.attempts_this_run} times since it started.` : 'Not needed since it started.'}` : 'Restarting by itself is off on the station.'}>{rec.in_progress ? <Status tone="wait">Restarting now</Status> : <span className={rec.armed ? 'soft' : 'bad'}>{rec.armed ? 'On' : 'Off'}</span>}</SetRow></div>
        <div><h2 className="group first">Your channel</h2>
          <SetRow title="YouTube account" note={!a.client_configured ? 'Not set up on this server.' : a.connected ? a.degraded ? 'YouTube wants you to sign in again.' : `Connected as ${a.channel_title ?? 'your channel'}` : 'Connect it so this page can check YouTube’s side too.'}>
            {a.client_configured && (!a.connected || a.degraded) && <Button size="sm" asChild><a href={`/api/youtube/oauth/connect${a.connected ? '?reauthorize=1' : ''}`}>{a.connected ? 'Sign in again' : 'Connect'}</a></Button>}
            {a.connected && <><Button size="sm" variant="outline" disabled={busy} onClick={() => run(async () => { await act(() => Promise.all([api('/api/youtube/oauth/status?force=1'), api(`${p}/broadcast?force=1`)]), 'Checked with YouTube'); await again() })}>Check now</Button><Button size="sm" variant="ghost" className="text-destructive" onClick={async () => { if (await ask({ title: 'Disconnect your YouTube account?', note: 'The stream keeps going. This page just can’t check YouTube’s side any more.', yes: 'Disconnect', danger: true })) { await act(() => post('/api/youtube/oauth/disconnect'), 'Disconnected'); again() } }}>Disconnect</Button></>}</SetRow>
          {a.connected && <SetRow title="Broadcast on YouTube" note={!b.bound || b.stale ? (d.youtube_bind_error?.reason ?? (d.configured ? 'Not matched to a YouTube broadcast yet.' : 'Add a stream key first.')) : !b.broadcast_id ? 'Your key works, but no broadcast uses it. Make one in YouTube Studio, then connect again.' : `${CYCLE[b.lifecycle_status] ?? 'Unknown'}${b.lifecycle_status === 'live' && b.actual_start_time ? ` for ${long((Date.now() - Date.parse(b.actual_start_time)) / 1000)}` : ''}${['complete', 'revoked'].includes(b.lifecycle_status) ? '. It can’t be started again. Make a new one in YouTube Studio, then connect again.' : ''}`}>
            {([['testing', 'Start test'], ['live', 'Go live'], ['complete', 'End broadcast']] as const).filter(([k]) => b.bound && !b.stale && b.legal_transitions?.includes(k)).map(([k, l]) => <Button key={k} size="sm" variant={k === 'live' ? 'default' : 'outline'} className={k === 'complete' ? 'text-destructive' : ''} disabled={busy} onClick={() => move(k)}>{l}</Button>)}
            <Button size="sm" variant="outline" disabled={busy || !d.configured} onClick={() => run(async () => { await act(() => post(`${p}/broadcast/rebind`), 'Matched to your YouTube broadcast'); await again() })}>Connect again</Button></SetRow>}
          <SetRow title="Stream key" note={d.configured ? `Saved and hidden. It ends in ${d.key_masked.slice(-4)}.` : 'YouTube Studio gives you this.'}><Button size="sm" variant="outline" onClick={() => setKey(true)}>{d.configured ? 'Replace' : 'Add'}</Button>{d.configured && <Button size="sm" variant="ghost" className="text-destructive" onClick={async () => { if (await ask({ title: 'Remove the stream key?', note: 'YouTube stops getting the stream.', yes: 'Remove key', danger: true })) { await act(() => post(p, { rtmps_url: d.rtmps_url, clear_key: true }), 'Key removed'); again() } }}>Remove</Button>}</SetRow>
          <SetRow title="Connection to YouTube" note={test || 'Checks that this station can reach YouTube.'}><Button size="sm" variant="outline" disabled={busy} onClick={() => run(async () => { setTest('Checking'); const r = await act(() => post(`${p}/test`)); setTest(!r ? 'The check didn’t run.' : r.ok ? `Reached YouTube in ${r.ms} thousandths of a second.` : `Could not reach YouTube: ${r.error}`) })}>Test</Button></SetRow>
          <SetRow title="Where the video goes" note="Turning YouTube off keeps the video running here."><NativeSelect aria-label="Where the video goes" value={s.settings.output_target} onChange={async (e) => { await set.set('output_target', e.target.value, 'Saved. It changes when the video next starts.'); again() }}><option value="youtube">YouTube</option><option value="local">A test file here</option><option value="none">Nowhere</option></NativeSelect></SetRow>
          <SetRow title="Title and notes" note={d.meta.title || 'A note for yourself. Change what viewers read in YouTube Studio.'}><Button size="sm" variant="outline" onClick={() => setWords(true)}>Edit</Button></SetRow></div>
      </div>
      <details className="more mt-6"><summary>Technical details</summary><div className="split"><div>
        <SetRow title="Picture" note={`${d.encoder.resolution}, ${d.encoder.fps} pictures a second, ${d.encoder.video_kbps} kbps`} /><SetRow title="Sound" note={`AAC, ${d.encoder.audio_kbps} kbps, 48 kHz, stereo`} /><SetRow title="Server" note={d.rtmps_url} /><SetRow title="Running for" note={d.uptime_sec ? long(d.uptime_sec) : 'Not running'} /></div><div>
        <SetRow title="Pictures dropped or repeated" note={`${d.drop_frames ?? 0} dropped, ${d.dup_frames ?? 0} repeated`} /><SetRow title="Restarts" note={`${d.restarts ?? 0} video and ${dg.bg_restarts ?? 0} visuals this time. ${rec.lifetime_restarts_video ?? 0} video and ${rec.lifetime_restarts_audio ?? 0} music since the machine started.`} /><SetRow title="Process numbers" note={`Video ${d.pid ?? 'none'}, visuals ${dg.bg_pid ?? 'none'}`} />
        <SetRow title="Video log" note={dg.ffmpeg_log}><Button size="sm" variant="outline" onClick={() => go('health/logs/ffmpeg')}>Open</Button><Button size="sm" variant="outline" onClick={() => setRaw(!raw)}>{raw ? 'Hide raw data' : 'Raw data'}</Button></SetRow></div></div>
        {(rec.layers ?? []).map((l: J) => <SetRow key={l.name} title={l.name} note={l.detail} />)}{raw && <pre className="log mt-4">{JSON.stringify(h, null, 2)}</pre>}</details>
      <Modal open={key} onClose={() => setKey(false)} title="Stream key" note="In YouTube Studio, open Go live, then Stream, and copy the stream key. The video restarts when you save."><form className="form" onSubmit={(e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)) as J; run(async () => { if (await act(() => post(p, { rtmps_url: f.url, ...(f.key.trim() ? { stream_key: f.key.trim() } : {}) }), 'Saved')) { setKey(false); await again() } }) }}>
        <label className="f w">Stream key<Input name="key" type="password" autoComplete="off" placeholder={d.configured ? 'Leave empty to keep the one you have' : ''} required={!d.configured} /></label><label className="f w">Server address<Input name="url" defaultValue={d.rtmps_url} required /><small>YouTube almost never changes this.</small></label><div className="ends w"><Button type="button" variant="outline" onClick={() => setKey(false)}>Cancel</Button><Button disabled={busy}>Save</Button></div></form></Modal>
      <Modal open={words} onClose={() => setWords(false)} title="Title and notes" note="Kept here for you to copy. YouTube Studio is where viewers’ title and description change."><form className="form" onSubmit={(e) => { e.preventDefault(); const meta = Object.fromEntries(new FormData(e.currentTarget)); run(async () => { if (await act(() => post(p, { rtmps_url: d.rtmps_url, meta }), 'Saved')) { setWords(false); await again() } }) }}>
        <label className="f w">Title<Input name="title" defaultValue={d.meta.title} /></label><label className="f w">Description<Textarea name="description" rows={4} defaultValue={d.meta.description} /></label>{[['category', 'Category'], ['visibility', 'Who can see it'], ['latency', 'Delay'], ['channel', 'Channel']].map(([k, l]) => <label className="f" key={k}>{l}<Input name={k} defaultValue={d.meta[k]} /></label>)}
        <label className="f w">Public link<Input name="public_url" type="url" placeholder="https://www.youtube.com/watch?v=" defaultValue={d.meta.public_url} /><small>Your website links here.</small></label><div className="ends w"><Button type="button" variant="outline" onClick={() => setWords(false)}>Cancel</Button><Button disabled={busy}>Save</Button></div></form></Modal>
    </div>
  )
}
