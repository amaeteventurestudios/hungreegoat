import { Download, Plus } from 'lucide-react'
import { useState } from 'react'
import { ask, Empty, Head, Loading, Modal, Status, Toggle } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { act, del, post, put, reload, useBusy, useData, type J } from '@/lib/api'
import { long, plural } from '@/lib/format'
import { useLive } from '@/lib/live'
import { go } from '@/lib/route'

const TYPES: Record<string, string> = { general: 'General workout', strength: 'Strength', treadmill: 'Treadmill or run', cycling: 'Cycling', rowing: 'Rowing', hiit: 'Intervals (HIIT)' }
const LEVELS: Record<string, string> = { easy: 'Easy', moderate: 'Moderate', high: 'High', intense: 'Intense' }
const STATE: Record<string, string> = { creating: 'Starting', recording: 'Recording', mastering: 'Finishing the sound', saving: 'Saving', failed: 'Didn’t work' }
const LEN = [5, 10, 15, 20, 30, 45, 60, 90, 120]
const speed = (m: J) => m.tempo_mode === 'target_bpm' ? `${m.target_bpm} beats a minute` : m.tempo_boost_pct ? `${m.tempo_boost_pct > 0 ? '+' : ''}${m.tempo_boost_pct}% speed` : m.tempo_mode === 'automatic' ? 'Speed to match' : 'Normal speed'

