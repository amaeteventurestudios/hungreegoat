import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { ask, Empty, Head, Loading, SaveFile, Seg, SetRow, Status } from '@/components/kit'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { NativeSelect } from '@/components/ui/native-select'
import { act, api, post, reload, useBusy, useData, type J } from '@/lib/api'
import { clock, long, plural, size, when } from '@/lib/format'
import { useLive } from '@/lib/live'
import { go, useRoute } from '@/lib/route'
import { Lines } from './YouTube'

export default function Health() {
  const [, tab = 'now', src] = useRoute(), { d } = useLive(), t = (['now', 'alerts', 'logs'].includes(tab) ? tab : 'now') as 'now' | 'alerts' | 'logs', bad = d.alerts.bad
  const ok = d.health.nominal && !bad
  return <div className="page"><Head title="Health" right={<Status tone={ok ? 'ok' : 'bad'}>{ok ? 'Everything is working' : bad ? `${plural(bad, 'problem')} to look at` : 'Something needs a look'}</Status>}><Seg label="Health" value={t} onChange={(v) => go(`health/${v}`)} items={[['now', 'Now'], ['alerts', bad ? `Alerts ${bad}` : 'Alerts'], ['logs', 'Logs']]} /></Head>
    {t === 'now' ? <Now /> : t === 'alerts' ? <Alerts /> : <Logs start={src} />}</div>
}

const CHECK = (n: string) => n === 'USB drive' ? 'Music drive works' : n.startsWith('Disk') ? 'Music drive has room' : n === 'CPU' ? 'Processor has room' : n === 'Memory' ? 'Memory has room' : n === 'Temperature' ? 'Not too hot' : n === 'Power/throttle' ? 'Power is steady' : n.endsWith(' audio') ? 'Music is playing' : n.endsWith(' video') ? 'Video is moving' : n
const PIPE: Record<string, string> = { receive: 'YouTube is receiving it', live: 'Viewers can watch' }

