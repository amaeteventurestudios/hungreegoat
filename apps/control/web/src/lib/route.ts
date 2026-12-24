import { useSyncExternalStore } from 'react'
/* The address after # is the page, then what is open in it: #music/playlists/3 */
const read = () => location.hash.replace(/^#\/?/, '')
const ALIAS: Record<string, string> = { dashboard: 'on-air', streams: 'on-air', queue: 'on-air', outputs: 'youtube', schedules: 'schedule', library: 'music', playlists: 'music/playlists', workout: 'music/mixes', skins: 'visuals', broadcast: 'visuals/youtube', monitoring: 'health', alerts: 'health/alerts', logs: 'health/logs', sources: 'settings', metadata: 'settings' }
export const useRoute = () => { const h = useSyncExternalStore((f) => { addEventListener('hashchange', f); return () => removeEventListener('hashchange', f) }, read); return (ALIAS[h] ?? h).split('/') }
export const go = (to: string) => { location.hash = to }
export function toggleTheme() {
  const dark = document.documentElement.classList.toggle('dark')
  try { localStorage.setItem('hgc.theme', dark ? 'dark' : 'light') } catch { /* private window */ }
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#000000' : '#ffffff')
}
