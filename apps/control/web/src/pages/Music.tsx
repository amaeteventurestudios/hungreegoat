import { MoreHorizontal, Pause, Play, Plus, Upload, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ask, Empty, Head, Loading, Modal, Seg, Toggle } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { useStation } from '@/lib/actions'
import { act, del, patch, post, put, reload, upload, useBusy, useData, type J } from '@/lib/api'
import { long, mmss, plural, size, when } from '@/lib/format'
import { preview, useAudio } from '@/lib/listen'
import { cover, useLive } from '@/lib/live'
import { go, useRoute } from '@/lib/route'
import Mixes from './Mixes'

const LIB = (sid: string) => `/api/library?station=${sid}&per_page=5000`
const fresh = () => reload('/api/library', '/api/stations', '/api/media')

export default function Music() {
  const [, tab = 'songs', id] = useRoute()
  const t = (['songs', 'playlists', 'mixes'].includes(tab) ? tab : 'songs') as 'songs' | 'playlists' | 'mixes'
  const tabs = <Seg label="Music" value={t} onChange={(v) => go(`music/${v}`)} items={[['songs', 'Songs'], ['playlists', 'Playlists'], ['mixes', 'Workout mixes']]} />
  return <div className="page">{t === 'songs' ? <Songs tabs={tabs} open={Number(id) || 0} /> : t === 'mixes' ? <Mixes tabs={tabs} /> : id ? <Playlist key={id} id={Number(id)} /> : <Playlists tabs={tabs} />}</div>
}

const SORTS: Record<string, [string, (a: J, b: J) => number]> = {
  title: ['By name', (a, b) => a.title.localeCompare(b.title)],
  plays: ['Most played', (a, b) => b.play_count - a.play_count],
  recent: ['Played lately', (a, b) => (b.last_played ?? 0) - (a.last_played ?? 0)],
  duration: ['Longest', (a, b) => (b.duration ?? 0) - (a.duration ?? 0)],
}

function PreviewButton({ t }: { t: J }) {
  const au = useAudio(), on = au.mode === 'song' && au.id === t.id
  return <Button size="icon-sm" variant={on ? 'default' : 'ghost'} aria-label={on ? `Stop ${t.title}` : `Hear ${t.title}`} onClick={() => preview(t.id)}>{on ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}</Button>
}