function Now() {
  const { d, sid, refresh } = useLive(), y = d.system, dr = y.drive, [busy, run] = useBusy()
  const yt = useData<J>(`/api/stations/${sid}/youtube`, 15000), mon = useData<J>(`/api/monitoring/overview?station=${sid}`, 60000), rules = useData<J>('/api/monitoring/rules')
  const broken = !dr.writable || dr.fs_shutdown, rep = useData<J>(broken ? '/api/system/usb-repair' : null, 5000)
  const M: [string, number, string, string, string][] = [['Processor', y.cpu, '%', 'blue', `${y.cores} cores`], ['Memory', y.ram.percent, '%', 'amber', `${size(y.ram.used)} of ${size(y.ram.total)}`], ['Music drive', dr.percent ?? 0, '%', 'green', dr.free != null ? `${size(dr.free)} free` : 'Not found'], ['Temperature', y.temp_c ?? 0, '°C', 'violet', y.temp_c == null ? 'No reading' : y.temp_c < 75 ? 'Normal' : 'Hot']]
  const try_ = (kind: string, done: string) => run(async () => { await act(() => post(`/api/monitoring/test?station=${sid}`, { kind }), done); await Promise.all([reload('/api/alerts'), refresh()]) })
  return <>
    <div className="meters num">{M.map(([n, v, u, c, note]) => <div className="m" key={n}><b>{Math.round(v)}{u}</b><div className="bar"><i style={{ background: `var(--${c})`, transform: `scaleX(${Math.min(100, v) / 100})` }} /></div><span className="soft">{n}. {note}</span></div>)}</div>
    {broken && <div className="set"><div className="g"><b className="bad">The music drive has a problem</b><small>{dr.error ?? 'Repair stops the music for a few minutes, checks the drive, then starts it again.'}</small></div><Button disabled={busy || rep.data?.running} onClick={() => run(async () => { if (await ask({ title: 'Repair the music drive?', note: 'The music stops for a few minutes while the drive is checked.', yes: 'Repair' })) { await act(async () => { const r = await post('/api/system/usb-repair'); if (!r.ok) throw new Error(r.output || 'The repair didn’t start.') }, 'Repair started'); rep.reload() } })}>{rep.data?.running ? 'Repairing' : 'Repair drive'}</Button></div>}
    <Lines what="all" />
    <div className="split mt-10"><div><h2 className="group first">Checks</h2>{d.health.checks.map((c: J) => <SetRow key={c.name} title={CHECK(c.name)} note={c.ok ? undefined : c.detail}><Status tone={c.ok ? 'ok' : 'bad'}>{c.ok ? 'Good' : 'Look at this'}</Status></SetRow>)}
      {(yt.data?.health?.pipeline ?? []).filter((p: J) => PIPE[p.key]).map((p: J) => <SetRow key={p.key} title={PIPE[p.key]} note={p.status === 'ok' ? undefined : p.detail}><Status tone={p.status === 'ok' ? 'ok' : p.status === 'err' ? 'bad' : p.status === 'warn' ? 'wait' : 'none'}>{p.status === 'ok' ? 'Good' : p.status === 'unverified' ? 'Can’t tell' : p.status === 'off' ? 'Off' : 'Look at this'}</Status></SetRow>)}</div>
      <div><h2 className="group first">Getting told about trouble</h2>
        <SetRow title="Messages to your phone" note={mon.data ? mon.data.alerting_armed ? 'You hear when the station goes down and when it’s back.' : 'Not set up on the station.' : 'Checking'}>{mon.data?.alerting_armed && <Button size="sm" variant="outline" disabled={busy} onClick={() => try_('push', 'Sent. Check your phone.')}>Send a test</Button>}</SetRow>
        <SetRow title="Email" note={mon.data?.email?.configured ? 'Goes out if trouble lasts.' : 'Not set up.'}>{mon.data?.email?.configured && <Button size="sm" variant="outline" disabled={busy} onClick={() => try_('email', 'Email sent')}>Send a test</Button>}</SetRow>
        <SetRow title="Watched from outside" note="Another server and your Raspberry Pi both check the station every 2 minutes." />
        <SetRow title="Practice run" note="Makes a pretend problem so you can see an alert. Nothing real is touched."><Button size="sm" variant="outline" disabled={busy} onClick={() => try_('simulate_down', 'Pretend problem made')}>Problem</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => try_('simulate_warning', 'Pretend warning made')}>Warning</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => try_('simulate_recovery', 'Pretend problem over')}>All clear</Button></SetRow>
        <SetRow title="The machine" note={`${y.host}, running for ${long(y.uptime_sec)}. Its own disk has ${size(y.disk.free)} free. This panel has run for ${long(d.control_uptime_sec)}.`} />
        <details className="more"><summary>What sets off an alert ({rules.data?.rules.length ?? 0})</summary>{(rules.data?.rules ?? []).map((r: J) => <SetRow key={r.key} title={r.condition}><span className={r.severity === 'critical' ? 'bad' : 'soft'}>{r.severity === 'critical' ? 'Serious' : 'Warning'}</span></SetRow>)}</details></div></div>
  </>
}

const SEV: Record<string, [string, 'bad' | 'wait' | 'none']> = { critical: ['Serious', 'bad'], error: ['Problem', 'bad'], warning: ['Warning', 'wait'], info: ['Note', 'none'] }
const gist = (m: string) => { const i = (m ?? '').search(/\s*(<HttpError|Traceback)/); const b = i > 0 ? m.slice(0, i) : m ?? ''; return b.length > 220 ? `${b.slice(0, 217)}...` : b }
function Alerts() {
  const { refresh } = useLive(), [tab, setTab] = useState<'open' | 'past'>('open'), now = useData<J>('/api/alerts?state=active&limit=300', 15000), old = useData<J>('/api/alerts?state=resolved&limit=100', 60000), [busy, run] = useBusy()
  if (!now.data || !old.data) return <Loading error={now.error ?? old.error} />
  // Asked for apart: an old alert that is still open must never fall off the end of a long list.
  const open: J[] = now.data.alerts, past: J[] = old.data.alerts, list = tab === 'open' ? open : past
  const doit = (path: string, done?: string) => run(async () => { await act(() => post(`/api/alerts/${path}`), done); await Promise.all([reload('/api/alerts'), refresh()]) })
  return <><div className="mb-4 flex flex-wrap items-center gap-3 max-sm:justify-center"><Seg label="Alerts" value={tab} onChange={setTab} items={[['open', `Open ${open.length}`], ['past', `Over ${now.data.counts.resolved}`]]} />
    <div className="flex flex-wrap gap-2 sm:ml-auto max-sm:justify-center">{tab === 'open' ? <><Button size="sm" variant="outline" disabled={busy || !open.length} onClick={() => doit('bulk/read-all', 'Marked as seen')}>Mark all seen</Button><Button size="sm" variant="outline" disabled={busy || !open.length} onClick={() => doit('bulk/clear-read', 'Seen alerts cleared')}>Clear the seen ones</Button></> : <Button size="sm" variant="outline" disabled={busy || !past.length} onClick={() => doit('bulk/clear-resolved', 'Cleared')}>Clear these</Button>}</div></div>
    {list.length ? <div className="rows">{list.map((a) => <div className="set stack" key={a.id}><div className="g"><b>{a.title}{a.count > 1 && <span className="soft font-normal"> {a.count} times</span>}</b><small>{gist(a.message)}</small><small>{a.state === 'resolved' ? `${when(a.ts)}. Over after ${long((a.resolved_at ?? a.updated_at) - a.ts)}.` : `Since ${when(a.ts)}${a.state === 'acknowledged' ? '. You’ve seen it.' : ''}`}</small></div><div className="r"><Status tone={a.state === 'resolved' ? 'none' : SEV[a.severity]?.[1] ?? 'none'}>{a.state === 'resolved' ? 'Over' : SEV[a.severity]?.[0] ?? a.severity}</Status>
      {a.state === 'open' && <Button size="sm" variant="outline" disabled={busy} onClick={() => doit(`${a.id}/ack`)}>Seen</Button>}{a.state !== 'resolved' && <Button size="sm" variant="outline" disabled={busy} onClick={() => doit(`${a.id}/resolve`)}>It’s fixed</Button>}<Button size="sm" variant="ghost" disabled={busy} onClick={() => doit(`${a.id}/clear`)}>Clear</Button></div></div>)}</div> : <Empty title={tab === 'open' ? 'No open alerts' : 'Nothing here'}>{tab === 'open' ? 'If something goes wrong, it shows up here.' : 'Alerts that ended stay here until you clear them.'}</Empty>}
    <p className="soft mt-4">Clearing an alert keeps it in the logs.</p></>
}

