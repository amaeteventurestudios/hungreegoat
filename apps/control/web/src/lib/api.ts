import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

// Shapes come straight from hgc/main.py; the panel reads them, it never re-declares them.
export type J = any

let onSignedOut = () => {}
export const setSignedOut = (f: () => void) => { onSignedOut = f }

export async function api(path: string, init: { method?: string; body?: J } = {}): Promise<J> {
  const headers: Record<string, string> = {}
  let body = init.body
  if (body !== undefined && !(body instanceof FormData) && !(body instanceof Blob)) {
    body = JSON.stringify(body)
    headers['Content-Type'] = 'application/json'
  }
  let r: Response
  try { r = await fetch(path, { method: init.method, body, headers, credentials: 'same-origin' }) }
  catch { throw new Error('Could not reach the station. Check your connection.') }
  if (r.status === 401 && path !== '/api/login') { onSignedOut(); throw new Error('Not signed in') }
  const data = (r.headers.get('content-type') ?? '').includes('json') ? await r.json() : await r.text()
  if (!r.ok) throw new Error(typeof data?.detail === 'string' ? data.detail : `Something went wrong (${r.status}).`)
  return data
}
export const post = (p: string, body: J = {}) => api(p, { method: 'POST', body })
export const put = (p: string, body: J = {}) => api(p, { method: 'PUT', body })
export const patch = (p: string, body: J = {}) => api(p, { method: 'PATCH', body })
export const del = (p: string) => api(p, { method: 'DELETE' })

/* One shared copy of everything loaded, so going back to a page is instant. */
const cache = new Map<string, J>()
const watchers = new Map<string, Set<() => void>>()
const inflight = new Map<string, Promise<void>>()
const tell = (k: string) => watchers.get(k)?.forEach((f) => f())

export function setData(path: string, v: J) { cache.set(path, v); tell(path) }
/** Ask again for every loaded path that starts with `prefix`; drop the ones nobody is looking at. */
export function reload(...prefixes: string[]) {
  const jobs: Promise<void>[] = []
  for (const k of new Set([...cache.keys(), ...watchers.keys()])) {
    if (!prefixes.some((p) => k.startsWith(p))) continue
    if (watchers.get(k)?.size) jobs.push(load(k, true)); else cache.delete(k)
  }
  return Promise.all(jobs)
}
const errors = new Map<string, string>()
function load(path: string, fresh = false): Promise<void> {
  const running = inflight.get(path)
  if (running && !fresh) return running
  const job = api(path).then((v) => { if (inflight.get(path) === job) { cache.set(path, v); errors.delete(path) } })
    .catch((e: Error) => { errors.set(path, e.message) })
    .finally(() => { if (inflight.get(path) === job) inflight.delete(path); tell(path) })
  inflight.set(path, job)
  return job
}

export function useData<T = J>(path: string | null, every = 0): { data: T | undefined; error?: string; reload: () => Promise<void> } {
  const [, bump] = useState(0)
  useEffect(() => {
    if (!path) return
    const f = () => bump((n) => n + 1)
    const set = watchers.get(path) ?? new Set()
    set.add(f); watchers.set(path, set)
    load(path)
    const t = every ? setInterval(() => { if (!document.hidden) load(path) }, every) : 0
    return () => { set.delete(f); clearInterval(t) }
  }, [path, every])
  const again = useCallback(() => (path ? load(path, true) : Promise.resolve()), [path])
  return { data: path ? cache.get(path) : undefined, error: path ? errors.get(path) : undefined, reload: again }
}

/** Run something the person asked for: say when it worked, say why when it didn't. */
export async function act<T>(fn: () => Promise<T>, done?: string): Promise<T | null> {
  try { const r = await fn(); if (done) toast(done); return r }
  catch (e) { toast.error((e as Error).message); return null }
}
/** True while the wrapped job runs, so a button can't be pressed twice. */
export function useBusy(): [boolean, <T>(fn: () => Promise<T>) => Promise<T | undefined>] {
  const [busy, set] = useState(false)
  const lock = useRef(false)
  return [busy, async (fn) => {
    if (lock.current) return
    lock.current = true; set(true)
    try { return await fn() } finally { lock.current = false; set(false) }
  }]
}

/* Uploads. The proxy refuses bodies over 100 MB, so a big file goes up in pieces first and the
   real request then only carries its id. */
const PIECE = 24 * 1024 * 1024
function send(method: string, url: string, body: FormData | Blob, onBytes: (n: number) => void): Promise<J> {
  return new Promise((ok, no) => {
    const x = new XMLHttpRequest()
    x.open(method, url)
    x.upload.onprogress = (e) => onBytes(e.loaded)
    x.onload = () => {
      let j: J = null
      try { j = JSON.parse(x.responseText) } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) return ok(j)
      if (x.status === 401) onSignedOut()
      no(new Error(typeof j?.detail === 'string' ? j.detail : `Upload failed (${x.status}).`))
    }
    x.onerror = () => no(new Error('The connection dropped. Try again.'))
    x.send(body)
  })
}
export async function upload(url: string, file: File, fields: Record<string, string>, onPct: (p: number) => void, asQuery = false): Promise<J> {
  const pct = (n: number) => onPct(Math.min(100, Math.round((n / Math.max(1, file.size)) * 100)))
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.append(k, v)
  if (file.size <= PIECE * 2) { fd.append('file', file, file.name); return send('POST', url, fd, pct) }
  const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')
  for (let at = 0; at < file.size; at += PIECE) {
    const piece = file.slice(at, at + PIECE)
    for (let tries = 0; ; tries++) {
      try { await send('PUT', `/api/uploads/${id}?offset=${at}`, piece, (n) => pct(at + n)); break }
      catch (e) { if (tries >= 2) throw e; await new Promise((r) => setTimeout(r, 1500 * (tries + 1))) }
    }
  }
  if (asQuery) return send('POST', `${url}${url.includes('?') ? '&' : '?'}upload_id=${id}&filename=${encodeURIComponent(file.name)}`, new FormData(), () => {})
  fd.append('upload_id', id); fd.append('filename', file.name)
  return send('POST', url, fd, () => {})
}
