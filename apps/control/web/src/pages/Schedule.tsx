import { Plus } from 'lucide-react'
import { useState } from 'react'
import { ask, Empty, Head, Loading, Modal, Toggle } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { act, del, post, put, reload, useBusy, useData, type J } from '@/lib/api'
import { clock, hhmm, mins } from '@/lib/format'
import { useLive } from '@/lib/live'

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const set = (e: J) => new Set(String(e.days).split(',').filter(Boolean).map(Number))
const niceDate = (d: string) => new Date(`${d}T12:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })

export default function Schedule() {
  const { sid, s, d, refresh } = useLive(), url = `/api/stations/${sid}/schedules`
  const { data, error } = useData<J>(url, 60000)
  const here = new Date(d.ts * 1000 + d.utc_offset_min * 60000), today = (here.getUTCDay() + 6) % 7
  const [day, setDay] = useState(today), [edit, setEdit] = useState<J | null>(null), [take, setTake] = useState(false)
  if (!data) return <div className="page"><Head title="Schedule" /><Loading error={error} /></div>
  const list: J[] = data.entries, onNow = s.schedule.override ? null : s.schedule.current?.id, hour = 60 / 14.4
  return (
    <div className="page">
      <Head title="Schedule" right={<><Button variant="outline" onClick={() => setTake(true)}>Take over for a while</Button><Button onClick={() => setEdit({})}><Plus />New show</Button></>} />
      {s.schedule.override && <p className="lead">{s.schedule.current?.name ?? 'Your pick'} has taken over until {clock(s.schedule.override.until)}. <button className="underline" onClick={async () => { await act(() => del(`/api/stations/${sid}/schedule-override`), 'Back to the schedule'); await refresh() }}>End it now</button></p>}
      <div className="days ph mb-4 justify-center">{DAYS.map((n, i) => <button key={n} aria-pressed={i === day} onClick={() => setDay(i)}>{n}</button>)}</div>
      {!list.length && <Empty title="No shows yet">Without shows, all your songs play in turn.<br /><Button onClick={() => setEdit({})}>Add a show</Button></Empty>}
      {list.length > 0 && <div className="cal">
        <span className="h" />{DAYS.map((n, i) => <span key={n} className={`h${i === today ? ' on' : ''}`}>{n}</span>)}
        <div className="hrs">{[0, 6, 12, 18].map((h) => <span key={h} style={{ top: `${h * hour}%` }}>{hhmm(`${h}:00`)}</span>)}</div>
        {DAYS.map((n, i) => <div key={n} className={`col${i === day ? ' show' : ''}`}>
          {list.flatMap((e) => { const a = mins(e.start_time), b = mins(e.end_time), out: [number, number, boolean][] = []; if (set(e).has(i)) out.push([a, b > a ? b : 1440, true]); if (b <= a && b > 0 && set(e).has((i + 6) % 7)) out.push([0, b, false]); return out.map(([x, y, first]) => ({ e, x, y, first })) })
            .sort((p, q) => p.x - q.x || p.e.priority - q.e.priority).map(({ e, x, y, first }) => {
              const live = e.id === onNow && i === today && first === (here.getUTCHours() * 60 + here.getUTCMinutes() >= mins(e.start_time))
              return <button key={`${e.id}${first}`} className={`blk${live ? ' on' : ''}${e.enabled ? '' : ' dis'}`} style={{ top: `calc(${x / 14.4}% + 2px)`, height: `calc(${(y - x) / 14.4}% - 4px)`, zIndex: e.priority > 10 ? 1 : undefined, left: e.priority > 10 ? '12%' : undefined }} onClick={() => setEdit(e)} aria-label={`${e.name}, ${hhmm(e.start_time)} to ${hhmm(e.end_time)}. Change it`}>
                <b>{e.name}</b><small>{live ? 'On now' : e.enabled ? `${hhmm(e.start_time)} to ${hhmm(e.end_time)}` : 'Off'}</small>{(e.date_from || e.date_to) && <small>Special dates</small>}</button> })}</div>)}
      </div>}
      {edit && <Show e={edit} onClose={() => setEdit(null)} onCopy={(c) => setEdit(c)} />}{take && <TakeOver onClose={() => setTake(false)} />}
    </div>
  )
}

function usePlaylists() { const { sid } = useLive(); return (useData<J[]>(`/api/stations/${sid}/playlists`).data ?? []).filter((p) => p.kind === 'music' || p.kind === 'fallback') }

function Show({ e, onClose, onCopy }: { e: J; onClose: () => void; onCopy: (e: J) => void }) {
  const { sid, refresh } = useLive(), pls = usePlaylists(), url = `/api/stations/${sid}/schedules`, [busy, run] = useBusy()
  const [days, setDays] = useState(() => (e.days == null ? new Set([0, 1, 2, 3, 4, 5, 6]) : set(e))), [on, setOn] = useState(e.enabled == null ? true : !!e.enabled), [err, setErr] = useState('')
  const after = async () => { await Promise.all([reload(url), refresh()]); onClose() }
  if (!pls.length) return null
  return <Modal open onClose={onClose} title={e.id ? e.name : 'New show'}><form key={e.id ?? `new${e.name ?? ''}`} className="form" onSubmit={(ev) => { ev.preventDefault(); if (!days.size) return setErr('Choose at least one day.'); const b = Object.fromEntries(new FormData(ev.currentTarget)) as J
    run(async () => { const body = { ...b, priority: +b.priority, days: [...days].sort().join(','), enabled: on, date_from: b.date_from || null, date_to: b.date_to || null }; if (await act(() => (e.id ? put(`${url}/${e.id}`, body) : post(url, body)), 'Show saved')) await after() }) }}>
    <label className="f w">Name<Input name="name" defaultValue={e.name} required /></label><label className="f w">Description<Input name="description" defaultValue={e.description} /></label>
    <label className="f w">Playlist<NativeSelect name="playlist_slug" defaultValue={e.playlist_slug ?? 'all'}>{pls.map((p) => <option key={p.id} value={p.slug}>{p.name}</option>)}</NativeSelect></label>
    <label className="f">Starts<Input name="start_time" type="time" defaultValue={e.start_time ?? '06:00'} required /></label><label className="f">Ends<Input name="end_time" type="time" defaultValue={e.end_time ?? '12:00'} required /></label>
    <div className="w grid gap-2"><span className="font-medium">Days</span><div className="days">{DAYS.map((n, i) => <button type="button" key={n} aria-pressed={days.has(i)} onClick={() => { setErr(''); setDays((o) => { const x = new Set(o); x.has(i) ? x.delete(i) : x.add(i); return x }) }}>{n}</button>)}</div>{err && <span className="bad" role="alert">{err}</span>}</div>
    <details className="more w" open={!!(e.date_from || e.date_to || (e.priority ?? 10) !== 10)}><summary>Special dates and overlaps</summary><div className="form pt-3"><label className="f">From<Input name="date_from" type="date" defaultValue={e.date_from ?? ''} /></label><label className="f">Until<Input name="date_to" type="date" defaultValue={e.date_to ?? ''} /></label><label className="f w">Strength<Input name="priority" type="number" min={0} max={100} defaultValue={e.priority ?? 10} /><small>When two shows overlap, the higher number plays.{e.date_from ? ` Starts ${niceDate(e.date_from)}.` : ''}</small></label></div></details>
    <label className="w flex items-center gap-3"><Toggle on={on} onChange={setOn} label="Show is on" />On</label>
    <div className="ends w">{e.id && <span className="l flex gap-2"><Button type="button" variant="outline" className="text-destructive" onClick={async () => { if (await ask({ title: `Delete ${e.name}?`, yes: 'Delete', danger: true })) if (await act(() => del(`${url}/${e.id}`), 'Show deleted')) await after() }}>Delete</Button><Button type="button" variant="outline" onClick={() => { const { id: _i, ...c } = e; onCopy({ ...c, name: `${e.name} (copy)` }) }}>Copy</Button></span>}
      <Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Save</Button></div></form></Modal>
}

function TakeOver({ onClose }: { onClose: () => void }) {
  const { sid, refresh } = useLive(), pls = usePlaylists(), [busy, run] = useBusy()
  return <Modal open onClose={onClose} title="Take over for a while" note="One playlist plays for the time you choose, then the schedule comes back by itself."><form className="form" onSubmit={(ev) => { ev.preventDefault(); const b = Object.fromEntries(new FormData(ev.currentTarget)) as J; run(async () => { if (await act(() => post(`/api/stations/${sid}/schedule-override`, { playlist_slug: b.slug, minutes: +b.minutes, name: b.name || null }), 'You’ve taken over')) { await refresh(); onClose() } }) }}>
    <label className="f">Playlist<NativeSelect name="slug">{pls.map((p) => <option key={p.id} value={p.slug}>{p.name}</option>)}</NativeSelect></label><label className="f">For<NativeSelect name="minutes" defaultValue="60">{[[30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [480, '8 hours'], [1440, '24 hours']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</NativeSelect></label><label className="f w">Name, if you like<Input name="name" placeholder="Holiday special" /></label>
    <div className="ends w"><Button type="button" variant="outline" onClick={onClose}>Cancel</Button><Button disabled={busy}>Take over</Button></div></form></Modal>
}
