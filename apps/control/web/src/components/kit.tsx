import { useEffect, useState, type ReactNode } from 'react'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'

export function Head({ title, children, right }: { title: string; children?: ReactNode; right?: ReactNode }) {
  return <div className="head"><h1>{title}</h1>{children}{right && <div className="right">{right}</div>}</div>
}

export function Seg<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: [T, string][]; label: string }) {
  return (
    <div className="seg" role="tablist" aria-label={label}>
      {items.map(([v, l]) => <button key={v} type="button" role="tab" aria-selected={v === value} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  )
}

export function SetRow({ title, note, children }: { title: ReactNode; note?: ReactNode; children?: ReactNode }) {
  return <div className="set"><div className="g"><b>{title}</b>{note && <small>{note}</small>}</div>{children && <div className="r">{children}</div>}</div>
}

export function SwitchRow({ title, note, on, onChange, disabled }: { title: string; note?: ReactNode; on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <SetRow title={title} note={note}><Toggle on={on} onChange={onChange} label={title} disabled={disabled} /></SetRow>
}

/** Moves at once, then settles on whatever the station says. */
export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (v: boolean) => unknown; label: string; disabled?: boolean }) {
  const [want, setWant] = useState<boolean | null>(null)
  useEffect(() => setWant(null), [on])
  return <Switch checked={want ?? on} disabled={disabled} aria-label={label} onCheckedChange={async (v) => { setWant(v); await onChange(v); setWant(null) }} />
}

export function Status({ tone, children, className }: { tone: 'ok' | 'bad' | 'wait' | 'none'; children: ReactNode; className?: string }) {
  return <span className={cn('live', { bad: 'off', wait: 'wait', none: 'none', ok: '' }[tone], className)}><i />{children}</span>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><b>{title}</b>{children}</div>
}

export function Loading({ error }: { error?: string }) {
  return <div className="empty" role="status">{error ?? 'Loading'}</div>
}

export function Modal({ open, onClose, title, note, children, wide }: { open: boolean; onClose: () => void; title: string; note?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
      <DialogContent className={cn('max-h-[90dvh] overflow-y-auto', 'outline-none', wide ? 'sm:max-w-3xl' : 'sm:max-w-xl')} onOpenAutoFocus={(e) => { e.preventDefault(); const box = e.currentTarget as HTMLElement; if (!box.contains(document.activeElement)) box.focus() }} {...(note ? {} : { 'aria-describedby': undefined })}>
        <DialogHeader><DialogTitle className="text-xl">{title}</DialogTitle>{note && <DialogDescription>{note}</DialogDescription>}</DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/* Asking first. `ask()` works from anywhere; <Asker/> sits once at the top. */
type Ask = { title: string; note?: string; yes: string; danger?: boolean; done: (v: boolean) => void }
let show: (a: Ask) => void = () => {}
export const ask = (a: Omit<Ask, 'done'>) => new Promise<boolean>((done) => show({ ...a, done }))
export function Asker() {
  const [a, set] = useState<Ask | null>(null)
  const [open, setOpen] = useState(false)
  show = (x) => { set(x); setOpen(true) }
  const end = (v: boolean) => { a?.done(v); setOpen(false) }
  return (
    <AlertDialog open={open} onOpenChange={(v) => { if (!v) end(false) }}>
      <AlertDialogContent {...(a?.note ? {} : { 'aria-describedby': undefined })}>
        <AlertDialogHeader><AlertDialogTitle>{a?.title}</AlertDialogTitle>{a?.note && <AlertDialogDescription>{a.note}</AlertDialogDescription>}</AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => end(true)} variant={a?.danger ? 'destructive' : 'default'}>{a?.yes}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function Secret({ name, label, note, autoComplete, minLength }: { name: string; label: string; note?: string; autoComplete: string; minLength?: number }) {
  const [seen, setSeen] = useState(false)
  return (
    <label className="f w">{label}
      <span className="flex gap-2"><Input name={name} type={seen ? 'text' : 'password'} required minLength={minLength} autoComplete={autoComplete} />
        <Button type="button" variant="outline" onClick={() => setSeen(!seen)}>{seen ? 'Hide' : 'Show'}</Button></span>
      {note && <small>{note}</small>}
    </label>
  )
}

export function Chart({ points, color, target, unit, label }: { points: (number | null)[]; color: string; target?: number; unit: (v: number) => string; label: string }) {
  const seen = points.filter((v): v is number => v != null)
  if (seen.length < 2) return <Empty title="Nothing to draw yet">The line appears once the video has run for a minute.</Empty>
  const top = Math.max(...seen, target ?? 0) * 1.2 || 1
  let d = '', gap = true
  points.forEach((v, i) => { if (v == null) { gap = true; return } d += `${gap ? 'M' : 'L'}${((i / (points.length - 1)) * 1000).toFixed(1)},${(200 - (v / top) * 200).toFixed(1)}`; gap = false })
  const rows = [0, 0.5, 1]
  return (
    <div className="chart" role="img" aria-label={`${label}: now ${unit(seen[seen.length - 1])}, lowest ${unit(Math.min(...seen))}, highest ${unit(Math.max(...seen))}`}>
      <svg viewBox="0 0 1000 200" preserveAspectRatio="none">{rows.map((r) => <line key={r} x1="0" x2="1000" y1={200 * r} y2={200 * r} />)}{target && <line x1="0" x2="1000" y1={200 - (target / top) * 200} y2={200 - (target / top) * 200} strokeDasharray="4 5" style={{ stroke: 'var(--muted-foreground)' }} />}<path d={d} style={{ stroke: color }} /></svg>
      {rows.slice(0, 2).map((r) => <span key={r} style={{ top: `${r * 100}%` }}>{unit(top * (1 - r))}</span>)}
    </div>
  )
}

export function SaveFile(name: string, text: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.append(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
