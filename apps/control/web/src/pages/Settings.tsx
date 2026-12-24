import { useState } from 'react'
import { ask, Head, Modal, Secret, SetRow, Status, SwitchRow, Toggle } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Slider } from '@/components/ui/slider'
import { useStation } from '@/lib/actions'
import { act, post, useBusy, useData, type J } from '@/lib/api'
import { plural } from '@/lib/format'
import { useLive, useSetting } from '@/lib/live'
import { goBack, goLive, micOff, prepare, setGain, setMute, setSelf, useMic } from '@/lib/mic'
import { go, toggleTheme } from '@/lib/route'

const SOURCE: Record<string, string> = { active: 'Playing now', ready: 'Ready', unavailable: 'Not ready', empty: 'Nothing in it', enabled: 'On', disabled: 'Off' }

export default function Settings() {
  const { d, s, sid, pick, refresh } = useLive(), st = useSetting(), a = useStation(), fb = s.fallback
  const pls = useData<J[]>(`/api/stations/${sid}/playlists`).data ?? [], jingles = pls.find((p) => p.kind === 'jingles')?.track_count ?? 0, ids = pls.find((p) => p.kind === 'station_ids')?.track_count ?? 0
  const [pw, setPw] = useState(false), [url, setUrl] = useState(false), [enc, setEnc] = useState(false)
  const sw = (k: string, title: string, note?: string, off = false) => <SwitchRow title={title} note={note} on={!!st.get(k)} disabled={off} onChange={(v) => { st.set(k, v) }} />
  const choose = (k: string, title: string, note: string, o: [number, string][], off = false) => <SetRow title={title} note={note}><NativeSelect aria-label={title} disabled={off} value={Number(st.get(k) ?? 0)} onChange={(e) => st.set(k, +e.target.value)}>{o.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</NativeSelect></SetRow>
  return (
    <div className="page">
      <Head title="Settings" right={<Button variant="outline" onClick={toggleTheme}>Dark or light</Button>} />
      <div className="split"><div>
        <h2 className="group first">How music plays</h2>
        <SetRow title="Order" note="How songs are picked from the playlist"><NativeSelect aria-label="Order" value={st.get('sequential') && !st.get('shuffle') ? 'sequential' : 'shuffle'} onChange={(e) => st.set(e.target.value, true)}><option value="shuffle">Shuffled</option><option value="sequential">Top to bottom</option></NativeSelect></SetRow>
        {sw('weighted_rotation', 'Favor songs not heard lately')}{sw('normalization', 'Even volume', 'No song is louder than the next')}{sw('silence_guard', 'Skip silence', 'Moves on after 12 quiet seconds')}
        {choose('crossfade_sec', 'Fade in', 'A soft start to every song', [[0, 'Off'], [1, '1 second'], [2, '2 seconds'], [3, '3 seconds'], [5, '5 seconds']])}
        {sw('request_queue_enabled', 'Your picks play first', 'Songs you line up go before the schedule')}
        <h2 className="group">Backup</h2>
        <SetRow title={fb.forced ? 'Backup music is on' : 'If the schedule fails'} note={`Plays ${fb.backup.name}. ${SOURCE[fb.backup.state] ?? ''}.`}><Button size="sm" variant="outline" onClick={a.backup}>{fb.forced ? 'Back to the schedule' : 'Use it now'}</Button></SetRow>
        <SetRow title="If the backup fails too" note={fb.emergency.state === 'empty' ? 'Nothing in the fallback folder on the drive. The last safety net is silence protection, which is always on.' : 'Plays the emergency loop from the fallback folder on the drive.'}><span className="soft">{SOURCE[fb.emergency.state] ?? fb.emergency.state}</span></SetRow>
        <h2 className="group">What people see</h2>
        {sw('artwork_sync', 'Cover on the video', 'Changes with every song')}
        {choose('public_up_next_count', 'Up next on the website', 'How many songs visitors see', [[3, '3 songs'], [5, '5 songs'], [10, '10 songs']])}
      </div><div>
        <h2 className="group first">Go live yourself</h2><MicBox />
        <SwitchRow title="Accept live sound" note="Needed for your microphone and for DJ software. Live sound always wins over the schedule." on={!!st.get('live_mic_enabled')} onChange={(v) => { st.set('live_mic_enabled', v) }} />
        <SetRow title="Another live stream" note={st.get('live_remote_url') || 'Paste a link to play it on air'}><Button size="sm" variant="outline" onClick={() => setUrl(true)}>{st.get('live_remote_url') ? 'Change' : 'Add link'}</Button>{st.get('live_remote_url') && <Toggle label="Play the other stream" on={!!st.get('live_remote_enabled')} onChange={async (v) => { if (v && !(await ask({ title: 'Put this stream on air now?', note: st.get('live_remote_url'), yes: 'Put it on air' }))) return; await st.set('live_remote_enabled', v) }} />}</SetRow>
        <SetRow title="DJ software" note="BUTT, Mixxx, OBS and others"><Button size="sm" variant="outline" onClick={() => setEnc(true)}>How to connect</Button></SetRow>
        <h2 className="group">Jingles</h2>
        <SetRow title={jingles || ids ? `${plural(jingles, 'jingle')}, ${plural(ids, 'station ID')}` : 'No jingles yet'} note="Short clips that play between songs"><Button size="sm" variant="outline" onClick={() => { const p = pls.find((q) => q.kind === 'jingles'); go(p ? `music/playlists/${p.id}` : 'music/playlists') }}>{jingles ? 'Open' : 'Add some'}</Button></SetRow>
        {sw('jingle_top_of_hour', 'Station ID at the top of the hour', ids ? undefined : 'Add a station ID first', !ids)}{choose('jingle_every_minutes', 'Jingle by time', jingles ? 'How often' : 'Add a jingle first', [[0, 'Off'], [15, 'Every 15 minutes'], [30, 'Every 30 minutes'], [60, 'Every hour']], !jingles)}{choose('jingle_every_songs', 'Jingle by songs', jingles ? 'How often' : 'Add a jingle first', [[0, 'Off'], [3, 'Every 3 songs'], [5, 'Every 5 songs'], [8, 'Every 8 songs'], [12, 'Every 12 songs']], !jingles)}
        <h2 className="group">Station and sign in</h2>
        {d.stations.length > 1 && <SetRow title="Station" note={d.stations.filter((x: J) => !x.tracks).map((x: J) => `${x.short} has no songs yet.`).join(' ')}><NativeSelect aria-label="Station" value={sid} onChange={(e) => pick(e.target.value)}>{d.stations.map((x: J) => <option key={x.id} value={x.id}>{x.short}</option>)}</NativeSelect></SetRow>}
        <SetRow title="Station clock" note={`Shows follow ${({ PST: 'Pacific time', PDT: 'Pacific time' } as Record<string, string>)[d.tz] ?? d.tz}`} />
        <SetRow title="Password" note="Changing it signs out your other devices"><Button size="sm" variant="outline" onClick={() => setPw(true)}>Change</Button></SetRow>
        <SetRow title="This device" note="You stay signed in for a year if you ticked that box"><Button size="sm" variant="outline" onClick={async () => { if (await act(() => post('/api/logout'))) location.reload() }}>Sign out</Button></SetRow>
      </div></div>
      {pw && <Password onClose={() => setPw(false)} />}
      <Modal open={url} onClose={() => setUrl(false)} title="Another live stream" note="A web address that plays MP3 or AAC sound."><form className="form" onSubmit={async (e) => { e.preventDefault(); const v = String(new FormData(e.currentTarget).get('url')).trim(); if (await st.set('live_remote_url', v, v ? 'Link saved' : 'Link removed')) { if (!v) await st.set('live_remote_enabled', false); setUrl(false); refresh() } }}><label className="f w">Link<Input name="url" type="url" placeholder="https://" defaultValue={st.get('live_remote_url') ?? ''} autoFocus /></label><div className="ends w"><Button type="button" variant="outline" onClick={() => setUrl(false)}>Cancel</Button><Button>Save</Button></div></form></Modal>
      <Modal open={enc} onClose={() => setEnc(false)} title="Connect DJ software" note="Set it up like an Icecast server. It only works from inside your home network."><div><SetRow title="Server" note={d.system.host} /><SetRow title="Port" note={s.live.live_port} /><SetRow title="Mount" note="/live" /><SetRow title="User" note="source" /><SetRow title="Password" note={`Kept on the station in secrets/live-${sid}.password`} /></div><div className="ends"><Button onClick={() => setEnc(false)}>Done</Button></div></Modal>
    </div>
  )
}

function MicBox() {
  const m = useMic(), { sid, refresh } = useLive(), [busy, run] = useBusy(), on = ['ready', 'joining', 'sending'].includes(m.state)
  return <div className="set" style={{ alignItems: 'start', flexWrap: 'wrap' }}><div className="g"><b>This device’s microphone</b><small>{m.air ? 'You’re live on the station.' : on ? 'Ready. Nothing goes out until you press Go live.' : 'Talk over the station from here'}</small>{m.err && <small className="bad" role="alert">{m.err}</small>}</div>
    <div className="r">{m.air && <Status tone={m.heard ? 'ok' : 'wait'}>{m.heard ? 'On air' : 'Joining'}</Status>}{!on ? <Button size="sm" variant="outline" disabled={m.state === 'asking'} onClick={() => prepare()}>{m.state === 'asking' ? 'Asking your browser' : 'Set up'}</Button> : m.air ? <Button size="sm" disabled={busy} onClick={() => run(async () => { await goBack(sid); await refresh() })}>Back to music</Button> : <Button size="sm" disabled={busy || m.state === 'joining'} onClick={() => run(async () => { if (await ask({ title: 'Go live now?', note: 'Your microphone replaces the music everywhere until you go back.', yes: 'Go live' })) { await goLive(sid); await refresh() } })}>Go live</Button>}{on && <Button size="sm" variant="ghost" onClick={() => micOff(sid).then(refresh)}>Turn off</Button>}</div>
    {on && <div className="grid w-full gap-4 pt-2"><div aria-hidden className="thin" style={{ height: 6 }}><i style={{ transform: `scaleX(${m.mute ? 0 : m.level})`, background: 'var(--green)' }} /></div>
      <NativeSelect aria-label="Microphone" className="w-full" disabled={m.air} value={m.device} onChange={(e) => prepare(e.target.value)}>{m.devices.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</NativeSelect>
      <label className="flex items-center gap-3">Loudness<Slider aria-label="Loudness" max={2} step={0.05} value={[m.gain]} onValueChange={([v]) => setGain(v)} /><span className="num soft">{Math.round(m.gain * 100)}%</span></label>
      <div className="flex flex-wrap gap-6"><label className="flex items-center gap-2"><Toggle on={m.mute} onChange={setMute} label="Mute" />Mute</label><label className="flex items-center gap-2"><Toggle on={m.self} onChange={setSelf} label="Hear myself" />Hear myself (use headphones)</label></div></div>}</div>
}

function Password({ onClose }: { onClose: () => void }) {
  const [err, setErr] = useState(''), [busy, run] = useBusy()
  return <Modal open onClose={onClose} title="Change password" note="You stay signed in here. Your other devices need the new one."><form className="form" onSubmit={(e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.currentTarget)) as J; if (b.new !== b.again) return setErr('The two new passwords don’t match.'); if (b.new === b.current) return setErr('Choose one that is different from today’s.'); setErr(''); run(async () => { try { await post('/api/password', { current: b.current, new: b.new }); await act(async () => {}, 'Password changed'); onClose() } catch (x) { setErr((x as Error).message) } }) }}>
    <Secret name="current" label="Password today" autoComplete="current-password" /><Secret name="new" label="New password" note="At least 9 characters" minLength={9} autoComplete="new-password" /><Secret name="again" label="New password again" minLength={9} autoComplete="new-password" />{err && <p className="bad w" role="alert">{err}</p>}<div className="ends w"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Change password</Button></div></form></Modal>
}
