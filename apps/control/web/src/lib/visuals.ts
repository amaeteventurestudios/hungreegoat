import { act, del, post, put, reload, setData, upload, useData, type J } from './api'

/* Player skins (what a listener can pick on the website) and the YouTube order (which of them play
   behind the stream) are two server lists. Here they become two switches on one picture. */
const SK = '/api/skins', BC = '/api/broadcast'
export const canYT = (v: J) => !!v.video && !v.video_missing && !/^https?:/.test(v.video)
const body = (v: J, x: J = {}) => ({ name: v.name, description: v.description, enabled: v.enabled, accent: v.accent, ambience: v.ambience, time_mode: v.time_mode, broadcast_eligible: v.broadcast_eligible, ...x })
export const saveVisual = (v: J, x: J) => put(`${SK}/${v.id}`, body(v, x))
export const freshVisuals = () => reload(SK, BC)

export function useVisuals() {
  const a = useData<J>(SK), b = useData<J>(BC, 8000)
  const list: J[] = a.data?.skins ?? [], bc: J = b.data
  const set_: J = bc?.collections.find((c: J) => c.id === bc.active_collection) ?? bc?.collections[0]
  const playable = new Set((bc?.eligible_visuals ?? []).map((v: J) => v.id))
  const order: string[] = (set_?.video_ids ?? []).filter((i: string) => playable.has(i))
  return {
    ready: !!a.data && !!bc, error: a.error ?? b.error, list, bc, set: set_, order, byId: new Map(list.map((v) => [v.id, v])),
    each: bc?.mode === 'rotation', now: bc?.now.current_visual as J | null,
    /** On or off the YouTube order. The first one ever also makes the list it goes on. */
    async youtube(v: J, on: boolean) {
      if (on) {
        if (!v.broadcast_eligible) await saveVisual(v, { broadcast_eligible: true })
        if (set_) await post(`${BC}/collections/${set_.id}/videos`, { video_ids: [v.id] })
        else { const c = await post(`${BC}/collections`, { name: 'My videos', video_ids: [v.id] }); await post(`${BC}/mode`, { mode: bc.mode, active_collection: c.id }) }
      } else await put(`${BC}/collections/${set_.id}`, { name: set_.name, order: set_.order, video_ids: set_.video_ids.filter((i: string) => i !== v.id) })
      await freshVisuals()
    },
    async website(v: J, on: boolean) { await saveVisual(v, { enabled: on }); await freshVisuals() },
    async reorder(ids: string[]) { setData(BC, { ...bc, collections: bc.collections.map((c: J) => (c.id === set_.id ? { ...c, video_ids: ids } : c)) }); await act(() => put(`${BC}/collections/${set_.id}/order`, { video_ids: ids })); await reload(BC) },
    async reorderWeb(ids: string[]) { const rest = list.filter((v) => !ids.includes(v.id)).map((v) => v.id); setData(SK, { ...a.data, skins: [...ids, ...rest].map((i) => list.find((v) => v.id === i)) }); await act(() => post(`${SK}/reorder`, { order: [...ids, ...rest] })); await reload(SK) },
    async mode(each: boolean, one?: string) { await act(() => post(`${BC}/mode`, each ? { mode: 'rotation', active_collection: set_?.id } : { mode: 'single', single_visual: one }), each ? 'A new one with each song' : 'Staying on one'); await reload(BC, '/api/live') },
  }
}

/* Uploading several at once. Each file goes through the same steps as one: a hidden draft, its
   picture, its video, then saved under its name. A failed one can be tried again from where it stopped. */
export type Item = { key: string; name: string; file: File; still: boolean; pic?: File; pct: number; say: string; state: 'wait' | 'go' | 'ok' | 'bad'; draft?: string; sentPic?: boolean; sent?: boolean; saved?: J }
const stem = (n: string) => n.replace(/\.[^.]+$/, '')
const key = (n: string) => stem(n).toLowerCase().replace(/[\s_-]+/g, ' ').trim()
export const VIDEO = /\.(mp4|webm)$/i, PICTURE = /\.(jpe?g|png|webp)$/i, MAX = 120 * 1024 * 1024

export function sort(files: File[], have: Item[]): { items: Item[]; no: string[] } {
  const items = [...have], no: string[] = []
  const vids = files.filter((f) => VIDEO.test(f.name)), pics = files.filter((f) => PICTURE.test(f.name))
  for (const f of files) if (!VIDEO.test(f.name) && !PICTURE.test(f.name)) no.push(`${f.name} isn’t an MP4, a WebM or a picture.`); else if (f.size > MAX) no.push(`${f.name} is over 120 MB.`)
  const add = (f: File, still: boolean) => { if (f.size > MAX) return; if (items.length >= 10) { no.push(`${f.name} didn’t fit. 10 at a time.`); return } items.push({ key: `${f.name}${f.size}${Math.random()}`, name: stem(f.name).replace(/[_-]+/g, ' ').trim(), file: f, still, pct: 0, say: '', state: 'wait' }) }
  vids.forEach((f) => add(f, false))
  for (const f of pics) { const v = items.find((i) => !i.still && !i.pic && i.state === 'wait' && key(i.file.name) === key(f.name)); if (v) v.pic = f; else add(f, true) }
  return { items, no }
}

export async function send(it: Item, o: { web: boolean; yt: boolean }, set: J, mode: string, paint: () => void) {
  it.state = 'go'
  const step = (say: string) => { it.say = say; paint() }
  const put_ = (kind: string, f: File) => upload(`${SK}/${it.draft}/asset/${kind}`, f, {}, (p) => { it.pct = p; step(p < 100 ? `Sending ${p}%` : 'Checking') }, true)
  try {
    if (!it.draft) { step('Starting'); it.draft = (await post(`${SK}/draft`)).id }
    if (it.pic && !it.sentPic) { await put_('thumbnail', it.pic); it.sentPic = true }
    if (!it.sent) { await put_(it.still ? 'image' : 'video', it.file); it.sent = true }
    if (!it.saved) { step('Saving'); it.saved = await put(`${SK}/${it.draft}`, { name: it.name.trim(), enabled: o.web, accent: '#f2c14e', ambience: {}, broadcast_eligible: o.yt && !it.still }) }
    if (o.yt && !it.still) {
      if (set.id) await post(`${BC}/collections/${set.id}/videos`, { video_ids: [it.saved!.id] })
      else { set.making ??= post(`${BC}/collections`, { name: 'My videos', video_ids: [] }).then(async (c) => { await post(`${BC}/mode`, { mode, active_collection: c.id }); set.id = c.id }); await set.making; await post(`${BC}/collections/${set.id}/videos`, { video_ids: [it.saved!.id] }) }
    }
    it.state = 'ok'; step('Added')
  } catch (e) { it.state = 'bad'; step((e as Error).message) }
}
export const discard = (it: Item) => (it.draft && !it.saved ? del(`${SK}/${it.draft}`).catch(() => {}) : Promise.resolve())
