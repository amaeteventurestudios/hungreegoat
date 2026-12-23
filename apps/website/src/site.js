/* hungreegoat.com homepage: live station data, light/dark switch, phone menu */
(() => {
  const $ = (s, el = document) => el.querySelector(s), $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const h = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const PLAYER = window.HG_PLAYER_URL || 'https://player.hungreegoat.com';
  const STATION = 'lofi';
  $('[data-year]').textContent = new Date().getFullYear();
  $$('.player-link').forEach(a => { a.href = a.dataset.playerStation ? `${PLAYER}/?station=${a.dataset.playerStation}` : PLAYER; });
  if (window.HG_X_URL) $$('.x-link').forEach(a => { a.href = window.HG_X_URL; a.hidden = false; });

  /* light / dark */
  const root = document.documentElement, toggle = $('[data-mode-toggle]');
  function setMode(mode) {
    root.dataset.mode = mode;
    toggle.setAttribute('aria-label', mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    $('meta[name=theme-color]').content = mode === 'dark' ? '#000000' : '#ffffff';
  }
  setMode(root.dataset.mode || 'dark');
  toggle.addEventListener('click', () => { const m = root.dataset.mode === 'dark' ? 'light' : 'dark'; setMode(m); try { localStorage.setItem('hg-mode', m); } catch (e) { /* private browsing */ } });

  /* phone menu */
  const burger = $('[data-menu]'), menu = $('#menu');
  const setMenu = (open) => { menu.classList.toggle('open', open); burger.setAttribute('aria-expanded', String(open)); };
  burger.addEventListener('click', () => setMenu(!menu.classList.contains('open')));
  menu.addEventListener('click', e => { if (e.target.closest('a')) setMenu(false); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') setMenu(false); });

  /* live data */
  const status = (el, cls, text) => { if (!el) return; el.className = 'status ' + cls; $('span', el).textContent = text; };
  const liveEl = $('[data-live]');
  let now = null;
  // Whether YouTube is broadcasting and whether our API can be reached are two different
  // facts. An API outage must never be reported as the broadcast being offline.
  let lastKnownLive = null;
  function render(s) {
    if (!s.ok) {
      if (lastKnownLive === true) status(liveEl, 'on', 'Live on YouTube');
      else if (lastKnownLive === false) status(liveEl, 'off', 'Off air');
      else status(liveEl, 'unknown', 'Connecting');
      now = null;
      $('[data-title]').textContent = lastKnownLive ? 'HUNGREE Goat' : 'Tuning in…';
      $('[data-artist]').textContent = 'Track information temporarily unavailable';
      $('[data-prog]').hidden = true;
      $('[data-upnext]').innerHTML = '<li class="empty">Upcoming tracks temporarily unavailable.</li>';
      return;
    }
    if (s.unchanged && now) { tick(); return; }
    now = s.now; lastKnownLive = !!now.live;
    status(liveEl, now.live ? 'on' : 'off', now.live ? 'Live on YouTube' : 'Off air');
    $('[data-title]').textContent = now.live ? (now.title || 'Untitled') : 'Station is off air';
    $('[data-artist]').textContent = now.live ? [now.artist, now.station].filter(Boolean).join(', ') : '';
    const img = $('[data-art]');
    if (now.artwork && img.dataset.src !== now.artwork) { const n = new Image(), want = now.artwork; n.onload = () => { if (now && now.artwork === want) { img.src = want; img.dataset.src = want; } }; n.src = want; }
    $('[data-prog]').hidden = !(now.live && now.duration); tick();
    $('[data-upnext]').innerHTML = s.upNext.length
      ? s.upNext.slice(0, 5).map(t => `<li><img src="${h(t.artwork)}" alt="" loading="lazy" width="52" height="52"><b>${h(t.title)}</b><span>${HG.fmt(t.duration)}</span></li>`).join('')
      : '<li class="empty">Up next is decided live by the station. Check back in a moment.</li>';
    s.stations.forEach(st => {
      const card = $(`[data-station-card="${st.id}"]`); if (!card) return; const el = $('[data-st-live]', card);
      if (st.status === 'live') status(el, 'on', 'Live now'); else if (st.status === 'coming_soon') status(el, 'off', 'Coming soon'); else status(el, 'off', 'Off air');
      const d = $('[data-st-desc]', card); if (d && st.description) d.textContent = st.description;
    });
  }
  function tick() {
    if (!now || !now.live || !now.duration) return;
    const started = now.started_at ? new Date(now.started_at).getTime() : null;
    const el = Math.max(0, started ? Math.min(now.duration, (Date.now() - started) / 1000) : (now.elapsed || 0));
    $('[data-el]').textContent = HG.fmt(el); $('[data-dur]').textContent = HG.fmt(now.duration);
    $('.rail b').style.transform = `scaleX(${Math.min(1, el / now.duration)})`;
  }
  HG.watch(STATION, render, { every: 6000 });
  setInterval(tick, 1000);
})();
