import { ChevronDown, ChevronUp, MoreHorizontal, Play, Upload } from 'lucide-react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ask, Empty, Head, Loading, Modal, Seg, SetRow, Status, Toggle } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { Slider } from '@/components/ui/slider'
import { act, del, post, put, upload, useBusy, type J } from '@/lib/api'
import { plural } from '@/lib/format'
import { streamState, useLive } from '@/lib/live'
import { go, useRoute } from '@/lib/route'
import { canYT, discard, freshVisuals, saveVisual, send, sort, useVisuals, type Item } from '@/lib/visuals'
import { Drop } from './Music'
import { StreamButtons, StreamTag, thumb } from './OnAir'

type V = ReturnType<typeof useVisuals>
const Pic = ({ v }: { v: J }) => (v?.thumbnail ? <img src={thumb(v.thumbnail)} alt="" loading="lazy" /> : <span className="blank">No picture</span>)
const Screen = memo(({ v, controls }: { v: J; controls?: boolean }) => v.video && !v.video_missing ? <video key={v.video} className="mv" src={v.video} poster={thumb(v.thumbnail)} muted loop playsInline autoPlay controls={controls} /> : <img className="mv" src={thumb(v.image ?? v.thumbnail, 720)} alt="" />)

export default function Visuals() {
  const [, tab = 'all', open] = useRoute(), t = (['all', 'youtube', 'website'].includes(tab) ? tab : 'all') as 'all' | 'youtube' | 'website'
  const x = useVisuals(), { s } = useLive(), [up, setUp] = useState(false)
  if (!x.ready) return <div className="page"><Head title="Visuals" /><Loading error={x.error} /></div>
  const web = x.list.filter((v) => v.enabled), on = streamState(s).on, now = x.now && (x.byId.get(x.now.id) ?? x.now)
  const at = now ? x.order.indexOf(now.id) : -1, next = x.byId.get(x.order[(at + 1) % (x.order.length || 1)]), shuffled = x.set?.order === 'shuffle', v = open ? x.byId.get(open) : null
  const say = !on ? 'Start the stream to put your visuals back on YouTube.' : !now ? 'YouTube is showing the original goat loop because no video is set.' : !x.each ? 'Stays behind every song until you change it.' : `Behind “${s.now_playing.title ?? 'this song'}” now. ${shuffled ? 'Next song brings another one at random.' : next && next.id !== now.id ? `Next song brings ${next.name}.` : ''}`
  return (
    <div className="page">
      <Head title="Visuals" right={<Button onClick={() => setUp(true)}><Upload />Upload videos</Button>}><Seg label="Visuals" value={t} onChange={(k) => go(`visuals/${k}`)} items={[['all', `All ${x.list.length}`], ['youtube', `YouTube ${x.order.length}`], ['website', `Website ${web.length}`]]} /></Head>
      <section className="ytnow">{now ? <Screen v={now} /> : <img className="mv" src="/brand/og.png" alt="" />}<div className="yi min-w-0"><StreamTag /><h2>{now?.name ?? 'The original goat loop'}</h2><p className="soft">{say}</p></div>
        <div className="yc"><Seg label="How YouTube uses your visuals" value={x.each ? 'each' : 'one'} onChange={(m) => { if (m === 'each') x.mode(true); else { const one = now && canYT(now) ? now.id : x.order[0]; one ? x.mode(false, one) : toast.error('Put a video on YouTube first.') } }} items={[['each', 'New one each song'], ['one', 'Stay on one']]} /><div className="yb"><StreamButtons /></div></div></section>
      {t === 'youtube' ? <YouTubeOrder x={x} now={now?.id} live={on} /> : t === 'website' ? <><p className="soft lead">Listeners can pick any of these on your website player, in this order. The one shown first is what a new listener sees.</p><Order ids={web.map((w) => w.id)} x={x} save={x.reorderWeb} side={(w) => (w.default ? <Status tone="ok">Shown first</Status> : null)} act={(w) => (w.default ? null : <Button size="sm" variant="outline" onClick={async () => { await act(() => post(`/api/skins/${w.id}/default`), `${w.name} shows first`); freshVisuals() }}>Show first</Button>)} off={(w) => act(() => x.website(w, false), 'Off the website. It stays in All.')} /></>
        : <><p className="soft lead">Press a picture to watch it. The two switches decide where it shows.</p><div className="cards">{x.list.map((w) => <div className="pic" key={w.id}>
          <button className="pv" onClick={() => go(`visuals/all/${w.id}`)} aria-label={`Open ${w.name}`}><Pic v={w} />{w.video && !w.video_missing && <span className="pp"><Play fill="currentColor" /></span>}{w.video_missing ? <span className="tag warn">Video is missing</span> : now?.id === w.id && on ? <span className="tag">On YouTube now</span> : null}</button>
          <b className="cut nm">{w.name}</b><Switches v={w} x={x} /></div>)}</div>{!x.list.length && <Empty title="No visuals yet"><Button onClick={() => setUp(true)}>Upload videos</Button></Empty>}</>}
      {v && <Edit key={v.id} v={v} x={x} onClose={() => go(`visuals/${t}`)} />}<Uploads open={up} onClose={() => setUp(false)} x={x} />
    </div>
  )
}

