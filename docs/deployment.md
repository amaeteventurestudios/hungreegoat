# Deployment
## Current production (Beelink / Docker)
See `infra/beelink/README.md` for the full picture (Dockerfile, run scripts, systemd
units) and the root `README.md`'s "Installing on a New Computer" section for the step-by-
step path. In short: `apps/control` is bind-mounted into a container built from
`infra/beelink/Dockerfile`; `infra/beelink/systemd/*.service` (portable, `systemctl --user`)
drive the control app, Liquidsoap, the video stream, and the reverse tunnel as four
independent units — restarting one never touches the others. Restart the engine after a
`station.liq` change: `systemctl --user restart hungree-goat-liquidsoap@lofi`.

The panel's source is `apps/control/web` (Vite, React, shadcn/ui). `cd apps/control/web && pnpm install && pnpm build`
writes the finished files to `apps/control/static`, which is committed, so a server never needs Node. Copy
`static/app/` before `static/index.html`: the page names every file by its hash, so it must never point at one that
isn't there yet. `apps/control/static/assets` comes from `apps/control/scripts/sync-brand.sh` (run it after a build,
which empties the folder).

`control.hungreegoat.com` reaches the Beelink through a Cloudflare Tunnel that runs on the Beelink itself
(`infra/beelink/systemd/hungree-goat-control-tunnel.service`), so an operator near the station doesn't go through the
gateway. The tunnel answers `/v1/*` and `/api/internal/*` with 404. Cloudflare refuses request bodies over 100 MB, so
the panel sends big files in pieces to `/api/uploads/{id}` first. `api.` still goes through the gateway below.

Static frontend (`apps/control/static/*`) and Python (`apps/control/hgc/*.py`) are both
bind-mounted and picked up live — static assets on the next request, Python on the next
`systemctl --user restart hungree-goat-control` (it's loaded once into the long-running
process). **The one exception** is a `requirements.txt` change (currently only needed for the
optional YouTube OAuth feature, `docs/youtube-oauth.md`) — that requires rebuilding the image
first: `docker build -f infra/beelink/Dockerfile -t hungree-goat/hgc:latest infra/beelink/`,
*then* restarting `hungree-goat-control`. Rebuilding the image never touches the already-running
video-stream container, which keeps using its already-loaded image until it's itself restarted.

## Pi (legacy / rollback target — not current production)
`infra/pi/deploy.sh` rsyncs `apps/control`, `infra/pi/{bin,liquidsoap}` and `infra/systemd` to `aumanah@pi-node-01`
and restarts the control service (bare-metal venv, not Docker). Kept working and documented specifically so the
original Pi deployment remains a real rollback option. First-time setup and daily operations: `infra/pi/RUNBOOK.md`.

## Public apps (homepage and player)
Both are static sites served by nginx on the gateway since 2026-11-14 (before that they were on Vercel; the
`vercel.json` files are left over from then). If the API can't be reached, the pages still load and say
that track information is unavailable.

To publish the homepage:
1. Build it: `node packages/shared/build.mjs website` → `apps/website/dist`.
2. Back up the folder nginx serves for `hungreegoat.com`.
3. Copy everything except the HTML, then the HTML, so no page ever asks for a file that isn't there yet:
   `rsync -rt --checksum --chmod=D755,F644 --exclude='*.html' apps/website/dist/ <host>:<web root>/`, then
   `rsync -rt --checksum --chmod=F644 apps/website/dist/*.html <host>:<web root>/`.
4. Open the live page at phone and desktop widths, in dark and light.

The homepage has its own stylesheet, `home.css`. The business, privacy and terms pages still use `site.css`
with the shared `tokens.css` and `hg-ui.css`.

Website env: `HG_API_BASE`, `HG_PLAYER_URL`, `HG_HOME_URL`, optional `HG_YOUTUBE_URL` and `HG_X_URL` (the site links only to YouTube and X; the X link stays hidden until this is set). Player (Vite) env: `VITE_HG_API_BASE`, `VITE_HG_HOME_URL`, optional `VITE_HG_YOUTUBE_URL` — defaults point at the production hostnames.
Domains: website → `hungreegoat.com` + `www.hungreegoat.com` (both serve the site); player → `player.hungreegoat.com`.
Assets are content-hashed (`?v=`), HTML is `must-revalidate`, `/assets/*` immutable — no stale-bundle problem.

## Gateway (Hetzner 2.29.28.125, nginx + certbot)
The original gateway (65.21.7.133) is confirmed unreachable and has been replaced; DNS for `api.` and
`control.` now points at 2.29.28.125 (verified 2026-09-15).
1. On the Pi: `infra/gateway/install-pi.sh` (already done — public key in `infra/gateway/tunnel/hg-tunnel.pub`).
2. Create DNS A records for `api.` and `control.` → 2.29.28.125.
3. On the gateway as root: `infra/gateway/install-hetzner.sh` (creates `hgtunnel`, installs the two vhosts, certbot).
4. Verify: `curl https://api.hungreegoat.com/v1/live`; open `https://control.hungreegoat.com` → login page.
- **Read-only admin access** (`hermes-ro`, no sudo beyond `docker ps`/`docker compose ls`) is
  meant to be reached as `ssh hetzner-usg` — the local `~/.ssh/config.d/` alias on the Beelink
  had drifted after this migration (still pointing at the retired 65.21.7.133) and was
  corrected 2026-09-21. If `ssh hetzner-usg` ever times out again, check that alias against
  `hcloud server list` before assuming the host itself is down.
- **Semantic broadcast health**: `https://api.hungreegoat.com/v1/health/broadcast?station=<sid>`
  (see `docs/monitoring-alerts.md`) — proxied the same way as the rest of `/v1/*`, no gateway
  changes needed for it.