function Songs({ tabs, open }: { tabs: J; open: number }) {
  const { sid } = useLive(), a = useStation()
  const { data, error } = useData<J>(LIB(sid))
  const scan = useData<J>('/api/library/rescan', 15000)
  const [find, setFind] = useState(''), [sort, setSort] = useState('title')
  const [up, setUp] = useState(false), [covers, setCovers] = useState(false)
  const [pick, setPick] = useState<Set<number> | null>(null)
  const [busy, run] = useBusy()
  const list = useMemo(() => { const f = find.trim().toLowerCase(); return ((data?.tracks ?? []) as J[]).filter((t) => !f || `${t.title} ${t.artist} ${t.album} ${t.filename}`.toLowerCase().includes(f)).sort(SORTS[sort][1]) }, [data, find, sort])
  if (!data) return <><Head title="Music">{tabs}</Head><Loading error={error} /></>
  const editing = open ? data.tracks.find((t: J) => t.id === open) : null
  const flip = (id: number) => setPick((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n })
  const each = (job: (id: number) => Promise<J>, say: (n: number) => string) => run(async () => {
    let n = 0
    for (const id of pick ?? []) try { await job(id); n++ } catch { /* counted by its absence */ }
    toast(say(n)); setPick(null); await fresh()
  })
  return (
    <>
      <Head title="Music" right={<>
        <Input type="search" className="w-60" placeholder={`Search ${plural(data.total, 'song')}`} aria-label="Search songs" value={find} onChange={(e) => setFind(e.target.value)} />
        <NativeSelect aria-label="Order" value={sort} onChange={(e) => setSort(e.target.value)}>{Object.entries(SORTS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</NativeSelect>
        <Button onClick={() => setUp(true)}><Upload />Upload songs</Button>
        <DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline" size="icon" aria-label="More"><MoreHorizontal /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => setPick(new Set())}>Choose several songs</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setCovers(true)}>Upload covers</DropdownMenuItem>
            <DropdownMenuItem disabled={scan.data?.running} onSelect={async () => { await act(() => post('/api/library/rescan'), 'Checking the music drive for new songs'); scan.reload() }}>{scan.data?.running ? 'Checking the music drive' : 'Check the drive for new songs'}</DropdownMenuItem>
          </DropdownMenuContent></DropdownMenu></>}>{tabs}</Head>
      {pick && <div className="bulk"><b>{pick.size} chosen</b>
        <Button size="sm" variant="outline" onClick={() => setPick(new Set(pick.size === list.length ? [] : list.map((t) => t.id)))}>{pick.size === list.length ? 'Choose none' : 'Choose all'}</Button>
        <Button size="sm" variant="outline" disabled={!pick.size || busy} onClick={() => each((id) => post(`${a.p}/queue`, { track_id: id }), (n) => `${plural(n, 'song')} lined up`)}>Line up</Button>
        <AddTo ids={[...pick]} onDone={() => setPick(null)} />
        <Button size="sm" variant="outline" disabled={!pick.size || busy} onClick={() => each((id) => patch(`/api/library/${id}`, { enabled: true }), (n) => `${plural(n, 'song')} turned on`)}>Turn on</Button>
        <Button size="sm" variant="outline" disabled={!pick.size || busy} onClick={() => each((id) => patch(`/api/library/${id}`, { enabled: false }), (n) => `${plural(n, 'song')} turned off`)}>Turn off</Button>
        <Button size="sm" variant="outline" disabled={!pick.size || busy} onClick={() => each(async (id) => { const r = await post(`/api/library/${id}/artwork/auto`); if (r.artwork_source === 'default') throw new Error() }, (n) => `${plural(n, 'cover')} found`)}>Find covers</Button>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setPick(null)}>Done</Button></div>}
      <div className="rows">
        {list.map((t) => (
          <div className={`song${t.enabled ? '' : ' off'}${pick ? ' pick' : ''}`} key={t.id}>
            {pick ? <Checkbox aria-label={`Choose ${t.title}`} checked={pick.has(t.id)} onCheckedChange={() => flip(t.id)} /> : <span className="wideonly" />}
            <img src={`${cover(t.id)}&v=${t.artwork_source}`} alt="" loading="lazy" />
            <div className="min-w-0"><b className="cut block">{t.title}</b>{!t.enabled && <small className="soft">Off, won’t play</small>}</div>
            <span className="soft cut al">{t.album || t.artist}</span><span className="soft num du">{mmss(t.duration)}</span>
            <span className="acts"><span className="wideonly"><PreviewButton t={t} /></span>
              <Button size="sm" variant="outline" onClick={() => a.queue(t.id, true, t.title)}>Play next</Button>
              <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label={`More for ${t.title}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={() => preview(t.id)}>Hear it</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => a.queue(t.id, false, t.title)}>Add to the end of my picks</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => go(`music/songs/${t.id}`)}>Edit</DropdownMenuItem>
                  <DropdownMenuItem onSelect={async () => { await act(() => patch(`/api/library/${t.id}`, { enabled: !t.enabled }), t.enabled ? `${t.title} won’t play` : `${t.title} can play`); fresh() }}>{t.enabled ? 'Turn off' : 'Turn on'}</DropdownMenuItem>
                </DropdownMenuContent></DropdownMenu></span>
          </div>))}
      </div>
      {!list.length && (find ? <Empty title="No song matches that">Try part of the title.</Empty> : <Empty title="No songs yet"><Button onClick={() => setUp(true)}>Upload songs</Button></Empty>)}
      {editing && <EditSong key={editing.id} t={editing} onClose={() => go('music/songs')} />}
      <UploadSongs open={up} onClose={() => setUp(false)} /><UploadCovers open={covers} onClose={() => setCovers(false)} />
    </>
  )
}

function AddTo({ ids, onDone }: { ids: number[]; onDone: () => void }) {
  const { sid } = useLive(), { data } = useData<J[]>(`/api/stations/${sid}/playlists`)
  return <DropdownMenu><DropdownMenuTrigger asChild><Button size="sm" variant="outline" disabled={!ids.length}>Add to playlist</Button></DropdownMenuTrigger>
    <DropdownMenuContent>{(data ?? []).filter((p) => p.slug !== 'all').map((p) => <DropdownMenuItem key={p.id} onSelect={async () => { if (await act(() => post(`/api/stations/${sid}/playlists/${p.id}/tracks`, { track_ids: ids }), `Added to ${p.name}`)) { onDone(); fresh() } }}>{p.name}</DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>
}

function EditSong({ t, onClose }: { t: J; onClose: () => void }) {
  const [busy, run] = useBusy()
  const [v, setV] = useState(0)
  const art = (fn: () => Promise<J>, done: string) => run(async () => { if (await act(fn, done)) { setV(Date.now()); await fresh() } })
  return (
    <Modal open onClose={onClose} title={`Edit ${t.title}`}>
      <div className="flex gap-4 max-sm:flex-col max-sm:items-center">
        <img className="size-36 rounded-md object-cover" src={`${cover(t.id, 520)}&v=${t.artwork_source}${v}`} alt="" />
        <div className="grid content-start gap-2">
          <Button variant="outline" disabled={busy} asChild><label className="cursor-pointer"><Upload />Upload a cover<input type="file" hidden accept="image/jpeg,image/png,image/webp" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) art(() => upload(`/api/library/${t.id}/artwork`, f, {}, () => {}), 'Cover changed') }} /></label></Button>
          <Button variant="outline" disabled={busy} onClick={() => art(async () => { const r = await post(`/api/library/${t.id}/artwork/auto`); if (r.artwork_source === 'default') throw new Error('No matching cover found on the drive.'); return r }, 'Cover found')}>Find its cover</Button>
          <Button variant="outline" disabled={busy} onClick={() => art(() => post(`/api/library/${t.id}/artwork/default`), 'Using the goat cover')}>Use the goat cover</Button>
        </div>
      </div>
      <form className="form" onSubmit={(e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.currentTarget)); run(async () => { if (await act(() => patch(`/api/library/${t.id}`, b), 'Saved')) { await fresh(); onClose() } }) }}>
        <label className="f">Title<Input name="title" defaultValue={t.title} required /></label><label className="f">Artist<Input name="artist" defaultValue={t.artist} /></label>
        <label className="f">Album or tagline<Input name="album" defaultValue={t.album ?? ''} /></label><label className="f">Style<Input name="genre" defaultValue={t.genre ?? ''} /></label>
        <p className="w soft text-[13px]">{t.filename}. {mmss(t.duration)}, {size(t.size)}. Played {plural(t.play_count, 'time')}{t.last_played ? `, last on ${when(t.last_played)}` : ''}.</p>
        <div className="ends w"><Button type="button" variant="outline" className="l text-destructive" disabled={busy} onClick={async () => { if (await ask({ title: `Remove ${t.title}?`, note: 'It leaves your music. The file moves to a trash folder on the drive, so it can be brought back.', yes: 'Remove', danger: true })) if (await act(() => del(`/api/library/${t.id}`), 'Song removed')) { fresh(); onClose() } }}>Remove</Button>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Save</Button></div>
      </form>
    </Modal>
  )
}

export function Drop({ accept, onFiles, children, label }: { accept: string; onFiles: (f: File[]) => void; children?: J; label: string }) {
  const [over, setOver] = useState(false)
  return <div className={`drop${over ? ' over' : ''}`} onDragOver={(e) => { e.preventDefault(); setOver(true) }} onDragLeave={() => setOver(false)} onDrop={(e) => { e.preventDefault(); setOver(false); onFiles([...e.dataTransfer.files]) }}>
    <Button variant="outline" asChild><label className="cursor-pointer"><Plus />{label}<input type="file" hidden multiple accept={accept} onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ''; onFiles(f) }} /></label></Button>
    <p className="soft wideonly">or drop them here</p>{children}</div>
}

/* Uploads keep going if the window is closed. */
type Up = { key: number; name: string; file: File; pct: number; say: string; bad?: boolean; done?: boolean }
const ups: Up[] = []; let running = false; let paint = () => {}
const SAY: Record<string, string> = { accepted: 'Added', duplicate: 'You already have this one', unsupported: 'Not a sound file we can use', unreadable: 'The file is damaged' }
async function runUps(sid: string) {
  if (running) return
  running = true
  for (let u; (u = ups.find((x) => !x.done)); ) {
    const it = u
    try { const r = await upload('/api/library/upload', it.file, { station: sid }, (p) => { it.pct = p; it.say = p < 100 ? `${p}%` : 'Checking'; paint() }); it.say = SAY[r.status] ?? 'Could not add it'; it.bad = r.status !== 'accepted' && r.status !== 'duplicate'; if (r.track) it.name = r.track.title }
    catch (e) { it.say = (e as Error).message; it.bad = true }
    it.done = true; paint()
  }
  running = false; toast(`${plural(ups.filter((u) => u.say === 'Added').length, 'song')} added`); fresh(); paint()
}
function UploadSongs({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { sid } = useLive(), [, bump] = useState(0)
  paint = () => bump((n) => n + 1)
  const add = (fs: File[]) => { for (const f of fs) ups.push({ key: Math.random(), name: f.name, file: f, pct: 0, say: 'Waiting' }); paint(); runUps(sid) }
  return <Modal open={open} onClose={() => { if (!running) ups.length = 0; onClose() }} title="Upload songs" note="WAV, MP3, FLAC, M4A, AAC, OGG or OPUS. File names are tidied into titles for you.">
    <Drop label="Choose songs" accept=".wav,.mp3,.flac,.m4a,.aac,.ogg,.opus,audio/*" onFiles={add} />
    <div>{ups.map((u) => <div className="set" key={u.key} style={{ minHeight: 0 }}><div className="g"><b className="cut">{u.name}</b>{!u.done && <div className="thin"><i style={{ transform: `scaleX(${u.pct / 100})` }} /></div>}</div><span className={u.bad ? 'bad' : 'soft'}>{u.say}</span></div>)}</div>
    <div className="ends"><Button onClick={() => { if (!running) ups.length = 0; onClose() }}>{running ? 'Keep going in the background' : 'Done'}</Button></div>
  </Modal>
}
function UploadCovers({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { sid } = useLive(), [rows, setRows] = useState<[string, string, boolean][]>([])
  return <Modal open={open} onClose={() => { setRows([]); onClose() }} title="Upload covers" note="Name each picture like its song, for example Gokwa.jpg. Small differences in spelling are fine.">
    <Drop label="Choose pictures" accept="image/jpeg,image/png,image/webp" onFiles={async (fs) => { for (const f of fs) { let r: [string, string, boolean]; try { const x = await upload('/api/artwork/bulk', f, { station: sid }, () => {}); const n = x.matched_tracks?.length ?? 0; r = [f.name, n ? `On ${plural(n, 'song')}` : 'No song has that name', !n] } catch (e) { r = [f.name, (e as Error).message, true] } setRows((o) => [...o, r]) } fresh() }} />
    <div>{rows.map(([n, s, b], i) => <div className="set" key={i} style={{ minHeight: 0 }}><b className="g cut">{n}</b><span className={b ? 'bad' : 'soft'}>{s}</span></div>)}</div>
    <div className="ends"><Button onClick={() => { setRows([]); onClose() }}>Done</Button></div></Modal>
}

/* ---- playlists ---- */
const KIND: Record<string, string> = { music: 'Music', fallback: 'Backup music', jingles: 'Jingles', station_ids: 'Station IDs', workout: 'Workout' }
const CORE = ['all', 'fallback', 'jingles', 'station-ids']
function Quad({ ids }: { ids: number[] }) { return <span className="quad">{ids.map((i) => <img key={i} src={cover(i)} alt="" loading="lazy" />)}</span> }

function Playlists({ tabs }: { tabs: J }) {
  const { sid } = useLive(), { data, error } = useData<J[]>(`/api/stations/${sid}/playlists`)
  const [make, setMake] = useState(false)
  return <><Head title="Music" right={<Button onClick={() => setMake(true)}><Plus />New playlist</Button>}>{tabs}</Head>
    {!data ? <Loading error={error} /> : <div className="rows">{data.map((p) => <button className="pl" key={p.id} onClick={() => go(`music/playlists/${p.id}`)}><Quad ids={p.covers} /><div className="min-w-0"><b>{p.name}</b><div className="soft">{plural(p.track_count, 'song')}{p.duration ? `, ${long(p.duration)}` : ''}{p.enabled ? '' : '. Off'}</div></div><span className="soft">{KIND[p.kind]}</span></button>)}</div>}
    {make && <EditPlaylist onClose={() => setMake(false)} />}</>
}
function EditPlaylist({ p, onClose }: { p?: J; onClose: () => void }) {
  const { sid } = useLive(), [busy, run] = useBusy(), [on, setOn] = useState(p ? !!p.enabled : true), url = `/api/stations/${sid}/playlists`
  return <Modal open onClose={onClose} title={p ? `Edit ${p.name}` : 'New playlist'}><form className="form" onSubmit={(e) => { e.preventDefault(); const b = { kind: p?.kind, ...Object.fromEntries(new FormData(e.currentTarget)), enabled: on }; run(async () => { if (await act(() => (p ? put(`${url}/${p.id}`, b) : post(url, b)), 'Playlist saved')) { await fresh(); onClose() } }) }}>
    <label className="f w">Name<Input name="name" defaultValue={p?.name} required maxLength={80} autoFocus /></label><label className="f w">Description<Input name="description" defaultValue={p?.description} maxLength={300} /></label>
    {!p && <label className="f">Used for<NativeSelect name="kind" className="w-full">{Object.entries(KIND).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</NativeSelect></label>}
    <label className="f">Order<NativeSelect name="mode" defaultValue={p?.mode ?? 'shuffle'}><option value="shuffle">Shuffled</option><option value="sequential">Top to bottom</option><option value="weighted">Favor songs not heard lately</option></NativeSelect></label>
    <label className="flex items-center gap-3"><Toggle on={on} onChange={setOn} label="On" />On</label>
    <div className="ends w"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Save</Button></div></form></Modal>
}
function Playlist({ id }: { id: number }) {
  const { sid } = useLive(), a = useStation(), url = `/api/stations/${sid}/playlists`
  const { data: all } = useData<J[]>(url), { data: tracks, error } = useData<J[]>(`${url}/${id}/tracks`)
  const [edit, setEdit] = useState(false), [add, setAdd] = useState(false), [find, setFind] = useState('')
  const p = all?.find((x) => x.id === id)
  if (!p || !tracks) return <Loading error={all && !p ? 'That playlist is gone.' : error} />
  const f = find.trim().toLowerCase(), list = tracks.filter((t) => !f || `${t.title} ${t.album}`.toLowerCase().includes(f)), auto = p.slug === 'all'
  return <><Button variant="ghost" className="mb-3 -ml-3 max-sm:hidden" onClick={() => go('music/playlists')}>All playlists</Button>
    <Head title={p.name} right={<><Input type="search" className="w-52" placeholder="Search this playlist" aria-label="Search this playlist" value={find} onChange={(e) => setFind(e.target.value)} />
      {!auto && <Button onClick={() => setAdd(true)}><Plus />Add songs</Button>}{p.kind === 'workout' && <Button variant="outline" onClick={() => go('music/mixes')}>Make a mix</Button>}
      <Button variant="outline" onClick={() => setEdit(true)}>Edit</Button>
      {!CORE.includes(p.slug) && <Button variant="outline" className="text-destructive" onClick={async () => { if (await ask({ title: `Delete ${p.name}?`, note: 'The songs stay in your music.', yes: 'Delete', danger: true })) if (await act(() => del(`${url}/${id}`), 'Playlist deleted')) { go('music/playlists'); fresh() } }}>Delete</Button>}</>}>
      <span className="soft">{plural(tracks.length, 'song')}</span></Head>
    {(p.description || auto) && <p className="soft lead">{[p.description.replace(/([^.!?])$/, '$1.'), auto && 'New songs join it by themselves.'].filter(Boolean).join(' ')}</p>}
    <div className="rows">{list.map((t) => <div className={`song${t.enabled ? '' : ' off'}`} key={t.id}><span className="wideonly" /><img src={cover(t.id)} alt="" loading="lazy" /><b className="cut">{t.title}</b><span className="soft cut al">{t.album || t.artist}</span><span className="soft num du">{mmss(t.duration)}</span>
      <span className="acts"><span className="wideonly"><PreviewButton t={t} /></span><Button size="sm" variant="outline" onClick={() => a.queue(t.id, true, t.title)}>Play next</Button>{!auto && <Button size="icon-sm" variant="ghost" aria-label={`Take ${t.title} out`} onClick={async () => { await act(() => del(`${url}/${id}/tracks/${t.id}`), `${t.title} is out of ${p.name}`); fresh() }}><X /></Button>}</span></div>)}</div>
    {!list.length && <Empty title={find ? 'No song matches that' : 'This playlist is empty'}>{!find && !auto && <Button onClick={() => setAdd(true)}>Add songs</Button>}</Empty>}
    {edit && <EditPlaylist p={p} onClose={() => setEdit(false)} />}{add && <AddSongs p={p} have={new Set(tracks.map((t) => t.id))} all={all!} onClose={() => setAdd(false)} />}</>
}
function AddSongs({ p, have, all, onClose }: { p: J; have: Set<number>; all: J[]; onClose: () => void }) {
  const { sid } = useLive(), [from, setFrom] = useState(''), [find, setFind] = useState(''), [pick, setPick] = useState(new Set<number>()), [busy, run] = useBusy()
  const lib = useData<J>(LIB(sid)), src = useData<J[]>(from ? `/api/stations/${sid}/playlists/${from}/tracks` : null)
  const rows = ((from ? src.data : lib.data?.tracks) ?? []) as J[], f = find.trim().toLowerCase()
  const list = rows.filter((t) => !f || `${t.title} ${t.artist} ${t.album} ${t.dj_key ?? ''} ${t.dj_bpm ? Math.round(t.dj_bpm) : ''}`.toLowerCase().includes(f)), free = list.filter((t) => !have.has(t.id))
  return <Modal open wide onClose={onClose} title={`Add songs to ${p.name}`}>
    <div className="flex flex-wrap gap-2"><Input type="search" className="min-w-0 flex-1" placeholder="Search by name, speed or key" aria-label="Search" value={find} onChange={(e) => setFind(e.target.value)} />
      <NativeSelect aria-label="Take songs from" value={from} onChange={(e) => setFrom(e.target.value)}><option value="">From all your songs</option>{all.filter((x) => x.id !== p.id && x.track_count).map((x) => <option key={x.id} value={x.id}>From {x.name}</option>)}</NativeSelect>
      <Button variant="outline" disabled={!free.length} onClick={() => setPick(new Set(free.every((t) => pick.has(t.id)) ? [] : [...pick, ...free.map((t) => t.id)]))}>{free.length && free.every((t) => pick.has(t.id)) ? 'Choose none' : 'Choose all'}</Button></div>
    <div className="max-h-[48dvh] overflow-auto">{list.map((t) => { const in_ = have.has(t.id); return <label className={`row${in_ ? ' opacity-50' : ' cursor-pointer'}`} key={t.id}><Checkbox disabled={in_} checked={in_ || pick.has(t.id)} onCheckedChange={() => setPick((o) => { const n = new Set(o); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n })} /><img src={cover(t.id)} alt="" loading="lazy" /><span className="g"><b className="cut">{t.title}</b><small>{in_ ? 'Already in it' : t.dj_bpm ? `${Math.round(t.dj_bpm)} beats a minute${t.dj_key ? `, ${t.dj_key}` : ''}` : t.album || t.artist}</small></span><span className="soft num">{mmss(t.duration)}</span></label> })}
      {!list.length && <Empty title={rows.length ? 'No song matches that' : 'Loading'} />}</div>
    <div className="ends"><Button variant="outline" onClick={onClose}>Cancel</Button><Button disabled={!pick.size || busy} onClick={() => run(async () => { if (await act(() => post(`/api/stations/${sid}/playlists/${p.id}/tracks`, { track_ids: [...pick] }), `${plural(pick.size, 'song')} added`)) { await fresh(); onClose() } })}>{pick.size ? `Add ${plural(pick.size, 'song')}` : 'Add songs'}</Button></div></Modal>
}