const whyNot = (v: J) => (v.video_missing ? 'The video file is missing. Upload it again.' : 'YouTube needs a video, not a still picture.')
function Switches({ v, x }: { v: J; x: V }) {
  const yt = x.order.includes(v.id)
  return <div className="two"><label title={canYT(v) ? undefined : whyNot(v)}><span>YouTube</span><Toggle on={yt} disabled={!canYT(v)} label={`${v.name} on YouTube`} onChange={(on) => act(() => x.youtube(v, on))} /></label><label><span>Website</span><Toggle on={v.enabled} label={`${v.name} on the website`} onChange={(on) => act(() => x.website(v, on))} /></label></div>
}

function Order({ ids, x, save, side, act: extra, off }: { ids: string[]; x: V; save: (ids: string[]) => Promise<void>; side: (v: J) => J; act?: (v: J) => J; off: (v: J) => Promise<J> }) {
  const [from, setFrom] = useState<number | null>(null), [over, setOver] = useState<number | null>(null)
  const move = (a: number, b: number) => { if (b < 0 || b >= ids.length || a === b) return; const o = [...ids]; o.splice(b, 0, ...o.splice(a, 1)); save(o) }
  return <div className="rows" role="list">{ids.map((id, i) => { const v = x.byId.get(id); if (!v) return null; return (
    <div className={`oi${from === i ? ' lift' : ''}${over === i && from !== i ? ' over' : ''}`} role="listitem" key={id} draggable onDragStart={(e) => { setFrom(i); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', id) }} onDragOver={(e) => { if (from === null) return; e.preventDefault(); if (over !== i) setOver(i) }} onDrop={(e) => { e.preventDefault(); if (from !== null) move(from, i) }} onDragEnd={() => { setFrom(null); setOver(null) }}>
      <span className="soft num">{i + 1}</span><Pic v={v} /><b className="cut">{v.name}</b>{side(v)}
      <span className="oa"><Button size="icon-sm" variant="outline" disabled={i === 0} aria-label={`Move ${v.name} up`} onClick={() => move(i, i - 1)}><ChevronUp /></Button><Button size="icon-sm" variant="outline" disabled={i === ids.length - 1} aria-label={`Move ${v.name} down`} onClick={() => move(i, i + 1)}><ChevronDown /></Button>{extra?.(v)}<Button size="sm" variant="outline" onClick={() => off(v)}>Take off</Button></span></div>) })}</div>
}

function YouTubeOrder({ x, now, live }: { x: V; now?: string; live: boolean }) {
  const [name, setName] = useState<null | 'new' | 'edit'>(null), sets: J[] = x.bc.collections, set = x.set, url = '/api/broadcast/collections'
  const saveSet = (b: J, done: string) => act(async () => { await put(`${url}/${set.id}`, { name: set.name, order: set.order, video_ids: set.video_ids, ...b }); await freshVisuals() }, done)
  return <>
    <div className="lead flex flex-wrap items-center gap-3 max-sm:justify-center"><p className="soft flex-1 basis-80">{!x.each ? 'YouTube is staying on one visual. Switch to “New one each song” to use this list.' : set?.order === 'shuffle' ? 'YouTube picks one at random from this list for each song.' : 'YouTube plays these from top to bottom, one per song, then starts over. Drag, or use the arrows, to change the order.'}</p>
      {sets.length > 1 && <NativeSelect aria-label="List in use" value={set?.id} onChange={async (e) => { await act(() => post('/api/broadcast/mode', { mode: x.bc.mode, active_collection: e.target.value }), 'List changed'); freshVisuals() }}>{sets.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</NativeSelect>}
      {set && <Seg label="Order" value={set.order} onChange={(o) => saveSet({ order: o }, o === 'shuffle' ? 'Random order' : 'In order')} items={[['sequential', 'In order'], ['shuffle', 'Random']]} />}
      <DropdownMenu><DropdownMenuTrigger asChild><Button size="icon" variant="outline" aria-label="Lists"><MoreHorizontal /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => setName('new')}>New list</DropdownMenuItem>{set && <DropdownMenuItem onSelect={() => setName('edit')}>Rename this list</DropdownMenuItem>}{sets.length > 1 && <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" onSelect={async () => { if (await ask({ title: `Delete the list ${set.name}?`, note: 'The videos stay. Only the list goes.', yes: 'Delete', danger: true })) { await act(async () => { const other = sets.find((c) => c.id !== set.id)!; await post('/api/broadcast/mode', { mode: x.bc.mode, active_collection: other.id }); await del(`${url}/${set.id}`) }, 'List deleted'); freshVisuals() } }}>Delete this list</DropdownMenuItem></>}</DropdownMenuContent></DropdownMenu></div>
    {x.order.length ? <Order ids={x.order} x={x} save={x.reorder} side={(v) => (v.id === now && live ? <Status tone="ok">On now</Status> : null)} off={async (v) => { if (x.order.length === 1) return toast.error('YouTube needs at least one video.'); await act(() => x.youtube(v, false), 'Off YouTube. It stays in All.') }} /> : <Empty title="No videos on this list">Turn on YouTube under any video in All.<br /><Button onClick={() => go('visuals/all')}>Open All</Button></Empty>}
    <Modal open={!!name} onClose={() => setName(null)} title={name === 'new' ? 'New list' : 'Rename the list'} note={name === 'new' ? 'A list is a set of videos for YouTube, like Christmas or Rainy nights. You can switch between lists.' : undefined}><form className="form" onSubmit={async (e) => { e.preventDefault(); const n = String(new FormData(e.currentTarget).get('name')).trim(); if (!n) return; if (name === 'edit') await saveSet({ name: n }, 'Renamed'); else await act(async () => { const c = await post(url, { name: n, video_ids: [] }); await post('/api/broadcast/mode', { mode: x.bc.mode, active_collection: c.id }); await freshVisuals() }, 'New list in use. Turn on YouTube under the videos you want.'); setName(null) }}><label className="f w">Name<Input name="name" defaultValue={name === 'edit' ? set?.name : ''} required autoFocus /></label><div className="ends w"><Button type="button" variant="outline" onClick={() => setName(null)}>Cancel</Button><Button>Save</Button></div></form></Modal>
  </>
}

const SOUNDS: [string, string][] = Object.entries({ cityTraffic: 'City traffic', cityRain: 'City rain', fireplace: 'Fireplace', campfire: 'Campfire', snow: 'Snow', summerStorm: 'Summer storm', fan: 'Fan', forestNight: 'Forest at night', waves: 'Waves', ocean: 'Ocean', wind: 'Wind', people: 'People', river: 'River', rainForest: 'Rainforest', birds: 'Birds' })
const TIMES: [string, string][] = [['dawn', 'Dawn'], ['afternoon', 'Afternoon'], ['dusk', 'Dusk'], ['night', 'Night']]
function FileButton({ label, accept, onFile, disabled, size }: { label: string; accept: string; onFile: (f: File) => void; disabled?: boolean; size?: 'sm' }) {
  const ref = useRef<HTMLInputElement>(null)
  return <><Button type="button" size={size} variant="outline" disabled={disabled} onClick={() => ref.current?.click()}>{label}</Button><input ref={ref} type="file" hidden accept={accept} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f) }} /></>
}