const SRC: [string, string][] = [['events', 'What happened'], ['liquidsoap', 'Music'], ['ffmpeg', 'Video'], ['stream', 'Stream'], ['control', 'This panel'], ['kernel', 'Machine']]
const SPAN: Record<string, number> = { '15m': 900, '1h': 3600, '24h': 86400, '7d': 604800, all: Infinity }
const LVL: Record<string, RegExp> = { info: /\binfo\b/i, warning: /\bwarn(ing)?\b/i, error: /\berror\b/i, critical: /\b(crit(ical)?|fatal|panic)\b/i }
// Leading times as journalctl, dmesg and ffmpeg write them. A line without one is always shown.
const lineTs = (l: string) => { const m = /^(?:\[|===\s*)?(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:[.,](\d+))?\s*([+-]\d{2}:?\d{2}|Z)?/.exec(l); if (!m) return null; const z = m[4] && m[4] !== 'Z' && !m[4].includes(':') ? `${m[4].slice(0, 3)}:${m[4].slice(3)}` : m[4] ?? ''; const t = Date.parse(`${m[1]}T${m[2]}${z}`); return isNaN(t) ? null : t / 1000 }
type F = { find: string; lvl: string; span: string }
const pathOf = (src: string, sid: string, all: boolean) => (src === 'events' ? `/api/events?limit=600${all ? '' : `&station=${sid}`}` : `/api/logs/${src}?station=${sid}&lines=800`)
function sift(src: string, data: J, f: F): J[] {
  const q = f.find.trim().toLowerCase(), from = Date.now() / 1000 - SPAN[f.span]
  return src === 'events' ? (data as J[]).filter((e) => (!f.lvl || e.severity === f.lvl) && e.ts >= from && (!q || `${e.category} ${e.message}`.toLowerCase().includes(q)))
    : (data.lines as string[]).filter((l) => { const t = lineTs(l); return (!f.lvl || LVL[f.lvl].test(l)) && (t == null || t >= from) && (!q || l.toLowerCase().includes(q)) })
}
const text = (src: string, rows: J[]) => (src === 'events' ? rows.map((e) => `${new Date(e.ts * 1000).toISOString()} [${e.severity}] ${e.category}: ${e.message}${e.station ? ` (${e.station})` : ''}`) : rows).join('\n') || '(nothing matches)'
function Logs({ start }: { start?: string }) {
  const { sid } = useLive(), [src, setSrc] = useState(SRC.some(([k]) => k === start) ? start! : 'events'), [f, setF] = useState<F>({ find: '', lvl: '', span: '24h' }), [all, setAll] = useState(true)
  const path = pathOf(src, sid, all), { data, error, reload: again } = useData<J>(path, 15000), rows = useMemo(() => (data ? sift(src, data, f) : []), [data, src, f])
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, ''), label = SRC.find(([k]) => k === src)![1]
  const about = () => ({ station: sid, made: new Date().toISOString(), filters: `time=${f.span}${f.lvl ? `, level=${f.lvl}` : ''}${f.find ? `, search=${f.find}` : ''}` })
  const one = (kind: 'txt' | 'md' | 'json') => { const t = text(src, rows), m = about(); SaveFile(`hungreegoat-${src}-${sid}-${stamp()}.${kind}`, kind === 'txt' ? t : kind === 'md' ? `# HUNGREE Goat log: ${label}\n\n- Station: ${m.station}\n- Made: ${m.made}\n- Filters: ${m.filters}\n\n\`\`\`\n${t}\n\`\`\`\n` : JSON.stringify({ source: src, ...m, rows }, null, 2)) }
  const every = (kind: 'md' | 'json') => act(async () => { const got = await Promise.all(SRC.map(async ([k, l]) => ({ k, l, rows: sift(k, await api(pathOf(k, sid, all)), f) }))), m = about(); SaveFile(`hungreegoat-all-logs-${sid}-${stamp()}.${kind}`, kind === 'md' ? `# HUNGREE Goat logs\n\n- Station: ${m.station}\n- Made: ${m.made}\n- Filters: ${m.filters}\n\n${got.map((g) => `## ${g.l}\n\n\`\`\`\n${text(g.k, g.rows)}\n\`\`\`\n`).join('\n')}` : JSON.stringify({ ...m, sources: Object.fromEntries(got.map((g) => [g.k, g.rows])) }, null, 2)) }, 'Saved')
  return <><div className="mb-4 flex flex-wrap items-center gap-2 max-sm:justify-center"><Seg label="Which log" value={src} onChange={setSrc} items={SRC} />
    <Input type="search" className="w-48" placeholder="Search" aria-label="Search the log" value={f.find} onChange={(e) => setF({ ...f, find: e.target.value })} />
    <NativeSelect aria-label="How far back" value={f.span} onChange={(e) => setF({ ...f, span: e.target.value })}><option value="15m">15 minutes</option><option value="1h">1 hour</option><option value="24h">1 day</option><option value="7d">7 days</option><option value="all">Everything</option></NativeSelect>
    <NativeSelect aria-label="Level" value={f.lvl} onChange={(e) => setF({ ...f, lvl: e.target.value })}><option value="">All levels</option><option value="info">Notes</option><option value="warning">Warnings</option><option value="error">Problems</option><option value="critical">Serious</option></NativeSelect>
    {src === 'events' && <NativeSelect aria-label="Station" value={all ? 'all' : 'one'} onChange={(e) => setAll(e.target.value === 'all')}><option value="all">Whole system</option><option value="one">This station only</option></NativeSelect>}
    <div className="flex gap-2 sm:ml-auto"><Button variant="outline" onClick={again}>Refresh</Button><Button variant="outline" onClick={() => navigator.clipboard.writeText(text(src, rows)).then(() => toast(`${plural(rows.length, 'line')} copied`), () => toast.error('Your browser blocked copying. Use Save.'))}>Copy</Button>
      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="outline">Save</Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => one('txt')}>This log as text</DropdownMenuItem><DropdownMenuItem onSelect={() => one('md')}>This log as Markdown</DropdownMenuItem><DropdownMenuItem onSelect={() => one('json')}>This log as JSON</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => every('md')}>Every log as Markdown</DropdownMenuItem><DropdownMenuItem onSelect={() => every('json')}>Every log as JSON</DropdownMenuItem></DropdownMenuContent></DropdownMenu></div></div>
    {!data ? <Loading error={error} /> : !rows.length ? <Empty title="Nothing matches">Try a longer time or another word.</Empty> : src === 'events' ? <div className="rows">{rows.slice(0, 300).map((e) => <div className="set" style={{ minHeight: 0, paddingBlock: 9 }} key={e.id}><span className="soft num w-20 flex-none">{clock(e.ts)}</span><span className="g">{e.message}</span>{e.severity !== 'info' && <Status tone={SEV[e.severity]?.[1] ?? 'none'}>{SEV[e.severity]?.[0]}</Status>}</div>)}</div> : <pre className="log" tabIndex={0}>{rows.join('\n')}</pre>}
    <p className="soft mt-3">{plural(rows.length, 'line')}</p></>
}