export default function Mixes({ tabs }: { tabs: J }) {
  const { sid } = useLive(), url = `/api/dj/mixes?station=${sid}`
  const { data: mixes, error } = useData<J[]>(url, 10000), pls = useData<J[]>(`/api/stations/${sid}/playlists`), prof = useData<J[]>('/api/dj/profiles'), an = useData<J>('/api/dj/analyze/status', 5000)
  const [make, setMake] = useState(false), [profs, setProfs] = useState(false), [open, setOpen] = useState(0)
  const wl = (pls.data ?? []).filter((p) => p.kind === 'workout')
  return <><Head title="Music" right={<><Button variant="outline" asChild><a href="/dj/index.html" target="_blank" rel="noopener">Open DJ Studio</a></Button><Button variant="outline" onClick={() => setProfs(true)}>Presets</Button><Button disabled={!wl.length} onClick={() => setMake(true)}><Plus />New mix</Button></>}>{tabs}</Head>
    <p className="soft lead">A mix is built from your workout playlist: beats matched, blended and saved as one recording. Your songs are never changed.</p>
    {!mixes ? <Loading error={error} /> : mixes.length ? <div className="rows">{mixes.map((m) => <div key={m.id}><div className="pl mix" style={{ gridTemplateColumns: undefined }}>
      <div className="min-w-0" style={{ gridColumn: '1 / span 2' }}><b>{m.title}</b><div className="soft">{[TYPES[m.workout_type], LEVELS[m.intensity], long(m.actual_duration_sec ?? m.target_duration_sec), speed(m)].filter(Boolean).join(', ')}</div></div>
      <div className="acts">{m.status === 'ready' ? <><audio controls preload="none" className="h-9 max-w-64" src={`/api/dj/mixes/${m.id}/audio.wav`} aria-label={`Play ${m.title}`} /><Button size="sm" variant="outline" onClick={() => setOpen(open === m.id ? 0 : m.id)}>{open === m.id ? 'Hide songs' : 'Songs in it'}</Button><Button size="icon-sm" variant="outline" asChild><a href={`/api/dj/mixes/${m.id}/download`} aria-label={`Download ${m.title}`}><Download /></a></Button></>
        : <Status tone={m.status === 'failed' ? 'bad' : 'wait'}>{STATE[m.status] ?? m.status}</Status>}
        <Button size="sm" variant="ghost" className="text-destructive" onClick={async () => { if (await ask({ title: `Delete ${m.title}?`, note: 'Your songs stay as they are.', yes: 'Delete', danger: true })) { await act(() => del(`/api/dj/mixes/${m.id}`), 'Mix deleted'); reload('/api/dj') } }}>Delete</Button></div></div>{open === m.id && <Recipe id={m.id} />}</div>)}</div>
      : <Empty title="No mixes yet">{wl.length ? <Button onClick={() => setMake(true)}>Make your first mix</Button> : <>Make a playlist used for Workout first.<br /><Button onClick={() => go('music/playlists')}>Go to playlists</Button></>}</Empty>}
    {wl.length > 0 && <div className="set mt-6"><div className="g"><b>Beat check</b><small>Finds the speed and key of each workout song. Do it once after adding songs.</small></div><Button variant="outline" disabled={an.data?.running} onClick={async () => { await act(() => post(`/api/dj/analyze?station=${sid}&playlist=${wl[0].slug}`), 'Beat check started'); an.reload() }}>{an.data?.running ? `Checking ${an.data.done} of ${an.data.total}` : 'Check beats'}</Button></div>}
    {make && <NewMix wl={wl} prof={(prof.data ?? []).filter((p) => p.enabled)} onClose={() => setMake(false)} />}{profs && <Profiles list={prof.data ?? []} onClose={() => setProfs(false)} />}</>
}
function Recipe({ id }: { id: number }) {
  const { data } = useData<J>(`/api/dj/mixes/${id}`)
  if (!data) return <Loading />
  return <div className="px-2 pb-4">{data.recipe?.length ? data.recipe.map((t: J, i: number) => <div className="set" style={{ minHeight: 0 }} key={i}><b className="g">{t.title}</b><small>{t.source_bpm ? `${Math.round(t.source_bpm)} to ${Math.round(t.effective_bpm ?? t.source_bpm)} beats a minute` : 'Speed not known'}{t.source_key ? `, ${t.source_key}` : ''}</small></div>) : <Empty title="No song list was saved for this mix" />}</div>
}
function Speed({ mode, pct, bpm, set }: { mode: string; pct: number; bpm: number; set: (v: J) => void }) {
  return <><label className="f">Speed<NativeSelect value={mode} onChange={(e) => set({ mode: e.target.value })}><option value="automatic">Match how hard it is</option><option value="original">As recorded</option><option value="boost">Faster by a percent</option><option value="target_bpm">A set number of beats</option></NativeSelect></label>
    {mode === 'boost' && <label className="f">Faster by (percent)<Input type="number" min={-50} max={100} value={pct} onChange={(e) => set({ pct: +e.target.value })} /></label>}{mode === 'target_bpm' && <label className="f">Beats a minute<Input type="number" min={60} max={220} value={bpm} onChange={(e) => set({ bpm: +e.target.value })} /></label>}</>
}
const opts = (o: Record<string, string>) => Object.entries(o).map(([k, l]) => <option key={k} value={k}>{l}</option>)
function NewMix({ wl, prof, onClose }: { wl: J[]; prof: J[]; onClose: () => void }) {
  const { sid } = useLive(), [busy, run] = useBusy()
  const [f, setF] = useState<J>({ playlist: wl[0].slug, type: 'general', level: 'moderate', len: '5', custom: 75, mode: 'automatic', pct: 50, bpm: 140, lock: true })
  const set = (v: J) => setF((o: J) => ({ ...o, ...v })), minutes = f.len === 'custom' ? +f.custom : +f.len
  return <Modal open onClose={onClose} title="New workout mix" note="It records in real time, so a 30 minute mix takes about 30 minutes."><form className="form" onSubmit={(e) => { e.preventDefault(); run(async () => {
    const ok = await act(async () => { const m = await post('/api/dj/mixes', { station: sid, workout_type: f.type, intensity: f.level, target_duration_sec: minutes * 60 }); return post(`/api/dj/mixes/${m.id}/generate`, { playlist: f.playlist, transition_sec: 8, transition_type: 'blend', tempo_mode: f.mode, tempo_boost_pct: f.mode === 'boost' ? f.pct : null, target_bpm: f.mode === 'target_bpm' ? f.bpm : null, key_lock: f.lock }) }, 'Your mix is recording')
    reload('/api/dj'); if (ok) onClose() }) }}>
    {prof.length > 0 && <label className="f w">Start from a preset<NativeSelect defaultValue="" onChange={(e) => { const p = prof.find((x) => x.id === +e.target.value); if (!p) return; const m = Math.round(p.default_duration_sec / 60); set({ type: p.workout_type, level: p.default_intensity, len: LEN.includes(m) ? String(m) : 'custom', custom: m, mode: p.tempo_mode || 'automatic', pct: p.tempo_boost_pct ?? 50, bpm: p.target_bpm ?? 140 }) }}><option value="">None</option>{prof.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</NativeSelect></label>}
    <label className="f">Playlist<NativeSelect value={f.playlist} onChange={(e) => set({ playlist: e.target.value })}>{wl.map((p) => <option key={p.slug} value={p.slug}>{p.name} ({plural(p.track_count, 'song')})</option>)}</NativeSelect></label>
    <label className="f">Workout<NativeSelect value={f.type} onChange={(e) => set({ type: e.target.value })}>{opts(TYPES)}</NativeSelect></label><label className="f">How hard<NativeSelect value={f.level} onChange={(e) => set({ level: e.target.value })}>{opts(LEVELS)}</NativeSelect></label>
    <label className="f">Length<NativeSelect value={f.len} onChange={(e) => set({ len: e.target.value })}>{LEN.map((m) => <option key={m} value={m}>{m} minutes</option>)}<option value="custom">Another length</option></NativeSelect></label>{f.len === 'custom' && <label className="f">Minutes<Input type="number" min={1} max={240} value={f.custom} onChange={(e) => set({ custom: e.target.value })} /></label>}
    <Speed mode={f.mode} pct={f.pct} bpm={f.bpm} set={set} /><label className="w flex items-center gap-2"><Checkbox checked={f.lock} onCheckedChange={(v) => set({ lock: v === true })} />Keep the pitch the same when the speed changes</label>
    <div className="ends w"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy || !(minutes > 0 && minutes <= 240)}>{busy ? 'Starting' : 'Make the mix'}</Button></div></form></Modal>
}
function Profiles({ list, onClose }: { list: J[]; onClose: () => void }) {
  const [edit, setEdit] = useState<J | null>(null), url = '/api/dj/profiles'
  if (edit) return <Profile p={edit} onClose={() => setEdit(null)} />
  const clean = ({ id: _i, created_at: _c, updated_at: _u, ...b }: J) => ({ ...b, double_time: !!b.double_time, enabled: !!b.enabled })
  return <Modal open wide onClose={onClose} title="Workout presets" note="Saved choices to start a mix from.">
    <div>{list.map((p) => <div className="set" key={p.id}><div className="g"><b>{p.name}</b><small>{[TYPES[p.workout_type], LEVELS[p.default_intensity], long(p.default_duration_sec), speed(p)].join(', ')}</small></div><div className="r"><Toggle on={!!p.enabled} label={`${p.name} on`} onChange={async (v) => { await act(() => put(`${url}/${p.id}`, { ...clean(p), enabled: v })); await reload(url) }} /><Button size="sm" variant="outline" onClick={() => setEdit(p)}>Edit</Button><Button size="sm" variant="outline" onClick={async () => { await act(() => post(url, { ...clean(p), name: `${p.name} (copy)` }), 'Copied'); reload(url) }}>Copy</Button><Button size="sm" variant="ghost" className="text-destructive" onClick={async () => { if (await ask({ title: `Delete ${p.name}?`, note: 'Mixes you already made stay.', yes: 'Delete', danger: true })) { await act(() => del(`${url}/${p.id}`), 'Preset deleted'); reload(url) } }}>Delete</Button></div></div>)}</div>
    <div className="ends"><Button variant="outline" onClick={() => setEdit({})}><Plus />New preset</Button><Button onClick={onClose}>Done</Button></div></Modal>
}
function Profile({ p, onClose }: { p: J; onClose: () => void }) {
  const [busy, run] = useBusy(), [t, setT] = useState<J>({ mode: p.tempo_mode ?? 'automatic', pct: p.tempo_boost_pct ?? 50, bpm: p.target_bpm ?? 140 }), url = '/api/dj/profiles'
  return <Modal open onClose={onClose} title={p.id ? `Edit ${p.name}` : 'New preset'}><form className="form" onSubmit={(e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.currentTarget)) as J; run(async () => {
    const body = { name: b.name, workout_type: b.type, default_intensity: b.level, default_duration_sec: +b.min * 60, transition_type: b.blend, transition_duration_sec: +b.blendsec, mastering_preset: b.master, tempo_mode: t.mode, tempo_boost_pct: t.mode === 'boost' ? t.pct : null, target_bpm: t.mode === 'target_bpm' ? t.bpm : null, enabled: p.enabled == null ? true : !!p.enabled }
    if (await act(() => (p.id ? put(`${url}/${p.id}`, body) : post(url, body)), 'Preset saved')) { await reload(url); onClose() } }) }}>
    <label className="f w">Name<Input name="name" defaultValue={p.name} required /></label><label className="f">Workout<NativeSelect name="type" defaultValue={p.workout_type}>{opts(TYPES)}</NativeSelect></label><label className="f">How hard<NativeSelect name="level" defaultValue={p.default_intensity ?? 'moderate'}>{opts(LEVELS)}</NativeSelect></label>
    <label className="f">Minutes<Input name="min" type="number" min={1} max={240} defaultValue={Math.round((p.default_duration_sec ?? 1800) / 60)} /></label><Speed mode={t.mode} pct={t.pct} bpm={t.bpm} set={(v) => setT((o: J) => ({ ...o, ...v }))} />
    <label className="f">How songs change over<NativeSelect name="blend" defaultValue={p.transition_type ?? 'blend'}>{opts({ blend: 'Blend', 'echo-out': 'Echo out', cut: 'Cut', 'filter-sweep': 'Filter sweep' })}</NativeSelect></label><label className="f">Change over (seconds)<Input name="blendsec" type="number" min={0} max={30} defaultValue={p.transition_duration_sec ?? 8} /></label>
    <label className="f">Final sound<NativeSelect name="master" defaultValue={p.mastering_preset ?? 'workout_streaming'}>{opts({ workout_streaming: 'Workout', club: 'Club', podcast: 'Podcast', broadcast: 'Broadcast' })}</NativeSelect></label>
    <div className="ends w"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Save</Button></div></form></Modal>
}