function Edit({ v, x, onClose }: { v: J; x: V; onClose: () => void }) {
  const [name, setName] = useState(v.name), [desc, setDesc] = useState(v.description), [accent, setAccent] = useState(v.accent ?? '#f2c14e'), [amb, setAmb] = useState<Record<string, number>>(v.ambience ?? {}), [say, setSay] = useState(''), [busy, run] = useBusy()
  const at = x.order.indexOf(v.id), dirty = name !== v.name || desc !== v.description || accent !== (v.accent ?? '#f2c14e') || JSON.stringify(amb) !== JSON.stringify(v.ambience ?? {})
  const sendFile = (kind: string, f: File, q = '') => run(async () => { await act(() => upload(`/api/skins/${v.id}/asset/${kind}${q}`, f, {}, (p) => setSay(p < 100 ? `Sending ${p}%` : 'Checking'), true), 'Done'); setSay(''); await freshVisuals() })
  return (
    <Modal open wide onClose={async () => { if (!dirty || (await ask({ title: 'Close without saving?', note: 'Your changes to this visual are lost.', yes: 'Close', danger: true }))) onClose() }} title={v.name}>
      <Screen v={v} controls />{v.video_missing && <p className="bad">The video file for this one is missing from the station, so it can’t play. Upload it again with Replace video.</p>}{say && <p role="status">{say}</p>}
      <div><SetRow title="YouTube" note={!canYT(v) ? whyNot(v) : at >= 0 ? `Number ${at + 1} in the order` : 'Not in the order'}><Toggle on={at >= 0} disabled={!canYT(v)} label="YouTube" onChange={(on) => act(() => x.youtube(v, on))} /></SetRow><SetRow title="Website player" note={v.enabled ? (v.default ? 'Shown first' : 'Listeners can pick it') : 'Hidden from listeners'}><Toggle on={v.enabled} label="Website player" onChange={(on) => act(() => x.website(v, on))} /></SetRow></div>
      <div className="flex flex-wrap gap-2 max-sm:justify-center">
        <Button variant="outline" disabled={!canYT(v) || busy} onClick={() => run(async () => { if (!v.broadcast_eligible) await act(() => saveVisual(v, { broadcast_eligible: true })); await x.mode(false, v.id); await freshVisuals() })}>Keep only this on YouTube</Button>
        <Button variant="outline" disabled={v.default || busy} onClick={() => run(async () => { await act(async () => { if (!v.enabled) await saveVisual(v, { enabled: true }); return post(`/api/skins/${v.id}/default`) }, `${v.name} shows first`); await freshVisuals() })}>Show first on website</Button>
        <FileButton label="Replace video" accept="video/mp4,video/webm" disabled={busy} onFile={(f) => sendFile('video', f)} /><FileButton label="Change picture" accept="image/jpeg,image/png,image/webp" disabled={busy} onFile={(f) => sendFile('thumbnail', f)} />
        {v.video && !v.video_missing && <Button variant="outline" disabled={busy} onClick={() => run(async () => { await act(() => post(`/api/skins/${v.id}/thumbnail/generate?source=${encodeURIComponent(v.video.split('/').pop())}`), 'Picture taken from the video'); await freshVisuals() })}>Use a frame as the picture</Button>}
      </div>
      <form className="form" onSubmit={(e) => { e.preventDefault(); run(async () => { if (await act(() => saveVisual(v, { name: name.trim(), description: desc, accent, ambience: amb }), 'Saved')) { await freshVisuals(); onClose() } }) }}>
        <label className="f">Name<Input value={name} required onChange={(e) => setName(e.target.value)} /></label><label className="f">Description<Input value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
        <details className="more w"><summary>Website extras: color, sounds, time of day</summary><div className="grid gap-4 pt-4">
          <label className="flex items-center gap-3">Color<input type="color" className="h-9 w-14" value={accent} onChange={(e) => setAccent(e.target.value)} /></label>
          <div className="grid gap-3"><span className="font-medium">Background sounds listeners hear</span>{Object.entries(amb).map(([k, n]) => { const l = SOUNDS.find((q) => q[0] === k)?.[1] ?? k; return <div className="flex items-center gap-3" key={k}><span className="w-32 flex-none">{l}</span><Slider aria-label={l} max={100} value={[n]} onValueChange={([q]) => setAmb({ ...amb, [k]: q })} /><span className="num soft w-10 text-right">{n}%</span><Button type="button" size="sm" variant="ghost" onClick={() => { const { [k]: _, ...r } = amb; setAmb(r) }}>Remove</Button></div> })}
            <NativeSelect aria-label="Add a sound" value="" onChange={(e) => e.target.value && setAmb({ ...amb, [e.target.value]: 50 })}><option value="">Add a sound</option>{SOUNDS.filter(([k]) => !(k in amb)).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</NativeSelect></div>
          <div className="grid gap-2"><SetRow title="Change with the time of day" note="Different pictures or videos for dawn, afternoon, dusk and night. Empty ones use the main visual."><Toggle on={v.time_mode === 'variants'} label="Change with the time of day" onChange={async (on) => { await act(() => saveVisual(v, { time_mode: on ? 'variants' : 'always' })); await freshVisuals() }} /></SetRow>
            {v.time_mode === 'variants' && <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">{TIMES.map(([k, l]) => { const q = v.time_variants[k]; return <div className="grid gap-2 text-center" key={k}><b>{l}</b>{q?.video ? <video className="mv" src={q.video} muted loop autoPlay playsInline /> : q?.image ? <img className="mv" src={thumb(q.image)} alt="" /> : <span className="mv grid place-items-center soft text-[13px]">Main visual</span>}<FileButton size="sm" label="Upload" accept="video/mp4,video/webm,image/jpeg,image/png,image/webp" disabled={busy} onFile={(f) => sendFile(/\.(mp4|webm)$/i.test(f.name) ? 'video' : 'image', f, `?time_key=${k}`)} /></div> })}</div>}</div></div></details>
        <div className="ends w"><Button type="button" variant="outline" className="l text-destructive" disabled={busy} onClick={async () => { if (await ask({ title: `Delete ${v.name}?`, note: 'It leaves the website, YouTube and the drive for good. This can’t be undone.', yes: 'Delete', danger: true })) if (await act(() => del(`/api/skins/${v.id}`), 'Deleted')) { onClose(); freshVisuals() } }}>Delete</Button><Button type="button" variant="outline" onClick={onClose}>{dirty ? 'Cancel' : 'Close'}</Button><Button disabled={busy || !dirty}>Save</Button></div>
      </form>
    </Modal>
  )
}

function Preview({ f }: { f: File }) {
  const [u, setU] = useState('')
  useEffect(() => { const q = URL.createObjectURL(f); setU(q); return () => URL.revokeObjectURL(q) }, [f])
  return !u ? <span className="blank" /> : f.type.startsWith('image') ? <img src={u} alt="" /> : <video src={`${u}#t=0.1`} muted playsInline preload="metadata" />
}
function Uploads({ open, onClose, x }: { open: boolean; onClose: () => void; x: V }) {
  const items = useRef<Item[]>([]), [, bump] = useState(0), paint = () => bump((n) => n + 1), [no, setNo] = useState<string[]>([]), [yt, setYt] = useState(true), [web, setWeb] = useState(true), [going, run] = useBusy()
  const taken = useMemo(() => new Set(x.list.map((v) => v.name.trim().toLowerCase())), [x.list])
  const wait = items.current.filter((i) => i.state === 'wait' || i.state === 'bad'), wrong = (i: Item) => (i.saved ? '' : !i.name.trim() ? 'Give it a name.' : taken.has(i.name.trim().toLowerCase()) ? 'You already have one with this name.' : items.current.some((o) => o !== i && o.name.trim().toLowerCase() === i.name.trim().toLowerCase()) ? 'Two here have the same name.' : '')
  const ready = wait.filter((i) => !wrong(i))
  const start = () => run(async () => {
    const todo = [...ready], set = { id: x.set?.id }
    await Promise.all([0, 1].map(async () => { for (let i; (i = todo.shift()); ) await send(i, { web, yt }, set, x.bc.mode, paint) }))
    await freshVisuals()
    const ok = items.current.filter((i) => i.state === 'ok').length; if (ok) toast(`${plural(ok, 'visual')} added`)
    if (!items.current.some((i) => i.state !== 'ok')) { items.current = []; onClose() }
    paint()
  })
  const close = async () => {
    if (going) { toast('Still uploading. Keep this tab open.'); return onClose() }
    if (wait.length && !(await ask({ title: 'Leave these out?', note: `${plural(wait.length, 'file')} not added yet.`, yes: 'Leave them out', danger: true }))) return
    await Promise.all(items.current.map(discard)); items.current = []; setNo([]); onClose()
  }
  return <Modal open={open} onClose={close} title="Upload videos" note="Up to 10 at once, MP4 or WebM, 120 MB each. They loop behind your music. A picture with the same file name becomes that video’s cover.">
    {!going && <Drop label="Choose videos" accept="video/mp4,video/webm,image/jpeg,image/png,image/webp" onFiles={(f) => { const r = sort(f, items.current); items.current = r.items; setNo(r.no); paint() }} />}
    {no.map((m) => <p className="bad" key={m} role="alert">{m}</p>)}
    <div>{items.current.map((i) => <div className="ur" key={i.key}><Preview f={i.pic ?? i.file} /><div className="min-w-0"><Input aria-label="Name" value={i.name} disabled={i.state === 'go' || !!i.saved} onChange={(e) => { i.name = e.target.value; paint() }} />{i.state === 'go' ? <div className="thin"><i style={{ transform: `scaleX(${i.pct / 100})` }} /></div> : null}{(wrong(i) || i.say || i.still) && <small className={i.state === 'bad' || wrong(i) ? 'bad' : 'soft'}>{wrong(i) || i.say || 'A still picture. Website only.'}</small>}</div>{!going && i.state !== 'ok' && <Button size="sm" variant="ghost" onClick={() => { discard(i); items.current = items.current.filter((o) => o !== i); paint() }}>Remove</Button>}</div>)}</div>
    <div><SetRow title="Use on YouTube" note={x.each ? 'Adds them to the end of your order' : 'Ready to use, but YouTube is staying on one now'}><Toggle on={yt} onChange={setYt} disabled={going} label="Use on YouTube" /></SetRow><SetRow title="Use on the website player" note="Listeners can pick them"><Toggle on={web} onChange={setWeb} disabled={going} label="Use on the website player" /></SetRow></div>
    <div className="ends"><Button variant="outline" onClick={close}>{going ? 'Hide' : 'Cancel'}</Button><Button disabled={!ready.length || going} onClick={start}>{going ? 'Uploading' : wait.some((i) => i.state === 'bad') ? 'Try again' : ready.length ? `Add ${plural(ready.length, 'video')}` : 'Add videos'}</Button></div>
  </Modal>
}
