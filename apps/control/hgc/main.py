"""HUNGREE Goat Control — FastAPI backend.

Everything the browser can do goes through explicit, validated endpoints; there is
no shell passthrough and the Liquidsoap socket is only reachable from this process.
"""
from __future__ import annotations
import asyncio
import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

import hashlib
import shutil
import subprocess
import urllib.error
import urllib.request

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import auth, catalog, config, db, liq, live, metrics, overlay, scheduler, selector, services, youtube_oauth

app = FastAPI(title="HUNGREE Goat Control", docs_url=None, redoc_url=None, openapi_url=None)


@app.middleware("http")
async def _noindex_everywhere(request: Request, call_next):
    """This one process is reachable behind three separate private/operational hostnames
    (control./api./dj.hungreegoat.com — see infra/gateway/nginx/*.conf) and none of them
    should ever appear in search results. The gateway already sets X-Robots-Tag for
    control.*, but robots.txt is not a security boundary and shouldn't be the *only* layer
    — this applies to every response regardless of which hostname routed here, independent
    of whatever the gateway is or isn't configured to add."""
    # control. arrives through a Cloudflare Tunnel with no web server of ours in front, so the
    # HTTPS redirect and these headers, which the gateway used to add, live here.
    host = (request.headers.get("host") or "").split(":")[0]
    if request.headers.get("x-forwarded-proto") == "http" and host.endswith(".hungreegoat.com"):
        return RedirectResponse(str(request.url.replace(scheme="https", netloc=host)), status_code=308)
    response = await call_next(request)
    if host == "control.hungreegoat.com":
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    response.headers["X-Robots-Tag"] = "noindex, nofollow, noarchive, nosnippet, noimageindex"
    return response


@app.get("/robots.txt", include_in_schema=False)
def robots_txt():
    return PlainTextResponse("User-agent: *\nDisallow: /\n")


@app.exception_handler(RequestValidationError)
async def _friendly_validation_error(request: Request, exc: RequestValidationError):
    """The operator UI shows `detail` verbatim in a toast — never leak raw Pydantic
    error objects (field locations, type names) to that surface."""
    first = exc.errors()[0] if exc.errors() else {}
    field = ".".join(str(p) for p in first.get("loc", []) if p not in ("body", "path", "query")) or "request"
    return JSONResponse(status_code=422, content={"detail": f"Invalid {field}: {first.get('msg', 'value not accepted')}"})

# ---------------------------------------------------------------------------
# Runtime state (per station): now playing + last-known health. Persisted history in DB.
NOW: dict[str, dict] = {s: {"title": None, "artist": None, "started_at": None, "track_id": None,
                            "source": None, "kind": None, "filename": None, "duration": None,
                            "artwork": None, "album": None, "genre": None} for s in config.STATION_IDS}
LAST_SILENCE: dict[str, float] = {}
STARTED = time.time()


@app.on_event("startup")
def _startup() -> None:
    config.ensure_dirs()
    live.purge_uploads()
    db.connect()
    auth.bootstrap()
    from . import skins as _skins_mod
    _skins_mod.ensure_seeded()
    _skins_mod.purge_stale_drafts()
    # Runs in the background (an external-URL thumbnail can need a real ffmpeg fetch+decode)
    # so a cold boot with several un-thumbnailed skins never delays Control coming up.
    threading.Thread(target=_skins_mod.backfill_missing_thumbnails, daemon=True).start()
    from . import dj as _dj_mod
    _dj_mod.ensure_dirs()
    _dj_mod.ensure_default_profiles()
    for sid in config.STATION_IDS:
        scheduler.ensure_defaults(sid)
        try:
            catalog.ensure_default_playlists(sid)
            catalog.write_liquidsoap_playlists(sid)
        except OSError as e:   # media drive unusable — keep the control panel up regardless
            db.log_event("critical", "usb", f"Media drive error during startup: {e}", sid)
        if not overlay.overlay_path(sid).exists():
            try:
                overlay.render_idle(sid)
            except Exception as e:
                db.log_event("error", "system", f"overlay render failed: {e}", sid)
    _sync_default_artwork()
    db.log_event("info", "system", "HUNGREE Goat Control backend started")
    threading.Thread(target=_watchdog, daemon=True).start()


def _sync_default_artwork() -> None:
    """The branded default cover ships with the app; keep the media-drive copy (used in
    Liquidsoap annotations and the video overlay) identical to it."""
    try:
        b = config.DEFAULT_ARTWORK_BUNDLED
        d = config.DEFAULT_ARTWORK
        if b.exists() and (not d.exists() or d.stat().st_size != b.stat().st_size):
            if d.exists() and not (config.ARTWORK_DIR / "default-legacy.jpg").exists():
                shutil.copy2(d, config.ARTWORK_DIR / "default-legacy.jpg")
            shutil.copy2(b, d)
            db.log_event("info", "media", "Default track artwork updated to the branded HUNGREE Goat cover")
    except OSError as e:
        db.log_event("warning", "media", f"Could not sync default artwork: {e}")


NTFY_TOPIC_FILE = config.SECRETS_DIR / "ntfy-topic.txt"
_ntfy_topic_cache: dict[str, Any] = {"v": None, "at": 0.0}
_HGC_ALERT_STATE: dict[str, dict] = {}   # sid -> {"bad": bool, "first_bad_at": float | None}


def _ntfy_topic() -> str | None:
    """Cached 60s — this is a local file read, not worth hitting every 15s tick."""
    now = time.time()
    if now - _ntfy_topic_cache["at"] > 60:
        try:
            _ntfy_topic_cache["v"] = NTFY_TOPIC_FILE.read_text().strip() or None
        except OSError:
            _ntfy_topic_cache["v"] = None
        _ntfy_topic_cache["at"] = now
    return _ntfy_topic_cache["v"]


def ntfy_send(title: str, body: str, priority: str = "default") -> bool:
    """Best-effort push via ntfy.sh — see docs/monitoring-alerts.md. Never raises: a
    notification failure must never affect the broadcast or the caller's own request."""
    topic = _ntfy_topic()
    if not topic:
        return False
    try:
        req = urllib.request.Request(f"https://ntfy.sh/{topic}", data=body.encode(), method="POST",
                                      headers={"Title": title, "Priority": priority, "Tags": "hungree-goat"})
        urllib.request.urlopen(req, timeout=10).read()
        return True
    except Exception as e:
        db.log_event("warning", "system", f"ntfy push failed: {e}")
        return False


RESEND_KEY_FILE = config.SECRETS_DIR / "resend-api-key.txt"
EMAIL_FROM = "alerts@hungreegoat.com"
EMAIL_TO = "info@hungreegoat.com"
_resend_key_cache: dict[str, Any] = {"v": None, "at": 0.0}


def _resend_key() -> str | None:
    """Cached 60s, same pattern as _ntfy_topic(). No key file present is the expected,
    honest default state — see docs/monitoring-alerts.md: 'Resend API key required' until
    one is provided, nothing here fabricates a configured state."""
    now = time.time()
    if now - _resend_key_cache["at"] > 60:
        try:
            _resend_key_cache["v"] = RESEND_KEY_FILE.read_text().strip() or None
        except OSError:
            _resend_key_cache["v"] = None
        _resend_key_cache["at"] = now
    return _resend_key_cache["v"]


def email_status() -> dict:
    return {"configured": _resend_key() is not None, "provider": "resend", "from": EMAIL_FROM, "to": EMAIL_TO}


def email_send(subject: str, body: str) -> tuple[bool, str | None]:
    """Best-effort email via the Resend API — never raises, mirrors ntfy_send()'s contract.
    Returns (ok, error). Activates automatically the moment RESEND_KEY_FILE exists; until
    then this is a no-op that reports the precise missing credential, never a silent fake
    success (see docs/monitoring-alerts.md)."""
    key = _resend_key()
    if not key:
        return False, "Resend API key required (~/hungree-goat/secrets/resend-api-key.txt)"
    try:
        payload = json.dumps({"from": EMAIL_FROM, "to": [EMAIL_TO], "subject": subject, "text": body}).encode()
        req = urllib.request.Request("https://api.resend.com/emails", data=payload, method="POST",
                                      headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=10).read()
        return True, None
    except urllib.error.HTTPError as e:
        # Never surface the key; do surface Resend's own reason (e.g. an unverified sender
        # domain) since that's exactly the "domain not yet verified" case docs/monitoring-alerts.md
        # asks to report precisely rather than a generic failure.
        detail = e.read().decode(errors="replace")[:300]
        db.log_event("warning", "system", f"Resend email send failed: HTTP {e.code} {detail}")
        return False, f"Resend rejected the request (HTTP {e.code}) — check sender domain verification"
    except Exception as e:
        db.log_event("warning", "system", f"Resend email send failed: {e}")
        return False, str(e)


ALERT_GRACE_SEC = 1200       # push only once a problem has lasted 20 min (owner rule, 2026-11-16)
EMAIL_ESCALATION_SEC = 1800  # email if still unresolved 30 min in (after the push)


def _notify_hgc_alert_state(sid: str, health: dict, yt_state: dict | None, stream_: dict) -> None:
    """HGC's own internal push, labeled [HGC-Internal] to distinguish it from the two
    independent external/local monitors (see docs/monitoring-alerts.md) — this one can see
    finer-grained internal state (e.g. exactly which pipeline stage failed) but, unlike them,
    goes silent if Beelink itself loses power/network. Complementary, not a replacement.

    Implements the documented escalation ladder's first two tiers: immediate push, then email
    (via Resend, if configured) once an incident has been unresolved for
    EMAIL_ESCALATION_SEC. SMS (tier 3) has no provider configured — see docs/monitoring-alerts.md
    — so it is deliberately not called here; nothing fakes a send that didn't happen."""
    level = health["overall"]["level"]
    bad = level in ("warning", "critical")
    prev = _HGC_ALERT_STATE.get(sid, {"bad": False, "first_bad_at": None, "emailed": False})
    if bad and not prev["bad"]:
        # Grace period: start the clock silently — brief drops that recover on their own send nothing.
        _HGC_ALERT_STATE[sid] = {"bad": True, "first_bad_at": time.time(), "emailed": False, "pushed": False}
    elif bad and prev["bad"]:
        if not prev.get("pushed") and time.time() - prev["first_bad_at"] >= ALERT_GRACE_SEC:
            ntfy_send(f"HUNGREE Goat {level.upper()} [HGC-Internal]",
                       f"{sid}: {health['overall']['title']} — {health['overall']['message']} "
                       f"(for {int((time.time() - prev['first_bad_at']) // 60)}m)",
                       "urgent" if level == "critical" else "default")
            prev["pushed"] = True
            _HGC_ALERT_STATE[sid] = prev
        if prev.get("pushed") and not prev.get("emailed") and time.time() - prev["first_bad_at"] >= EMAIL_ESCALATION_SEC:
            ok, _ = email_send(f"HUNGREE Goat {level.upper()} — unresolved {int(EMAIL_ESCALATION_SEC // 60)}+ min",
                                f"{sid}: {health['overall']['title']} — {health['overall']['message']}\n"
                                f"Unresolved since {time.strftime('%H:%M:%S', time.localtime(prev['first_bad_at']))}.")
            prev["emailed"] = ok   # only mark sent if it actually succeeded — a missing Resend key retries next tick, never silently gives up
            _HGC_ALERT_STATE[sid] = prev
    elif not bad and prev["bad"] and not prev.get("pushed"):
        _HGC_ALERT_STATE[sid] = {"bad": False, "first_bad_at": None, "emailed": False}   # recovered inside the grace period: stay silent
    elif not bad and prev["bad"]:
        dur = time.time() - (prev["first_bad_at"] or time.time())
        fps = stream_.get("fps")
        speed = health.get("speed")
        headline = "YouTube broadcast is live again." if yt_state and yt_state.get("lifecycle_status") == "live" else f"{sid} is healthy again."
        lines = [headline, f"Outage duration: {int(dur // 60)}m {int(dur % 60)}s"]
        if fps is not None:
            lines.append(f"FPS: {fps:.1f}")
        if speed is not None:
            lines.append(f"Realtime speed: {speed:.2f}x")
        if yt_state:
            lines.append(f"YouTube: {(yt_state.get('lifecycle_status') or 'unknown').capitalize()}")
        ntfy_send("HUNGREE Goat RECOVERED [HGC-Internal]", "\n".join(lines), "high")
        _HGC_ALERT_STATE[sid] = {"bad": False, "first_bad_at": None, "emailed": False}


def _watchdog() -> None:
    """Background: push runtime switches to Liquidsoap when it (re)starts, log schedule
    switches and USB problems. Runs every 15s."""
    last_sched: dict[str, Any] = {}
    last_usb = True
    last_repair = 0.0
    synced: dict[str, bool] = {}
    stall: dict[str, list] = {}   # sid -> [last_elapsed, unchanged_since]
    silent_since: dict[str, float] = {}
    last_telemetry_prune = 0.0
    while True:
        try:
            u = metrics.usb()
            usb_ok = u["mounted"] and u.get("writable", False) and not u.get("fs_shutdown")
            if not usb_ok and time.time() - last_repair > 600 and services.usb_repair_available():
                last_repair = time.time()
                db.log_event("warning", "usb", "Drive unusable — running automatic repair (fsck + remount)")
                r = services.usb_repair()
                db.log_event("info" if r["ok"] else "error", "usb", "Automatic repair " + ("started" if r["ok"] else "could not start"), detail=r.get("output"))
            if usb_ok != last_usb:
                if usb_ok:
                    db.log_event("info", "usb", "HUNGREE-GOAT drive mounted and writable")
                    db.resolve_alerts("usb")
                else:
                    db.log_event("critical", "usb", "HUNGREE-GOAT drive unusable: " + (
                        "filesystem in shutdown state after I/O errors — run sudo ~/hungree-goat/bin/hgc-usb-repair.sh"
                        if u.get("fs_shutdown") else u.get("error", "not mounted")))
                last_usb = usb_ok
            for sid in config.STATION_IDS:
                lp = config.RUN_DIR / f"liq-{sid}.log"
                try:
                    if lp.exists() and lp.stat().st_size > 20_000_000:
                        tail = lp.read_bytes()[-2_000_000:]
                        lp.write_bytes(tail)   # Liquidsoap appends; keep the last ~2 MB
                except OSError:
                    pass
                ev = scheduler.evaluate(sid)
                cur = ev["current"]["id"] if ev["current"] else None
                if sid in last_sched and last_sched[sid] != cur:
                    name = ev["current"]["name"] if ev["current"] else "default rotation"
                    db.log_event("info", "schedule", f"Switched to {name}", sid)
                last_sched[sid] = cur
                alive = liq.alive(sid)
                if alive:
                    db.resolve_alerts("stream", sid) if _stream_status(sid).get("state") == "running" else None
                    # Stall guard: audio position must advance while a track is on air.
                    pos = liq.position(sid).get("elapsed")
                    prev = stall.get(sid)
                    if pos is None or prev is None or pos != prev[0]:
                        stall[sid] = [pos, time.time()]
                    elif time.time() - prev[1] > 90 and db.q1("SELECT 1 FROM tracks WHERE station=? AND corrupt=0 LIMIT 1", (sid,)):
                        stall[sid] = [pos, time.time()]
                        db.log_event("critical", "stream", "Audio engine stalled (position frozen 90 s) — restarting Liquidsoap", sid)
                        services.action("liquidsoap", "restart", sid)
                        synced[sid] = False
                        continue
                if alive:
                    _reconcile_now(sid, liq.state(sid))   # so the website knows the song even with no panel open
                    # Output-silence guard: a track is on air but the encoder input is dead silent.
                    rms = liq.rms(sid)
                    if rms is not None and rms < 0.0005 and db.q1("SELECT 1 FROM tracks WHERE station=? AND corrupt=0 LIMIT 1", (sid,)):
                        silent_since.setdefault(sid, time.time())
                        if time.time() - silent_since[sid] > 90:
                            silent_since[sid] = time.time()
                            db.log_event("critical", "silence", "Station output has been silent for 90 s while a track is on air — restarting the audio engine", sid)
                            services.action("liquidsoap", "restart", sid)
                            synced[sid] = False
                            continue
                    else:
                        # Bug fix: a "silence" alert previously had no matching resolve call anywhere
                        # in the codebase (only "usb" and "stream" categories were ever auto-resolved),
                        # so once raised it stayed open/acknowledged forever regardless of recovery —
                        # an operator had to notice and resolve it by hand even though the station had
                        # long since started producing audio again. Mirrors the "stream" category's
                        # existing resolve-on-recovery pattern immediately above.
                        silent_since.pop(sid, None)
                        db.resolve_alerts("silence", sid)
                if alive and not synced.get(sid):
                    _push_settings(sid)
                    synced[sid] = True
                elif not alive:
                    synced[sid] = False
                # Telemetry + YouTube-specific alerting (see docs/monitoring-alerts.md). Kept
                # in its own try/except: a failure here must never take down the USB/schedule/
                # stall handling above, and must certainly never touch Liquidsoap/FFmpeg.
                try:
                    stream_ = _stream_status(sid)
                    st_ = db.get_settings(sid)
                    health = _youtube_health(sid, stream_, st_)
                    db.log_telemetry(sid, {
                        "fps": stream_.get("fps"), "speed": health.get("speed"),
                        "bitrate_kbps": stream_.get("bitrate_kbps"), "drop_frames": stream_.get("drop_frames"),
                        "encoder_state": stream_.get("state"), "liquidsoap_alive": int(alive),
                        "bg_ok": int(next((p["status"] == "ok" for p in health["pipeline"] if p["key"] == "bg"), False)),
                        "youtube_stream_status": None, "youtube_lifecycle_status": None,
                        "overall_level": health["overall"]["level"],
                    })
                    recv = next((p for p in health["pipeline"] if p["key"] == "receive"), None)
                    live_stage = next((p for p in health["pipeline"] if p["key"] == "live"), None)
                    yt_state = youtube_oauth.get_youtube_state(sid)
                    verified_now = bool(yt_state.get("bound") and yt_state.get("connected") and not yt_state.get("error"))
                    if verified_now:
                        if recv and recv["status"] == "err":
                            db.log_event("critical", "youtube_ingest", "YouTube is not receiving the stream (ingest inactive)", sid)
                        else:
                            db.resolve_alerts("youtube_ingest", sid)
                        if yt_state.get("lifecycle_status") in ("complete", "revoked"):
                            db.log_event("warning", "youtube_lifecycle", "YouTube broadcast has ended and cannot resume on its own — bind a replacement broadcast", sid)
                        else:
                            db.resolve_alerts("youtube_lifecycle", sid)
                    _notify_hgc_alert_state(sid, health, yt_state if verified_now else None, stream_)
                except Exception as e:
                    db.log_event("warning", "system", f"telemetry/youtube-alert watchdog step failed: {e}", sid)
            if time.time() - last_telemetry_prune > 3600:
                last_telemetry_prune = time.time()
                db.prune_telemetry()
        except Exception as e:
            db.log_event("warning", "system", f"watchdog: {e}")
        time.sleep(15)


def _push_settings(sid: str) -> None:
    s = db.get_settings(sid)
    for var, key in (("force_fallback", "force_fallback"), ("silence_guard", "silence_guard"),
                     ("live_enabled", "live_mic_enabled"), ("remote_enabled", "live_remote_enabled")):
        try:
            liq.set_var(sid, var, bool(s.get(key)))
        except liq.LiqError:
            pass
    try:
        url = str(s.get("live_remote_url") or "")
        if s.get("live_remote_enabled") and url.startswith(("http://", "https://")):
            liq.command(sid, f"remote.url {url}")
            liq.command(sid, "remote.start")
        else:
            liq.command(sid, "remote.stop")
    except liq.LiqError:
        pass


# ---------------------------------------------------------------------------
# Auth
def current_user(request: Request) -> str:
    user = auth.check(request.cookies.get(auth.COOKIE))
    if not user:
        raise HTTPException(401, "not authenticated")
    return user


def internal_only(request: Request) -> None:
    if request.client and request.client.host not in ("127.0.0.1", "::1"):
        raise HTTPException(403, "internal endpoint")
    if request.headers.get("X-HGC-Token") != auth.internal_token():
        db.log_event("warning", "auth", "internal endpoint called with bad token")
        raise HTTPException(403, "bad token")


class Login(BaseModel):
    username: str
    password: str
    remember: bool = False


def _cookie_domain(request: Request) -> str | None:
    host = (request.headers.get("host") or "").split(":")[0]
    return ".hungreegoat.com" if host.endswith(".hungreegoat.com") else None


def _set_session(request: Request, response: Response, user: str, remember: bool) -> None:
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(auth.COOKIE, auth.issue(user, remember), httponly=True, samesite="lax", secure=secure,
                        max_age=auth.ttl(remember), path="/", domain=_cookie_domain(request))


@app.post("/api/login")
def login(body: Login, request: Request, response: Response):
    ip = request.client.host if request.client else "?"
    if live.login_blocked(ip):
        raise HTTPException(429, "Too many tries. Wait a minute, then try again.")
    if not auth.verify(body.username.strip(), body.password):
        live.login_failed(ip)
        db.log_event("warning", "auth", f"Failed login for '{body.username[:32]}' from {ip}")
        time.sleep(0.8)
        raise HTTPException(401, "invalid credentials")
    # A bare host-only cookie (the default) only ever reaches back whichever exact hostname
    # was signed in on — fine for LAN/IP access, but once behind the gateway it would mean
    # signing in again on dj.hungreegoat.com even though it's the same operator session on
    # the same backend (see apps/dj-studio/NOTICE.md: DJ Studio is designed to share this
    # cookie, not run a second login). Scope it to the whole hungreegoat.com family instead —
    # only when the request actually came in on that domain; an IP/LAN hostname can't take an
    # explicit Domain attribute at all (browsers reject it), so it stays host-only there.
    _set_session(request, response, body.username.strip(), body.remember)
    db.log_event("info", "auth", f"Operator signed in from {ip}")
    return {"ok": True, "user": body.username}


@app.post("/api/logout")
def logout(request: Request, response: Response, user: str = Depends(current_user)):
    # The cookie is scoped to the whole domain, so it can only be removed with the same scope.
    response.delete_cookie(auth.COOKIE, path="/", domain=_cookie_domain(request))
    db.log_event("info", "auth", "Operator signed out")
    return {"ok": True}


@app.get("/api/health")
def health():
    """Unauthenticated liveness probe (used by systemd ordering); reveals nothing."""
    return {"ok": True}


@app.get("/api/me")
def me(user: str = Depends(current_user)):
    return {"user": user}


class PasswordChange(BaseModel):
    current: str
    new: str


@app.post("/api/password")
def change_password(body: PasswordChange, request: Request, response: Response, user: str = Depends(current_user)):
    if not auth.verify(user, body.current):
        raise HTTPException(400, "Current password is incorrect")
    if len(body.new) < 9:
        raise HTTPException(400, "New password must be at least 9 characters")
    if body.new == body.current:
        raise HTTPException(400, "New password must be different from your current password")
    remember = bool((auth.session(request.cookies.get(auth.COOKIE)) or {}).get("r"))
    auth.set_password(user, body.new)
    _set_session(request, response, user, remember)   # every other device is signed out; this one isn't
    try:
        auth.PASSWORD_FILE.unlink()
    except OSError:
        pass
    db.log_event("info", "auth", "Operator password changed")
    return {"ok": True}


# ---------------------------------------------------------------------------
# Internal endpoints used by Liquidsoap (loopback + token only)
@app.get("/api/internal/next", response_class=PlainTextResponse)
def internal_next(station: str, request: Request):
    internal_only(request)
    uri, info = selector.next_uri(station)
    if uri is None:
        return ""
    return uri


class NowPlaying(BaseModel):
    station: str
    filename: str = ""
    title: str = ""
    artist: str = ""
    source: str = "unknown"
    rid: str = ""
    track_id: str = ""
    on_air: str = ""


@app.post("/api/internal/now-playing")
def internal_now_playing(body: NowPlaying, request: Request):
    internal_only(request)
    sid = body.station
    if sid not in config.STATIONS:
        raise HTTPException(400, "unknown station")
    t = None
    if body.track_id.isdigit():
        r = db.q1("SELECT * FROM tracks WHERE id=?", (int(body.track_id),))
        t = dict(r) if r else None
    elif body.filename:
        r = db.q1("SELECT * FROM tracks WHERE path=?", (body.filename,))
        t = dict(r) if r else None
    if body.source == "unknown":   # live/remote inputs carry no annotation
        ls = liq.status(sid)
        body.source = "live" if ls.get("live") == "true" else ("remote" if ls.get("remote") == "true" else "unknown")
    prev = NOW[sid]
    # Replayed metadata (switch resuming a track) or crossfade duplicates: same file and
    # source as what we already have → nothing new happened.
    if prev.get("filename") == body.filename and prev.get("source") == body.source and body.filename:
        return {"ok": True, "duplicate": True}
    now = {
        "title": body.title or (t and t["title"]) or Path(body.filename).stem or "Unknown",
        "artist": body.artist or (t and t["artist"]) or "HUNGREE Goat",
        "album": t["album"] if t else "",
        "genre": t["genre"] if t else config.station(sid)["genre"],
        "filename": body.filename, "track_id": t["id"] if t else None,
        "duration": t["duration"] if t else None, "source": body.source,
        "artwork": (t and t["resolved_artwork"]) or str(config.DEFAULT_ARTWORK),
        "kind": "music", "started_at": time.time(),
    }
    NOW[sid] = now
    if now["track_id"] in selector.SERVED.get(sid, []):
        selector.SERVED[sid].remove(now["track_id"])
    with db.tx() as c:
        c.execute("INSERT INTO play_history(station,track_id,title,artist,filename,started_at,source) VALUES(?,?,?,?,?,?,?)",
                  (sid, now["track_id"], now["title"], now["artist"], body.filename, now["started_at"], body.source))
        if t:
            c.execute("UPDATE tracks SET play_count=play_count+1, last_played=? WHERE id=?", (now["started_at"], t["id"]))
        c.execute("DELETE FROM play_history WHERE id < (SELECT COALESCE(MAX(id),0) FROM play_history) - 5000")
    src_label = {"main": "", "backup": " [backup playlist]", "emergency": " [emergency loop]",
                 "live": " [LIVE INPUT]", "remote": " [remote input]"}.get(body.source, f" [{body.source}]")
    db.log_event("info", "track", f"Now playing: {now['title']} — {now['artist']}{src_label}", sid)
    if prev.get("source") != body.source and prev.get("source") is not None:
        sev = "warning" if body.source in ("backup", "emergency") else "info"
        db.log_event(sev, "fallback", f"Source changed: {prev.get('source')} → {body.source}", sid)
    if db.get_setting(sid, "artwork_sync", True):
        try:
            overlay.render(sid, now["title"], now["artist"], now["album"] or "", now["artwork"])
        except Exception as e:
            db.log_event("error", "system", f"overlay render failed: {e}", sid)
    return {"ok": True}


class InternalEvent(BaseModel):
    station: str
    severity: str = "info"
    category: str = "system"
    message: str


@app.post("/api/internal/event")
def internal_event(body: InternalEvent, request: Request):
    internal_only(request)
    if body.category == "silence":
        # debounce: blank.detect can fire repeatedly
        if time.time() - LAST_SILENCE.get(body.station, 0) < 60:
            return {"ok": True, "debounced": True}
        LAST_SILENCE[body.station] = time.time()
    db.log_event(body.severity, body.category, body.message[:500], body.station)
    return {"ok": True}


# ---------------------------------------------------------------------------
# Status assembly
def _stream_status(sid: str) -> dict:
    p = config.RUN_DIR / f"stream-{sid}.json"
    try:
        d = json.loads(p.read_text())
        # stale if the supervisor hasn't written for a while
        d["stale"] = (time.time() - p.stat().st_mtime) > 20
        if d.get("state") != "stopped" and not services.state("stream", sid)["active"]:
            d["state"] = "stopped"; d["stale"] = False   # unit is down: the file is history
        if d.get("state") == "running" and d.get("target") == "youtube" and not d["stale"] and (d.get("uptime_sec") or 0) > 20:
            last = db.get_setting(sid, "youtube_last_connected")
            if not last or time.time() - last > 60:
                db.set_setting(sid, "youtube_last_connected", time.time())
        return d
    except Exception:
        return {"state": "stopped", "stale": True}


def _parse_speed(v) -> float | None:
    """FFmpeg's -progress speed is like '1.02x' (or 'N/A'); returns the numeric multiplier."""
    if not v:
        return None
    try:
        return float(str(v).rstrip("x"))
    except ValueError:
        return None


def _youtube_configured(sid: str) -> bool:
    p = Path(config.station(sid)["youtube_secret"])
    if not p.exists():
        return False
    for line in p.read_text().splitlines():
        if line.strip().startswith("YOUTUBE_STREAM_KEY=") and len(line.split("=", 1)[1].strip()) > 4:
            return True
    return False


def _sync_now_from_liq(sid: str) -> None:
    """After a backend restart, rebuild now-playing from what Liquidsoap says is on air."""
    md = liq.on_air_metadata(sid)
    if not md:
        return
    tid = md.get("hgc_track_id")
    t = db.q1("SELECT * FROM tracks WHERE id=?", (int(tid),)) if tid and tid.isdigit() else None
    NOW[sid] = {
        "title": md.get("title") or (t and t["title"]) or Path(md.get("filename", "")).stem or "Unknown",
        "artist": md.get("artist") or (t and t["artist"]) or "HUNGREE Goat",
        "album": (t and t["album"]) or md.get("album", ""), "genre": (t and t["genre"]) or config.station(sid)["genre"],
        "filename": md.get("filename"), "track_id": t["id"] if t else None, "duration": t["duration"] if t else None,
        "source": md.get("hgc_source", "unknown"), "artwork": (t and t["resolved_artwork"]) or str(config.DEFAULT_ARTWORK),
        "kind": "music", "started_at": None,
    }
    if db.get_setting(sid, "artwork_sync", True):
        try:
            overlay.render(sid, NOW[sid]["title"], NOW[sid]["artist"], NOW[sid]["album"] or "", NOW[sid]["artwork"])
        except Exception:
            pass


def _reconcile_now(sid: str, state: dict) -> None:
    """The on_metadata callback can be swallowed during a switch transition; the engine's
    actual current request is authoritative. Rebuild NOW when they disagree."""
    src = state.get("on_air_source") or NOW[sid].get("source")
    if state.get("live") is True:      # a live input is connected and has priority: no track metadata exists
        if NOW[sid].get("source") != "live":
            prev_src = NOW[sid].get("source")
            NOW[sid] = {"title": "Live from this device", "artist": "HUNGREE Goat DJ", "album": "", "genre": config.station(sid)["genre"],
                        "filename": None, "track_id": None, "duration": None, "source": "live", "artwork": str(config.DEFAULT_ARTWORK),
                        "kind": "live", "started_at": time.time()}
            db.log_event("warning", "fallback", f"Source changed: {prev_src} → live (DJ input on air)", sid)
            try:
                overlay.render(sid, "Live", "HUNGREE Goat DJ", "Live from the studio", None, kind="live")
            except Exception:
                pass
        return
    if NOW[sid].get("title") is None:
        # Just started: take the song already on air as it is. Announcing it as a new one would
        # log it as played twice and move the YouTube visuals on in the middle of a song.
        _sync_now_from_liq(sid)
        src = state.get("on_air_source") or NOW[sid].get("source")
        NOW[sid]["source"] = src
    if NOW[sid].get("source") == "live":
        NOW[sid]["source"] = None   # live ended: fall through and rebuild from the engine's current request
    cur = state.get("main_current") if src == "main" else state.get("backup_current") if src == "backup" else None
    if cur and str(cur).isdigit() and NOW[sid].get("track_id") != int(cur):
        t = db.q1("SELECT * FROM tracks WHERE id=?", (int(cur),))
        if t:
            internal_now_playing(NowPlaying(station=sid, filename=t["path"], title=t["title"], artist=t["artist"], source=src,
                                            track_id=str(t["id"])), _LocalRequest())
    elif NOW[sid].get("title") is None:
        _sync_now_from_liq(sid)


class _LocalRequest:
    """Minimal stand-in so the internal handler's loopback/token check passes for in-process calls."""
    client = type("c", (), {"host": "127.0.0.1"})()
    headers = {}

    def __init__(self):
        self.headers = {"X-HGC-Token": auth.internal_token()}


def station_status(sid: str) -> dict:
    st = config.station(sid)
    ls = liq.status(sid)
    liq_alive = "uptime" in ls
    if liq_alive:
        _reconcile_now(sid, ls_full := liq.state(sid))
    now = dict(NOW[sid])
    pos = liq.position(sid) if liq_alive else {}
    remaining = pos.get("remaining")
    elapsed = pos.get("elapsed")
    if elapsed is None and now.get("started_at"):
        elapsed = time.time() - now["started_at"]
    if now.get("duration") and elapsed is not None:
        elapsed = min(elapsed, now["duration"])
        remaining = max(0.0, now["duration"] - elapsed)
    stream = _stream_status(sid)
    svc_liq = services.state("liquidsoap", sid)
    svc_str = services.state("stream", sid)
    settings = db.get_settings(sid)
    sched = scheduler.evaluate(sid)
    queue = selector.upcoming(sid)
    prepared = selector.prepared(sid) if liq_alive else []
    lib = db.q1("SELECT COUNT(*) n, COALESCE(SUM(duration),0) d, COALESCE(SUM(size),0) b FROM tracks WHERE station=? AND corrupt=0", (sid,))
    source = now.get("source") if liq_alive else None
    source_label = {"main": "Scheduled playlist", "backup": "Backup playlist", "emergency": "Emergency loop",
                    "live": "Live input", "remote": "Remote input"}.get(source or "", "—")
    on_air = liq_alive and stream.get("state") == "running" and stream.get("target") == "youtube" and not stream.get("stale")
    fallback_state = {
        "forced": bool(settings.get("force_fallback")),
        "primary": {"name": "Scheduled playlist", "state": "active" if source == "main" else ("ready" if ls.get("main") == "true" else "unavailable")},
        "backup": {"name": "Chill Fallback Mix", "state": "active" if source == "backup" else ("ready" if ls.get("backup") == "true" else "unavailable")},
        "emergency": {"name": "Emergency loop (/fallback)", "state": "active" if source == "emergency" else ("ready" if ls.get("emergency") == "true" else "empty")},
        "silence": {"name": "Silence failover", "state": "enabled" if settings.get("silence_guard") else "disabled",
                    "detail": "Skip after 12 s of silence"},
    }
    return {
        "id": sid, "name": st["name"], "short": st["short"], "genre": st["genre"], "tags": st["tags"],
        "liquidsoap": {"alive": liq_alive, **ls, "service": svc_liq},
        "stream": {**stream, "service": svc_str, "youtube_configured": _youtube_configured(sid),
                   "output_target": settings.get("output_target")},
        "on_air": on_air,
        "audio_running": liq_alive,
        "now_playing": {**now, "elapsed": elapsed, "remaining": remaining, "source_label": source_label},
        "schedule": sched, "queue": queue, "queue_depth": len(queue), "prepared": prepared, "planned": selector.planned(sid),
        "settings": settings, "fallback": fallback_state,
        "library": {"tracks": lib["n"], "duration": lib["d"], "bytes": lib["b"], "empty": lib["n"] == 0},
        "live": {"mic_enabled": settings.get("live_mic_enabled"), "remote_enabled": settings.get("live_remote_enabled"),
                 "remote_url": settings.get("live_remote_url"), "mic_ready": ls.get("live") == "true",
                 "remote_ready": ls.get("remote") == "true", "live_port": st["live_port"]},
    }


_SNAP: dict[str, Any] = {"v": None, "at": 0.0}


def _snapshot() -> dict:
    """metrics.snapshot() writes a test file to the media drive each time, and the watchdog
    already does that every 15 s, so the panel reuses one reading for 10 s."""
    if _SNAP["v"] is None or time.time() - _SNAP["at"] > 10:
        _SNAP.update(v=metrics.snapshot(), at=time.time())
    return _SNAP["v"]


@app.get("/api/live")
def live_state(station: str = "lofi", user: str = Depends(current_user)):
    """The one request the panel makes while it is open (see hgc/live.py)."""
    s = station_status(_sid(station))
    sys_ = _snapshot()
    counts = db.q1("SELECT COALESCE(SUM(severity IN ('critical','error')),0) bad, COALESCE(SUM(severity='warning'),0) warn "
                   "FROM alerts WHERE state='open'")   # one the operator has marked as seen no longer nags
    others = [{"id": i, "short": config.station(i)["short"],
               "tracks": db.q1("SELECT COUNT(*) n FROM tracks WHERE station=? AND corrupt=0", (i,))["n"]} for i in config.STATION_IDS]
    return {"ts": time.time(), "tz": time.strftime("%Z"), "utc_offset_min": int(time.localtime().tm_gmtoff / 60),
            "assets": _asset_version(), "station": s, "stations": others,
            "today": scheduler.today(station), "alerts": {"bad": counts["bad"], "warn": counts["warn"]},
            "visual": broadcast_mod.current_state(station),
            "system": {"cpu": sys_["cpu_percent"], "ram": sys_["ram"], "temp_c": sys_["temp_c"], "disk": sys_["root_disk"],
                       "drive": sys_["usb"], "load": sys_["load"], "cores": sys_["cores"], "host": sys_["hostname"],
                       "uptime_sec": sys_["uptime_sec"]},
            "health": _health(sys_, {station: s}), "control_uptime_sec": int(time.time() - STARTED)}


@app.put("/api/uploads/{uid}")
async def upload_chunk(uid: str, request: Request, offset: int = 0, user: str = Depends(current_user)):
    data = bytearray()
    async for part in request.stream():
        data += part
        if len(data) > live.CHUNK_MAX:
            raise HTTPException(413, "chunk too large")
    try:
        return {"size": await asyncio.to_thread(live.add_chunk, uid, offset, bytes(data))}
    except ValueError as e:
        raise HTTPException(400, str(e))


def _incoming(file: UploadFile | None, upload_id: str | None, filename: str | None):
    """The file itself, or one already sent in chunks to /api/uploads/{id}."""
    if file is not None:
        return file
    try:
        return live.StoredUpload(upload_id or "", filename or "")
    except (KeyError, ValueError):
        raise HTTPException(400, "The upload did not arrive in full. Try again.")


@app.get("/api/overview")
def overview(user: str = Depends(current_user)):
    sys_ = metrics.snapshot()
    stations = {sid: station_status(sid) for sid in config.STATION_IDS}
    events = db.rows(db.q("SELECT * FROM events ORDER BY id DESC LIMIT 40"))
    ctrl = services.state("control")
    health = _health(sys_, stations)
    return {"ts": time.time(), "system": sys_, "stations": stations, "events": events, "health": health,
            "control": {"uptime_sec": int(time.time() - STARTED), "service": ctrl}}


def _health(sys_: dict, stations: dict) -> dict:
    checks = []
    def add(name, ok, detail, level="warning"):
        checks.append({"name": name, "ok": bool(ok), "detail": detail, "level": "ok" if ok else level})
    u = sys_["usb"]
    add("USB drive", u["mounted"] and u.get("writable") and not u.get("fs_shutdown"),
        ("I/O ERROR — needs repair" if u.get("fs_shutdown") or u.get("error") else config.MEDIA.as_posix()), "critical")
    add("CPU", sys_["cpu_percent"] < 85, f"{sys_['cpu_percent']:.0f}% load {sys_['load'][0]}")
    add("Memory", sys_["ram"]["percent"] < 90, f"{sys_['ram']['percent']:.0f}% used")
    add("Temperature", (sys_["temp_c"] or 0) < 75, f"{sys_['temp_c']:.1f} °C" if sys_["temp_c"] else "n/a")
    if sys_["throttle"].get("ok") is not None:   # only a Raspberry Pi can answer this one
        add("Power/throttle", sys_["throttle"]["ok"], sys_["throttle"].get("raw") or "n/a")
    add("Disk (HUNGREE-GOAT)", sys_["usb"].get("percent", 0) < 92, f"{sys_['usb'].get('percent', 0)}% used")
    for sid, s in stations.items():
        if s["library"]["empty"]:
            continue  # a station waiting for media is not a fault
        add(f"{s['short']} audio", s["liquidsoap"]["alive"], "Liquidsoap " + ("running" if s["liquidsoap"]["alive"] else "down"), "error")
        stream = s["stream"]
        if stream.get("output_target") in ("youtube", "local"):
            ok = stream.get("state") == "running" and not stream.get("stale")
            add(f"{s['short']} video", ok, f"FFmpeg {stream.get('state', 'stopped')}"
                + (f", {stream.get('fps', 0):.0f} fps" if ok and stream.get('fps') else ""), "error")
    nominal = all(c["ok"] for c in checks)
    return {"nominal": nominal, "checks": checks, "usb_repair_available": services.usb_repair_available()}


@app.get("/api/system")
def system(user: str = Depends(current_user)):
    return metrics.snapshot()


@app.post("/api/system/usb-repair")
def usb_repair(user: str = Depends(current_user)):
    if not services.usb_repair_available():
        raise HTTPException(409, "repair helper not installed — run sudo ~/hungree-goat/bin/hgc-usb-repair.sh on the Pi")
    db.log_event("warning", "usb", "Operator requested USB drive repair (runs detached; playback stops during fsck)")
    r = services.usb_repair()
    if not r["ok"]:
        db.log_event("error", "usb", "USB repair could not be started", detail=r.get("output"))
    return r


@app.get("/api/system/usb-repair")
def usb_repair_status(user: str = Depends(current_user)):
    return {"running": services.repair_running(), "log": services.repair_log(60)}


@app.get("/api/stations")
def stations(user: str = Depends(current_user)):
    return {sid: station_status(sid) for sid in config.STATION_IDS}


@app.get("/api/stations/{sid}")
def station_one(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    return station_status(sid)


def _safe_playlists(sid: str) -> None:
    try:
        catalog.write_liquidsoap_playlists(sid)
    except OSError as e:
        db.log_event("error", "usb", f"Could not write fallback playlist: {e}", sid)


def _sid(sid: str) -> str:
    if sid not in config.STATIONS:
        raise HTTPException(404, "unknown station")
    return sid


# ---------------------------------------------------------------------------
# Playback controls
@app.get("/api/stations/{sid}/meter")
def meter(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    v = liq.rms(sid)
    return {"rms": v, "db": (20 * __import__("math").log10(v) if v and v > 0 else None)}


@app.post("/api/stations/{sid}/skip")
def skip(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    try:
        if liq.queue_len(sid) == 0:
            liq.wait_ready(sid, 2.0)   # never skip into an empty queue (that would trigger the fallback)
        r = liq.skip(sid)
    except liq.LiqError as e:
        raise HTTPException(503, f"Liquidsoap unavailable: {e}")
    db.log_event("info", "track", "Operator skipped track", sid)
    return {"ok": True, "result": r}


class FallbackBody(BaseModel):
    force: bool


@app.post("/api/stations/{sid}/fallback")
def set_fallback(sid: str, body: FallbackBody, user: str = Depends(current_user)):
    _sid(sid)
    db.set_setting(sid, "force_fallback", body.force)
    try:
        liq.set_var(sid, "force_fallback", body.force)
    except liq.LiqError as e:
        db.log_event("warning", "fallback", f"Fallback toggle stored but Liquidsoap unreachable: {e}", sid)
    db.log_event("warning" if body.force else "info", "fallback",
                 "Operator forced fallback source" if body.force else "Operator released fallback; automation resumed", sid)
    return {"ok": True, "force": body.force}


class SettingsBody(BaseModel):
    settings: dict[str, Any]


SETTING_KEYS = set(db.DEFAULT_SETTINGS)


@app.post("/api/stations/{sid}/settings")
def set_settings(sid: str, body: SettingsBody, user: str = Depends(current_user)):
    _sid(sid)
    changed = []
    for k, v in body.settings.items():
        if k not in SETTING_KEYS or k == "sequential_cursor":
            raise HTTPException(400, f"unknown setting {k}")
        if k == "crossfade_sec":
            v = max(0.0, min(15.0, float(v)))
        if k in ("shuffle", "sequential"):
            v = bool(v)
        if k == "output_target" and v not in ("youtube", "local", "none"):
            raise HTTPException(400, "bad output target")
        if k == "public_up_next_count":
            v = int(v)
            if v not in (3, 5, 10):
                raise HTTPException(400, "Public Up Next Count must be 3, 5 or 10")
        db.set_setting(sid, k, v)
        changed.append(k)
        if k == "shuffle" and v:
            db.set_setting(sid, "sequential", False)
        if k == "sequential" and v:
            db.set_setting(sid, "shuffle", False)
    _push_settings(sid)
    db.log_event("info", "system", "Playback rules updated: " + ", ".join(changed), sid)
    return {"ok": True, "settings": db.get_settings(sid)}


# ---------------------------------------------------------------------------
# Services / streams
@app.post("/api/stations/{sid}/stream/{act}")
def stream_action(sid: str, act: str, user: str = Depends(current_user)):
    _sid(sid)
    if act not in services.ALLOWED_ACTIONS:
        raise HTTPException(400, "bad action")
    if act == "start" and db.q1("SELECT 1 FROM tracks WHERE station=? AND corrupt=0 LIMIT 1", (sid,)) is None:
        raise HTTPException(409, "station library is empty — add media before streaming")
    r = services.action("stream", act, sid)
    db.log_event("info" if r["ok"] else "error", "stream", f"Operator {act} video stream" + ("" if r["ok"] else f" FAILED: {r['stderr']}"), sid)
    return r


@app.post("/api/stations/{sid}/liquidsoap/{act}")
def liq_action(sid: str, act: str, user: str = Depends(current_user)):
    _sid(sid)
    r = services.action("liquidsoap", act, sid)
    db.log_event("info" if r["ok"] else "error", "stream", f"Operator {act} audio engine" + ("" if r["ok"] else f" FAILED: {r['stderr']}"), sid)
    return r


@app.post("/api/stations/{sid}/restart-all")
def restart_all(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    a = services.action("liquidsoap", "restart", sid)
    b = services.action("stream", "restart", sid)
    db.log_event("info", "stream", "Operator restarted audio engine and video stream", sid)
    return {"liquidsoap": a, "stream": b}


@app.get("/api/stations/{sid}/preview.jpg")
def preview(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    p = config.RUN_DIR / f"preview-{sid}.jpg"
    if not p.exists():
        raise HTTPException(404, "no preview yet")
    return FileResponse(p, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@app.get("/api/stations/{sid}/overlay.png")
def overlay_png(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    p = overlay.overlay_path(sid)
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="image/png", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------------------
# Queue
class QueueAdd(BaseModel):
    track_id: int
    play_next: bool = False


@app.get("/api/stations/{sid}/queue")
def get_queue(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    return selector.upcoming(sid, 50)


@app.post("/api/stations/{sid}/queue")
def add_queue(sid: str, body: QueueAdd, user: str = Depends(current_user)):
    _sid(sid)
    t = db.q1("SELECT * FROM tracks WHERE id=? AND station=? AND corrupt=0", (body.track_id, sid))
    if not t:
        raise HTTPException(404, "track not found in this station")
    if body.play_next:
        m = db.q1("SELECT MIN(position) p FROM queue WHERE station=?", (sid,))
        pos = (m["p"] - 1) if m and m["p"] is not None else 0
    else:
        m = db.q1("SELECT MAX(position) p FROM queue WHERE station=?", (sid,))
        pos = (m["p"] + 1) if m and m["p"] is not None else 0
    with db.tx() as c:
        c.execute("INSERT INTO queue(station,track_id,position,requested_by,added_at) VALUES(?,?,?,?,?)",
                  (sid, body.track_id, pos, user, time.time()))
    if body.play_next:
        try:
            # Drop the prefetched requests so this one is genuinely next; anything that was an
            # operator request goes straight back to the head of the queue behind it.
            dropped = liq.requeue(sid)
            served = selector.SERVED.get(sid, [])
            with db.tx() as c:
                for i, d in enumerate(d for d in dropped if d in served and d != body.track_id):
                    c.execute("INSERT INTO queue(station,track_id,position,requested_by,added_at) VALUES(?,?,?,?,?)",
                              (sid, d, pos + 0.5 + i * 0.01, "requeued", time.time()))
                    served.remove(d)
            liq.wait_ready(sid)   # the replacement request must be resolved before any skip
        except liq.LiqError as e:
            db.log_event("warning", "queue", f"Play-next queued but Liquidsoap unreachable: {e}", sid)
    db.log_event("info", "queue", ("Play next: " if body.play_next else "Queued: ") + t["title"], sid)
    return {"ok": True, "queue": selector.upcoming(sid, 50)}


@app.delete("/api/stations/{sid}/queue/{qid}")
def del_queue(sid: str, qid: int, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        c.execute("DELETE FROM queue WHERE id=? AND station=?", (qid, sid))
    return {"ok": True, "queue": selector.upcoming(sid, 50)}


@app.post("/api/stations/{sid}/queue/clear")
def clear_queue(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        n = c.execute("DELETE FROM queue WHERE station=?", (sid,)).rowcount
    db.log_event("info", "queue", f"Queue cleared ({n} items)", sid)
    return {"ok": True, "removed": n}


class QueueMove(BaseModel):
    order: list[int]


@app.post("/api/stations/{sid}/queue/reorder")
def reorder_queue(sid: str, body: QueueMove, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        for i, qid in enumerate(body.order):
            c.execute("UPDATE queue SET position=? WHERE id=? AND station=?", (i, qid, sid))
    return {"ok": True, "queue": selector.upcoming(sid, 50)}


@app.post("/api/stations/{sid}/queue/planned/{index}/remove")
def remove_planned(sid: str, index: int, user: str = Depends(current_user)):
    """Drop one pick from the rotation planning horizon (selector.PLAN) — never touches
    Liquidsoap's already-prepared track or the operator queue. The next planning cycle
    refills the horizon naturally, so this is always safe to click."""
    _sid(sid)
    lst = selector.PLAN.get(sid, [])
    if not (0 <= index < len(lst)):
        raise HTTPException(404, "That planned track is no longer there — it may have already played.")
    removed = lst.pop(index)
    return {"ok": True, "removed": removed.get("title"), "planned": selector.planned(sid)}


# ---------------------------------------------------------------------------
# Library
@app.get("/api/library")
def library(station: str | None = None, q: str = "", page: int = 1, per_page: int = 60, sort: str = "title",
            user: str = Depends(current_user)):
    where, params = ["1=1"], []
    if station:
        where.append("station=?"); params.append(_sid(station))
    if q:
        where.append("(title LIKE ? OR artist LIKE ? OR album LIKE ? OR filename LIKE ?)")
        params += [f"%{q}%"] * 4
    order = {"title": "title COLLATE NOCASE", "artist": "artist COLLATE NOCASE", "duration": "duration DESC",
             "plays": "play_count DESC", "recent": "last_played DESC"}.get(sort, "title COLLATE NOCASE")
    total = db.q1(f"SELECT COUNT(*) n FROM tracks WHERE {' AND '.join(where)}", tuple(params))["n"]
    rows = db.rows(db.q(f"SELECT id,station,filename,title,artist,album,genre,duration,codec,format,bitrate,sample_rate,"
                        f"channels,size,artwork_source,embedded_artwork,external_artwork,loudness_i,replaygain_db,enabled,corrupt,"
                        f"play_count,last_played,dj_bpm,dj_key,dj_energy FROM tracks WHERE {' AND '.join(where)} ORDER BY {order} LIMIT ? OFFSET ?",
                        tuple(params) + (per_page, (page - 1) * per_page)))
    return {"total": total, "page": page, "per_page": per_page, "tracks": rows}


class TrackPatch(BaseModel):
    enabled: bool | None = None
    title: str | None = None
    artist: str | None = None
    album: str | None = None
    genre: str | None = None


@app.patch("/api/library/{tid}")
def patch_track(tid: int, body: TrackPatch, user: str = Depends(current_user)):
    t = db.q1("SELECT * FROM tracks WHERE id=?", (tid,))
    if not t:
        raise HTTPException(404)
    sets, params = [], []
    for k in ("enabled", "title", "artist", "album", "genre"):
        v = getattr(body, k)
        if v is not None:
            sets.append(f"{k}=?"); params.append(int(v) if k == "enabled" else v.strip()[:200])
    if sets:
        with db.tx() as c:
            c.execute(f"UPDATE tracks SET {', '.join(sets)}, updated_at=? WHERE id=?", tuple(params) + (time.time(), tid))
        db.log_event("info", "media", f"Track updated: {t['title']} ({', '.join(sets)})", t["station"])
        _safe_playlists(t["station"])
    return dict(db.q1("SELECT * FROM tracks WHERE id=?", (tid,)))


def _safe_image(p: Path | None, w: int | None = None):
    """Serve an image from the media drive; on any I/O problem fall back to the bundled mark."""
    if w is not None and w not in live.WIDTHS:
        raise HTTPException(400, "bad width")
    for cand in (p, config.DEFAULT_ARTWORK):
        try:
            if cand and cand.is_file():
                small = live.thumb(cand, w) if w else None
                if small:
                    return FileResponse(small, media_type="image/webp", headers={"Cache-Control": "private, max-age=86400"})
                return FileResponse(cand, headers={"Cache-Control": "max-age=3600"})
        except OSError:
            continue
    return FileResponse(config.STATIC_DIR / "assets" / "img" / "logo-placeholder.svg", media_type="image/svg+xml")


@app.get("/api/library/{tid}/artwork")
def track_artwork(tid: int, w: int | None = None, user: str = Depends(current_user)):
    t = db.q1("SELECT resolved_artwork FROM tracks WHERE id=?", (tid,))
    return _safe_image(Path(t["resolved_artwork"]) if t and t["resolved_artwork"] else None, w)


@app.get("/api/artwork/default")
def default_artwork(w: int | None = None, user: str = Depends(current_user)):
    return _safe_image(None, w)


_scan_lock = threading.Lock()
SCAN_STATE = {"running": False, "result": None, "started": None}


@app.post("/api/library/rescan")
def rescan(user: str = Depends(current_user)):
    if not _scan_lock.acquire(blocking=False):
        return {"ok": False, "running": True}

    def run():
        try:
            SCAN_STATE.update(running=True, started=time.time())
            res = {}
            for sid in config.STATION_IDS:
                res[sid] = catalog.scan_station(sid, loudness=True)
                catalog.ensure_default_playlists(sid)
                catalog.write_liquidsoap_playlists(sid)
            SCAN_STATE["result"] = res
            db.log_event("info", "media", "Library rescan complete: " + ", ".join(f"{k}: {v['scanned']} files" for k, v in res.items()))
        except Exception as e:
            db.log_event("error", "media", f"Library rescan failed: {e}")
        finally:
            SCAN_STATE["running"] = False
            _scan_lock.release()
    threading.Thread(target=run, daemon=True).start()
    db.log_event("info", "media", "Library rescan started")
    return {"ok": True, "running": True}


@app.get("/api/library/rescan")
def rescan_status(user: str = Depends(current_user)):
    return SCAN_STATE


@app.get("/api/media/summary")
def media_summary(user: str = Depends(current_user)):
    out = {}
    for sid in config.STATION_IDS:
        r = db.q1("SELECT COUNT(*) n, COALESCE(SUM(size),0) b, COALESCE(SUM(duration),0) d, "
                  "SUM(artwork_source='external') ext, SUM(artwork_source='embedded') emb, SUM(artwork_source='default') def_, "
                  "SUM(corrupt) corrupt, SUM(enabled=0) disabled FROM tracks WHERE station=?", (sid,))
        fmts = db.rows(db.q("SELECT format, codec, sample_rate, COUNT(*) n FROM tracks WHERE station=? GROUP BY 1,2,3", (sid,)))
        out[sid] = {**dict(r), "formats": fmts}
    out["animation"] = catalog.probe_video(config.LOOP_SOURCE)
    out["animation_720"] = catalog.probe_video(config.LOOP_720)
    out["default_artwork"] = config.DEFAULT_ARTWORK.exists()
    return out


# ---------------------------------------------------------------------------
# Playlists
@app.get("/api/stations/{sid}/playlists")
def playlists(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    rows = db.rows(db.q("SELECT p.*, (SELECT COUNT(*) FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id "
                        "WHERE pt.playlist_id=p.id AND t.corrupt=0) AS track_count, "
                        "(SELECT COALESCE(SUM(t.duration),0) FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id "
                        "WHERE pt.playlist_id=p.id) AS duration FROM playlists p WHERE p.station=? ORDER BY p.kind='music' DESC, p.id", (sid,)))
    for p in rows:
        p["covers"] = [t["track_id"] for t in db.q("SELECT track_id FROM playlist_tracks WHERE playlist_id=? ORDER BY position LIMIT 4", (p["id"],))]
    return rows


class PlaylistBody(BaseModel):
    name: str
    description: str = ""
    mode: str = "shuffle"
    kind: str = "music"
    enabled: bool = True


def _slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40] or "playlist"


@app.post("/api/stations/{sid}/playlists")
def create_playlist(sid: str, body: PlaylistBody, user: str = Depends(current_user)):
    _sid(sid)
    if body.kind not in ("music", "jingles", "station_ids", "fallback", "workout"):
        raise HTTPException(400, "bad kind")
    slug = _slug(body.name)
    if db.q1("SELECT 1 FROM playlists WHERE station=? AND slug=?", (sid, slug)):
        raise HTTPException(409, "a playlist with that name exists")
    with db.tx() as c:
        c.execute("INSERT INTO playlists(station,slug,name,description,kind,mode,enabled) VALUES(?,?,?,?,?,?,?)",
                  (sid, slug, body.name.strip()[:80], body.description[:300], body.kind, body.mode, int(body.enabled)))
    db.log_event("info", "media", f"Playlist created: {body.name}", sid)
    return playlists(sid, user)


@app.put("/api/stations/{sid}/playlists/{pid}")
def update_playlist(sid: str, pid: int, body: PlaylistBody, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        c.execute("UPDATE playlists SET name=?, description=?, mode=?, enabled=? WHERE id=? AND station=?",
                  (body.name.strip()[:80], body.description[:300], body.mode, int(body.enabled), pid, sid))
    return playlists(sid, user)


@app.delete("/api/stations/{sid}/playlists/{pid}")
def delete_playlist(sid: str, pid: int, user: str = Depends(current_user)):
    _sid(sid)
    p = db.q1("SELECT * FROM playlists WHERE id=? AND station=?", (pid, sid))
    if not p:
        raise HTTPException(404)
    if p["slug"] in ("all", "fallback", "jingles", "station-ids"):
        raise HTTPException(400, "core playlists cannot be deleted")
    with db.tx() as c:
        c.execute("DELETE FROM playlists WHERE id=?", (pid,))
    db.log_event("info", "media", f"Playlist deleted: {p['name']}", sid)
    return playlists(sid, user)


@app.get("/api/stations/{sid}/playlists/{pid}/tracks")
def playlist_tracks(sid: str, pid: int, user: str = Depends(current_user)):
    _sid(sid)
    return db.rows(db.q("SELECT t.id,t.title,t.artist,t.album,t.duration,t.artwork_source,t.enabled,pt.position,pt.weight "
                        "FROM playlist_tracks pt JOIN tracks t ON t.id=pt.track_id WHERE pt.playlist_id=? "
                        "ORDER BY pt.position, t.title", (pid,)))


class PlaylistTracks(BaseModel):
    track_ids: list[int]


@app.post("/api/stations/{sid}/playlists/{pid}/tracks")
def playlist_add(sid: str, pid: int, body: PlaylistTracks, user: str = Depends(current_user)):
    _sid(sid)
    m = db.q1("SELECT COALESCE(MAX(position),-1) p FROM playlist_tracks WHERE playlist_id=?", (pid,))
    pos = m["p"] + 1
    with db.tx() as c:
        for tid in body.track_ids:
            if db.q1("SELECT 1 FROM tracks WHERE id=? AND station=?", (tid, sid)):
                c.execute("INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_id,position) VALUES(?,?,?)", (pid, tid, pos))
                pos += 1
    _safe_playlists(sid)
    return playlist_tracks(sid, pid, user)


@app.delete("/api/stations/{sid}/playlists/{pid}/tracks/{tid}")
def playlist_remove(sid: str, pid: int, tid: int, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        c.execute("DELETE FROM playlist_tracks WHERE playlist_id=? AND track_id=?", (pid, tid))
    _safe_playlists(sid)
    return playlist_tracks(sid, pid, user)


# ---------------------------------------------------------------------------
# Schedules
class ScheduleBody(BaseModel):
    name: str
    description: str = ""
    playlist_slug: str
    start_time: str
    end_time: str
    days: str = "0,1,2,3,4,5,6"
    priority: int = 10
    enabled: bool = True
    date_from: str | None = None
    date_to: str | None = None


def _validate_schedule(sid: str, b: ScheduleBody) -> None:
    for t in (b.start_time, b.end_time):
        if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", t):
            raise HTTPException(400, f"bad time {t}")
    if not re.fullmatch(r"[0-6](,[0-6])*", b.days):
        raise HTTPException(400, "bad days")
    if not db.q1("SELECT 1 FROM playlists WHERE station=? AND slug=?", (sid, b.playlist_slug)):
        raise HTTPException(400, "unknown playlist")
    for d in (b.date_from, b.date_to):
        if d and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", d):
            raise HTTPException(400, "bad date")


@app.get("/api/stations/{sid}/schedules")
def schedules(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    return {"entries": scheduler.entries(sid), "today": scheduler.today(sid), "evaluation": scheduler.evaluate(sid)}


@app.post("/api/stations/{sid}/schedules")
def add_schedule(sid: str, body: ScheduleBody, user: str = Depends(current_user)):
    _sid(sid); _validate_schedule(sid, body)
    with db.tx() as c:
        c.execute("INSERT INTO schedules(station,name,description,playlist_slug,start_time,end_time,days,priority,enabled,date_from,date_to) "
                  "VALUES(?,?,?,?,?,?,?,?,?,?,?)", (sid, body.name[:80], body.description[:200], body.playlist_slug, body.start_time,
                                                    body.end_time, body.days, body.priority, int(body.enabled), body.date_from, body.date_to))
    db.log_event("info", "schedule", f"Schedule added: {body.name} {body.start_time}–{body.end_time}", sid)
    return schedules(sid, user)


@app.put("/api/stations/{sid}/schedules/{eid}")
def update_schedule(sid: str, eid: int, body: ScheduleBody, user: str = Depends(current_user)):
    _sid(sid); _validate_schedule(sid, body)
    with db.tx() as c:
        c.execute("UPDATE schedules SET name=?,description=?,playlist_slug=?,start_time=?,end_time=?,days=?,priority=?,enabled=?,date_from=?,date_to=? "
                  "WHERE id=? AND station=?", (body.name[:80], body.description[:200], body.playlist_slug, body.start_time, body.end_time,
                                               body.days, body.priority, int(body.enabled), body.date_from, body.date_to, eid, sid))
    db.log_event("info", "schedule", f"Schedule updated: {body.name}", sid)
    return schedules(sid, user)


@app.delete("/api/stations/{sid}/schedules/{eid}")
def delete_schedule(sid: str, eid: int, user: str = Depends(current_user)):
    _sid(sid)
    with db.tx() as c:
        c.execute("DELETE FROM schedules WHERE id=? AND station=?", (eid, sid))
    db.log_event("info", "schedule", "Schedule entry deleted", sid)
    return schedules(sid, user)


# ---------------------------------------------------------------------------
# Outputs (YouTube configuration state — never returns secrets)
@app.get("/api/stations/{sid}/outputs")
def outputs(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    st = config.station(sid)
    sec = Path(st["youtube_secret"])
    stream = _stream_status(sid)
    url = "rtmps://a.rtmps.youtube.com:443/live2"
    if sec.exists():
        for line in sec.read_text().splitlines():
            if line.startswith("YOUTUBE_RTMPS_URL="):
                url = line.split("=", 1)[1].strip()
    return {
        "youtube": {"configured": _youtube_configured(sid), "rtmps_url": url, "secret_file": str(sec),
                    "state": stream.get("state"), "target": stream.get("target"), "bitrate_kbps": stream.get("bitrate_kbps"),
                    "fps": stream.get("fps"), "uptime_sec": stream.get("uptime_sec"), "restarts": stream.get("restarts"),
                    "last_error": stream.get("last_error")},
        "local_test": {"path": str(config.RUN_DIR / f"local-{sid}.flv")},
        "harbor": {"url": f"http://127.0.0.1:{st['harbor_port']}/{sid}.wav", "note": "Liquidsoap PCM/WAV feed for FFmpeg (loopback only)"},
        "output_target": db.get_setting(sid, "output_target"),
        "encoder": {"video": "h264_v4l2m2m (Raspberry Pi hardware)", "resolution": f"{config.VIDEO_W}x{config.VIDEO_H}",
                    "fps": config.VIDEO_FPS, "video_kbps": st["video_bitrate_k"], "audio": f"AAC-LC {st['audio_bitrate_k']} kbps 48 kHz stereo"},
    }


# ---------------------------------------------------------------------------
# Events & logs
@app.get("/api/events")
def events(limit: int = 200, severity: str | None = None, station: str | None = None, category: str | None = None,
           user: str = Depends(current_user)):
    where, params = ["1=1"], []
    if severity:
        where.append("severity=?"); params.append(severity)
    if station:
        where.append("station=?"); params.append(station)
    if category:
        where.append("category=?"); params.append(category)
    return db.rows(db.q(f"SELECT * FROM events WHERE {' AND '.join(where)} ORDER BY id DESC LIMIT ?", tuple(params) + (min(limit, 1000),)))


@app.get("/api/logs/{source}")
def logs(source: str, station: str = "lofi", lines: int = 200, user: str = Depends(current_user)):
    _sid(station)
    lines = min(lines, 1000)
    if source == "liquidsoap":
        p = config.RUN_DIR / f"liq-{station}.log"
        out = p.read_text(errors="replace").splitlines()[-lines * 6:] if p.exists() else []
        out = [l for l in out if "[server:3]" not in l][-lines:]
        return {"lines": out or services.journal(services.unit("liquidsoap", station), lines)}
    if source == "stream":
        return {"lines": services.journal(services.unit("stream", station), lines)}
    if source == "ffmpeg":
        p = config.LOG_DIR / f"ffmpeg-{station}.log"
        return {"lines": p.read_text(errors="replace").splitlines()[-lines:] if p.exists() else []}
    if source == "control":
        return {"lines": services.journal(services.unit("control"), lines)}
    if source == "kernel":
        import subprocess
        r = subprocess.run(["dmesg", "--time-format", "iso"], capture_output=True, text=True)
        out = r.stdout.splitlines() if r.returncode == 0 else ["dmesg not readable by this user"]
        return {"lines": [l for l in out if re.search(r"usb|sd[a-z]|EXT4|error|fail|throttl|voltage", l, re.I)][-lines:]}
    raise HTTPException(404)


@app.get("/api/history")
def history(station: str = "lofi", limit: int = 50, user: str = Depends(current_user)):
    _sid(station)
    return db.rows(db.q("SELECT * FROM play_history WHERE station=? ORDER BY id DESC LIMIT ?", (station, min(limit, 500))))


# ---------------------------------------------------------------------------
# Alerts (operator-facing; clearing never touches the event log).
# Ordered by id, not updated_at: a recurring condition bumps count/updated_at on its
# existing row rather than creating a new one, so sorting by updated_at made a row an
# operator was reading jump to the top of the list every time it recurred — indistinguishable
# from the panel flickering. id order is stable for the row's whole lifetime.
@app.get("/api/alerts")
def alerts(state: str = "active", limit: int = 200, user: str = Depends(current_user)):
    if state == "active":
        rows = db.q("SELECT * FROM alerts WHERE state IN ('open','acknowledged') ORDER BY id DESC LIMIT ?", (limit,))
    elif state == "resolved":
        rows = db.q("SELECT * FROM alerts WHERE state='resolved' ORDER BY id DESC LIMIT ?", (limit,))
    else:
        rows = db.q("SELECT * FROM alerts WHERE state!='cleared' ORDER BY id DESC LIMIT ?", (limit,))
    counts = db.q1("SELECT SUM(state IN ('open','acknowledged') AND severity='critical') crit, "
                   "SUM(state IN ('open','acknowledged') AND severity='error') err, "
                   "SUM(state IN ('open','acknowledged') AND severity='warning') warn, "
                   "SUM(state IN ('open','acknowledged') AND read=0) unread, SUM(state='resolved') resolved FROM alerts")
    return {"alerts": db.rows(rows), "counts": {k: (counts[k] or 0) for k in counts.keys()}}


# NOTE: this route MUST be registered before /api/alerts/{aid}/{act} — FastAPI/Starlette
# matches routes in registration order, and {aid} is an untyped path segment that would
# otherwise swallow "bulk" and fail int-parsing it (the bug behind the old "bulk" 422s).
@app.post("/api/alerts/bulk/{act}")
def alerts_bulk(act: str, user: str = Depends(current_user)):
    if act not in ("read-all", "clear-read", "clear-resolved", "clear-all"):
        raise HTTPException(400, "unknown bulk action")
    with db.tx() as c:
        if act == "read-all":
            n = c.execute("UPDATE alerts SET read=1 WHERE state IN ('open','acknowledged')").rowcount
        elif act == "clear-read":
            # Only already-read active alerts. Never touches resolved rows (those go through
            # clear-resolved) and never marks anything resolved — straight to cleared, same as
            # every other clear action here.
            n = c.execute("UPDATE alerts SET state='cleared' WHERE state IN ('open','acknowledged') AND read=1").rowcount
        elif act == "clear-resolved":
            n = c.execute("UPDATE alerts SET state='cleared' WHERE state='resolved'").rowcount
        else:
            n = c.execute("UPDATE alerts SET state='cleared' WHERE state!='cleared'").rowcount
    return {"ok": True, "count": n}


@app.post("/api/alerts/{aid}/{act}")
def alert_action(aid: int, act: str, user: str = Depends(current_user)):
    if act not in ("ack", "read", "clear", "resolve"):
        raise HTTPException(400)
    with db.tx() as c:
        if act == "ack":
            c.execute("UPDATE alerts SET state='acknowledged', read=1, updated_at=? WHERE id=? AND state='open'", (time.time(), aid))
        elif act == "read":
            c.execute("UPDATE alerts SET read=1 WHERE id=?", (aid,))
        elif act == "resolve":
            c.execute("UPDATE alerts SET state='resolved', resolved_at=?, updated_at=?, read=1 WHERE id=?", (time.time(), time.time(), aid))
        else:
            c.execute("UPDATE alerts SET state='cleared', updated_at=? WHERE id=?", (time.time(), aid))
    return {"ok": True}


# ---------------------------------------------------------------------------
# Library uploads (single or bulk: one request per file, the browser reports progress)
def _safe_name(name: str) -> str:
    name = Path(name).name.replace("\\", "_")
    name = re.sub(r"[^\w .,'()&+\-]", "_", name).strip(" .")
    return name[:180] or "track"


@app.post("/api/library/upload")
async def upload_track(request: Request, station: str = Form(...), file: UploadFile | None = File(None),
                       upload_id: str = Form(""), filename: str = Form(""),
                       title: str = Form(""), artist: str = Form(""), album: str = Form(""), genre: str = Form(""),
                       user: str = Depends(current_user)):
    _sid(station)
    file = _incoming(file, upload_id, filename)
    try:
        return await _store_track(station, file, title, artist, album, genre)
    finally:
        if isinstance(file, live.StoredUpload):
            file.close()


async def _store_track(station: str, file, title: str, artist: str, album: str, genre: str) -> dict:
    ext = Path(file.filename or "").suffix.lower()
    if ext not in config.AUDIO_EXTS:
        return {"ok": False, "status": "unsupported", "filename": file.filename, "reason": f"{ext or 'no extension'} is not an accepted audio format"}
    music_dir = Path(config.station(station)["music_dir"])
    music_dir.mkdir(parents=True, exist_ok=True)
    name = _safe_name(file.filename)
    tmp = music_dir / f".upload-{secrets_token()}{ext}"
    h = hashlib.sha256(); size = 0
    try:
        with open(tmp, "wb") as out:
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                h.update(chunk); size += len(chunk); out.write(chunk)
    except OSError as e:
        tmp.unlink(missing_ok=True)
        raise HTTPException(507, f"could not write to media drive: {e}")
    digest = h.hexdigest()
    # duplicate detection: same content hash already catalogued, or same filename
    dup = db.q1("SELECT id,title,filename FROM tracks WHERE station=? AND (sha256=? OR filename=?)", (station, digest, name))
    if dup:
        tmp.unlink(missing_ok=True)
        return {"ok": False, "status": "duplicate", "filename": name, "existing": dict(dup)}
    dest = music_dir / name
    tmp.replace(dest)
    rec = catalog.scan_one(station, dest, loudness=False)
    if not rec or rec.get("corrupt"):
        dest.unlink(missing_ok=True)
        with db.tx() as c:
            c.execute("DELETE FROM tracks WHERE path=?", (str(dest),))
        return {"ok": False, "status": "unreadable", "filename": name, "reason": "FFmpeg could not decode this file"}
    sets = {"sha256": digest}
    for k, v in (("title", title), ("artist", artist), ("album", album), ("genre", genre)):
        if v.strip():
            sets[k] = v.strip()[:200]
    with db.tx() as c:
        c.execute("UPDATE tracks SET " + ",".join(f"{k}=?" for k in sets) + " WHERE id=?", (*sets.values(), rec["id"]))
    catalog.ensure_default_playlists(station)
    _safe_playlists(station)
    threading.Thread(target=_loudness_bg, args=(rec["id"], dest), daemon=True).start()
    db.log_event("info", "media", f"Uploaded: {name} ({size // 1024} KB)", station)
    return {"ok": True, "status": "accepted", "track": dict(db.q1("SELECT * FROM tracks WHERE id=?", (rec["id"],)))}


def secrets_token() -> str:
    import secrets as _s
    return _s.token_hex(6)


def _loudness_bg(tid: int, path: Path) -> None:
    li = catalog.measure_loudness(path)
    if li is not None:
        with db.tx() as c:
            c.execute("UPDATE tracks SET loudness_i=?, replaygain_db=? WHERE id=?", (li, round(-18.0 - li, 2), tid))


@app.delete("/api/library/{tid}")
def delete_track(tid: int, user: str = Depends(current_user)):
    t = db.q1("SELECT * FROM tracks WHERE id=?", (tid,))
    if not t:
        raise HTTPException(404)
    p = Path(t["path"])
    trash = p.parent / ".trash"
    try:
        trash.mkdir(exist_ok=True)
        if p.exists():
            p.replace(trash / p.name)   # never hard-delete: moved to .trash on the drive
    except OSError as e:
        raise HTTPException(500, f"could not move file: {e}")
    with db.tx() as c:
        c.execute("DELETE FROM tracks WHERE id=?", (tid,))
    _safe_playlists(t["station"])
    db.log_event("warning", "media", f"Track removed from library (moved to .trash): {t['filename']}", t["station"])
    return {"ok": True}


# ---------------------------------------------------------------------------
# Artwork management
@app.post("/api/library/{tid}/artwork")
async def upload_artwork(tid: int, file: UploadFile = File(...), user: str = Depends(current_user)):
    if Path(file.filename or "").suffix.lower() not in config.IMAGE_EXTS:
        raise HTTPException(400, "image must be JPG, PNG or WEBP")
    data = await file.read()
    if len(data) > 25 * 1024 * 1024:
        raise HTTPException(413, "image too large")
    try:
        r = catalog.resolve_artwork_for(tid, "upload", data)
    except KeyError:
        raise HTTPException(404)
    t = db.q1("SELECT title,station FROM tracks WHERE id=?", (tid,))
    db.log_event("info", "media", f"Cover uploaded for {t['title']}", t["station"])
    _refresh_overlay_if_playing(tid)
    return r


@app.post("/api/library/{tid}/artwork/{mode}")
def artwork_mode(tid: int, mode: str, user: str = Depends(current_user)):
    if mode not in ("default", "auto"):
        raise HTTPException(400)
    try:
        r = catalog.resolve_artwork_for(tid, mode)
    except KeyError:
        raise HTTPException(404)
    _refresh_overlay_if_playing(tid)
    return r


def _refresh_overlay_if_playing(tid: int) -> None:
    for sid, now in NOW.items():
        if now.get("track_id") == tid:
            t = db.q1("SELECT * FROM tracks WHERE id=?", (tid,))
            NOW[sid]["artwork"] = t["resolved_artwork"]
            try:
                overlay.render(sid, now["title"], now["artist"], now.get("album") or "", t["resolved_artwork"])
            except Exception:
                pass


@app.post("/api/artwork/bulk")
async def bulk_artwork(request: Request, station: str = Form(...), file: UploadFile = File(...), user: str = Depends(current_user)):
    """Bulk cover upload: the image is stored in the artwork folder under its own name and
    matched to tracks by the same tolerant rules as the scanner."""
    _sid(station)
    if Path(file.filename or "").suffix.lower() not in config.IMAGE_EXTS:
        return {"ok": False, "status": "unsupported", "filename": file.filename}
    name = _safe_name(file.filename)
    dest = config.ARTWORK_DIR / name
    data = await file.read()
    dest.write_bytes(data)
    idx = catalog.index_external_artwork()
    key = catalog.norm_key(name)
    matched = []
    for t in db.q("SELECT id, filename FROM tracks WHERE station=?", (station,)):
        if catalog.norm_key(t["filename"]) == key or (catalog.fuzzy_match(t["filename"], {key: dest}, set()) is not None):
            catalog.resolve_artwork_for(t["id"], "auto")
            matched.append(t["id"])
    return {"ok": True, "status": "matched" if matched else "unmatched", "filename": name, "matched_tracks": matched}


@app.get("/api/library/{tid}/preview.mp3")
def track_preview(tid: int, user: str = Depends(current_user)):
    """30-second MP3 preview transcoded on the fly (operator pre-listen; not the broadcast)."""
    t = db.q1("SELECT path FROM tracks WHERE id=?", (tid,))
    if not t:
        raise HTTPException(404)
    proc = subprocess.Popen(["ffmpeg", "-v", "error", "-nostdin", "-i", t["path"], "-t", "45", "-vn", "-ac", "2", "-ar", "44100",
                             "-b:a", "96k", "-f", "mp3", "-"], stdout=subprocess.PIPE)
    def gen():
        try:
            while True:
                chunk = proc.stdout.read(16384)
                if not chunk:
                    break
                yield chunk
        finally:
            proc.kill()
    return StreamingResponse(gen(), media_type="audio/mpeg", headers={"Cache-Control": "no-store"})


# ---------------------------------------------------------------------------
# Listen Live: proxy the station's MP3 mount from the loopback harbor (auth required)
@app.get("/api/stations/{sid}/listen.mp3")
def listen_live(sid: str, request: Request, user: str = Depends(current_user)):
    _sid(sid)
    url = f"http://127.0.0.1:{config.station(sid)['harbor_port']}/{sid}-listen.mp3"
    try:
        upstream = urllib.request.urlopen(url, timeout=6)
    except Exception as e:
        raise HTTPException(503, f"station audio not available: {e}")
    def gen():
        try:
            while True:
                chunk = upstream.read(8192)
                if not chunk:
                    break
                yield chunk
        finally:
            upstream.close()
    return StreamingResponse(gen(), media_type="audio/mpeg",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no", "icy-name": config.station(sid)["name"]})


# ---------------------------------------------------------------------------
# Schedule: day views and manual override
@app.get("/api/stations/{sid}/schedules/day/{offset}")
def schedule_day(sid: str, offset: int, user: str = Depends(current_user)):
    _sid(sid)
    return {"offset": max(0, min(offset, 7)), "blocks": scheduler.day_view(sid, max(0, min(offset, 7)))}


class OverrideBody(BaseModel):
    playlist_slug: str
    minutes: int = 60
    name: str | None = None


@app.post("/api/stations/{sid}/schedule-override")
def set_override(sid: str, body: OverrideBody, user: str = Depends(current_user)):
    _sid(sid)
    if not db.q1("SELECT 1 FROM playlists WHERE station=? AND slug=?", (sid, body.playlist_slug)):
        raise HTTPException(400, "unknown playlist")
    m = max(5, min(body.minutes, 24 * 60))
    ov = {"playlist_slug": body.playlist_slug, "until": time.time() + m * 60, "since": time.time(), "name": body.name}
    db.set_setting(sid, "schedule_override", ov)
    db.log_event("warning", "schedule", f"Manual override: {body.playlist_slug} for {m} min", sid)
    return {"ok": True, "override": ov}


@app.delete("/api/stations/{sid}/schedule-override")
def clear_override(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    db.set_setting(sid, "schedule_override", None)
    db.log_event("info", "schedule", "Manual override cleared; schedule resumed", sid)
    return {"ok": True}


# ---------------------------------------------------------------------------
# YouTube setup (secrets stay on disk, masked to the browser)
def _yt_read(sid: str) -> dict:
    p = Path(config.station(sid)["youtube_secret"])
    d = {"YOUTUBE_RTMPS_URL": "rtmps://a.rtmps.youtube.com:443/live2", "YOUTUBE_STREAM_KEY": ""}
    if p.exists():
        for line in p.read_text().splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1); d[k.strip()] = v.strip()
    return d


def _yt_write(sid: str, url: str, key: str | None) -> None:
    p = Path(config.station(sid)["youtube_secret"])
    cur = _yt_read(sid)
    if key is not None:
        cur["YOUTUBE_STREAM_KEY"] = key
    cur["YOUTUBE_RTMPS_URL"] = url
    fd = os.open(str(p), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("# HUNGREE Goat — YouTube Live output secrets (managed by HUNGREE Goat Control)\n")
        f.write(f"YOUTUBE_RTMPS_URL={cur['YOUTUBE_RTMPS_URL']}\nYOUTUBE_STREAM_KEY={cur['YOUTUBE_STREAM_KEY']}\n")
        f.write(f"SAVED_AT={int(time.time())}\n")


def _youtube_health(sid: str, stream: dict, st: dict) -> dict:
    """Assembles the honest, plain-English health picture for the YouTube dashboard:
    what's locally verifiable (Liquidsoap, FFmpeg, BgFeeder, RTMPS send) vs. what
    genuinely cannot be confirmed without a YouTube API connection (ingest receipt,
    live/broadcast state) — the two must never be collapsed into one status."""
    ls = liq.status(sid)
    liq_alive = "uptime" in ls
    lib = db.q1("SELECT COUNT(*) n FROM tracks WHERE station=? AND corrupt=0", (sid,))
    lib_empty = lib["n"] == 0
    svc_stream = services.state("stream", sid)
    svc_liq = services.state("liquidsoap", sid)
    bg = stream.get("bg") or {}
    state_ = stream.get("state")
    stale = bool(stream.get("stale"))
    running = state_ == "running" and not stale
    yt_target = (st.get("output_target") or "youtube") == "youtube"
    configured = _youtube_configured(sid)
    speed = _parse_speed(stream.get("speed"))
    source_label = {"main": "Scheduled playlist", "backup": "Backup playlist", "emergency": "Emergency loop",
                     "live": "Live input", "remote": "Remote input"}.get((liq_alive and NOW[sid].get("source")) or "", "—")

    def stage(key, label, status, detail, tech=None):
        return {"key": key, "label": label, "status": status, "detail": detail, "tech": tech}

    pipeline = []
    pipeline.append(stage("music", "Music Player",
        "off" if lib_empty else ("ok" if liq_alive else "err"),
        "Station library is empty" if lib_empty else ("Playing music" if liq_alive else "Not running"),
        "Liquidsoap"))
    audio_ok = liq_alive and state_ in ("running", "starting")
    pipeline.append(stage("audio", "Audio Feed",
        "off" if lib_empty else ("ok" if audio_ok else ("warn" if liq_alive else "err")),
        "Reaching the encoder" if audio_ok else ("Music is playing but not yet reaching the encoder" if liq_alive else "No audio source"),
        f"harbor → FFmpeg (WAV) · {source_label or '—'}"))
    video_status = "ok" if running else ("warn" if state_ in ("starting", "restarting") else ("err" if state_ == "waiting" else "off"))
    pipeline.append(stage("video", "Video Streamer", video_status,
        {"running": "Combining audio + visuals into the live stream", "starting": "Starting up…",
         "restarting": "Restarting…", "waiting": "Waiting", "stopped": "Stopped"}.get(state_, state_ or "Unknown"),
        f"PID {stream.get('pid') or '—'} · {stream.get('resolution', '')} {stream.get('encoder', '')}".strip()))
    bg_ok = running and bool(bg.get("pid"))
    pipeline.append(stage("bg", "Background Visuals",
        "ok" if bg_ok else ("off" if not running else "warn"),
        "Looping visuals active" if bg_ok else ("Not running" if not running else "No background helper yet"),
        f"PID {bg.get('pid') or '—'} · {bg.get('restarts', 0)} restart(s) this run"))
    sending_ok = running and yt_target
    pipeline.append(stage("send", "Sending to YouTube",
        "ok" if sending_ok else ("off" if not yt_target else ("warn" if state_ in ("starting", "restarting") else "err")),
        "Publishing over RTMPS" if sending_ok else ("YouTube output is turned off" if not yt_target else "Not currently sending"),
        (f"{round(stream.get('bitrate_kbps') or 0)} kbps out" if sending_ok else (stream.get("last_error") or "—"))))
    # Real YouTube-side verification when an OAuth account is connected AND this station is
    # bound to a discovered stream/broadcast (see youtube_oauth.py) — falls back to exactly
    # today's honest "unverified" behavior otherwise. Never conflates "FFmpeg is sending" with
    # "YouTube is live": these two stages only ever turn ok/err from real API data, never from
    # local state alone.
    yt_state = youtube_oauth.get_youtube_state(sid) if sending_ok else {"bound": False}
    verified = sending_ok and yt_state.get("bound") and yt_state.get("connected") and not yt_state.get("error")
    RECEIVE_STATUS = {"active": "ok", "ready": "warn", "noData": "warn", "inactive": "err", "error": "err"}
    LIVE_STATUS = {"live": "ok", "testing": "warn", "ready": "warn", "created": "warn",
                   "liveStarting": "warn", "complete": "off", "revoked": "err"}
    if verified:
        stream_status = yt_state.get("stream_status")
        lifecycle_status = yt_state.get("lifecycle_status")
        recv_status = RECEIVE_STATUS.get(stream_status, "unverified")
        recv_detail = f"YouTube ingest status: {stream_status}" if stream_status else "Connected, but no ingest status yet"
        recv_tech = f"Verified via YouTube Data API · stream {yt_state.get('stream_id', '')}"
        live_status = LIVE_STATUS.get(lifecycle_status, "unverified") if lifecycle_status else "unverified"
        live_detail = f"Broadcast lifecycle status: {lifecycle_status}" if lifecycle_status else "No broadcast bound to this stream yet"
        live_tech = f"Verified via YouTube Data API · broadcast {yt_state.get('broadcast_id') or '—'}"
    else:
        not_connected = not yt_state.get("connected")
        not_bound = sending_ok and not not_connected and not yt_state.get("bound")
        recv_status = "unverified" if sending_ok else "off"
        recv_detail = "Can't be confirmed — no YouTube API connection" if sending_ok else "Not sending, so nothing to receive"
        recv_tech = ("Needs YouTube API authorization (not connected)" if not_connected
                     else "Station not bound to a YouTube stream yet — use Re-bind" if not_bound
                     else "Needs YouTube API authorization (not connected)")
        live_status = "unverified" if sending_ok else "off"
        live_detail = "Can't be confirmed here — check YouTube Studio" if sending_ok else "Not live"
        live_tech = recv_tech
    pipeline.append(stage("receive", "YouTube Receiving", recv_status, recv_detail, recv_tech))
    pipeline.append(stage("live", "YouTube Live", live_status, live_detail, live_tech))

    if lib_empty:
        level, title, message = "offline", "No Media", "The station library is empty — there's nothing to stream yet."
    elif not yt_target:
        level, title, message = "offline", "YouTube Output Off", "This station isn't set to send to YouTube right now."
    elif not configured:
        level, title, message = "critical", "No Stream Key", "YouTube output is on but no stream key is saved yet."
    elif stale or state_ in ("restarting", "waiting"):
        level, title = "critical", "Local Output Not Running"
        message = stream.get("last_error") or "The encoder isn't currently producing a stream."
    elif not running:
        level, title, message = "offline", "Stopped", "The video stream is stopped."
    else:
        degraded = (speed is not None and speed < 0.85) or (stream.get("drop_frames") or 0) > 50
        if degraded:
            level, title = "warning", "Stream Degraded"
            message = "Local output is active but quality looks degraded (slow encode and/or dropped frames)."
        elif verified:
            # Real YouTube-backed top status — only reachable once an OAuth account is connected
            # AND this station is bound to a discovered stream/broadcast (see `verified` above).
            # Never derived from local state alone, same rule as the receive/live pipeline stages.
            if yt_state.get("lifecycle_status") == "live":
                level, title = "healthy", "Verified Live — YouTube Live"
                message = "YouTube confirms this broadcast is live and receiving the stream."
            elif recv_status == "ok":
                level, title = "healthy", "Verified — YouTube Receiving"
                message = "YouTube confirms it is receiving the stream. Check YouTube Studio to go live."
            elif yt_state.get("lifecycle_status") in ("complete", "revoked"):
                # Distinct from generic "not receiving": the bound broadcast itself has ended
                # and cannot resume on its own — a different operator action is needed (bind a
                # replacement broadcast), not just "wait for ingest to recover".
                level, title = "warning", "YouTube Broadcast Ended"
                message = "Local encoder is healthy, but the bound YouTube broadcast has ended and cannot restart on its own. See Broadcast Lifecycle below."
            else:
                level, title = "warning", "Degraded — YouTube Not Receiving"
                message = (f"YouTube is connected but isn't confirming ingest right now "
                           f"(status: {yt_state.get('stream_status') or 'unknown'}) — check YouTube Studio.")
        else:
            level, title = "unverified", "Local Output Active — YouTube Verification Unavailable"
            message = ("Main encoder is running and sending to YouTube, but HUNGREE Goat Control has no YouTube "
                       "API connection to confirm YouTube is actually receiving it or airing it live. Check YouTube Studio.")

    # "Armed" reflects the real, verified systemd Restart= policy on both units (checked via
    # `systemctl show -p Restart`), not UnitFileState/"enabled" — enabled only means "starts
    # at boot", it says nothing about whether a crash while running gets restarted. If this
    # is ever false, that's not this function guessing wrong; it means someone genuinely
    # changed the unit file to drop Restart=always, and the dashboard should say so plainly.
    auto_restart_video = bool(svc_stream.get("auto_restart"))
    auto_restart_audio = bool(svc_liq.get("auto_restart"))
    auto_recovery = {
        "armed": auto_restart_video and auto_restart_audio,
        "in_progress": state_ == "restarting" or (not lib_empty and not liq_alive),
        "layers": [
            {"name": "Video supervisor", "detail": "Restarts FFmpeg on crash or a stall (no progress for 30s, or no output "
                                                      "20s after start). Backoff 3s → 60s, doubling on repeat failures."
                                                      + ("" if auto_restart_video else " — DISARMED: the systemd unit's own Restart= policy is currently \"no\".")},
            {"name": "Audio watchdog", "detail": "Restarts Liquidsoap if playback position freezes, or output is silent, "
                                                    "for 90s while a track is on air."
                                                    + ("" if auto_restart_audio else " — DISARMED: the systemd unit's own Restart= policy is currently \"no\".")},
            {"name": "systemd", "detail": f"Restart={svc_stream.get('Restart', 'no')} (video, {svc_stream.get('RestartUSec', '?')} delay), "
                                          f"Restart={svc_liq.get('Restart', 'no')} (audio, {svc_liq.get('RestartUSec', '?')} delay) — "
                                          "brings the process back if it dies while running."},
        ],
        "attempts_this_run": stream.get("restarts") or 0,
        "lifetime_restarts_video": int(svc_stream.get("NRestarts") or 0),
        "lifetime_restarts_audio": int(svc_liq.get("NRestarts") or 0),
        "watchdog_timeout_sec": 60,
        "restart_sec_video": svc_stream.get("RestartUSec"),
        "restart_sec_audio": svc_liq.get("RestartUSec"),
        "last_error": stream.get("last_error"),
    }
    diagnostics = {
        "main_pid": stream.get("pid"), "bg_pid": bg.get("pid"), "bg_restarts": bg.get("restarts", 0),
        "encoder": stream.get("encoder"), "resolution": stream.get("resolution"), "fps_target": stream.get("fps_target"),
        "video_bitrate_k": stream.get("video_bitrate_k"), "audio_bitrate_k": stream.get("audio_bitrate_k"),
        "drop_frames": stream.get("drop_frames"), "dup_frames": stream.get("dup_frames"),
        "status_file": str(config.RUN_DIR / f"stream-{sid}.json"), "ffmpeg_log": str(config.LOG_DIR / f"ffmpeg-{sid}.log"),
        "liquidsoap_unit": svc_liq.get("unit"), "stream_unit": svc_stream.get("unit"),
    }
    return {"pipeline": pipeline, "overall": {"level": level, "title": title, "message": message},
            "auto_recovery": auto_recovery, "diagnostics": diagnostics, "speed": speed}


@app.get("/api/stations/{sid}/youtube")
def youtube_get(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    d = _yt_read(sid)
    key = d.get("YOUTUBE_STREAM_KEY", "")
    stream = _stream_status(sid)
    st = db.get_settings(sid)
    health = _youtube_health(sid, stream, st)
    return {
        "rtmps_url": d["YOUTUBE_RTMPS_URL"], "configured": len(key) > 4,
        "key_masked": ("•" * max(0, len(key) - 4) + key[-4:]) if len(key) > 4 else "",
        "saved_at": int(d.get("SAVED_AT") or 0) or None,
        "output_enabled": st.get("output_target") == "youtube",
        "output_target": st.get("output_target") or "youtube",
        "state": stream.get("state"), "target": stream.get("target"), "bitrate_kbps": stream.get("bitrate_kbps"),
        "uptime_sec": stream.get("uptime_sec"), "last_error": stream.get("last_error"), "stale": stream.get("stale"),
        "fps": stream.get("fps"), "speed": stream.get("speed"), "restarts": stream.get("restarts"),
        "drop_frames": stream.get("drop_frames"), "dup_frames": stream.get("dup_frames"), "pid": stream.get("pid"),
        "last_connected": db.get_setting(sid, "youtube_last_connected"),
        "meta": st.get("youtube_meta") or {},
        "encoder": {"resolution": f"{config.VIDEO_W}x{config.VIDEO_H}", "fps": config.VIDEO_FPS,
                    "video_kbps": config.station(sid)["video_bitrate_k"], "audio_kbps": config.station(sid)["audio_bitrate_k"]},
        "health": health,
        # Non-secret YouTube resource IDs only (see hgc/youtube_oauth.py) — never the stream key.
        "youtube_binding": youtube_oauth.get_binding(sid),
        "youtube_bind_error": youtube_oauth.get_bind_error(sid),
    }


class YouTubeBody(BaseModel):
    rtmps_url: str = "rtmps://a.rtmps.youtube.com:443/live2"
    stream_key: str | None = None   # None = keep existing
    clear_key: bool = False
    output_enabled: bool | None = None
    meta: dict | None = None


@app.post("/api/stations/{sid}/youtube")
def youtube_save(sid: str, body: YouTubeBody, user: str = Depends(current_user)):
    _sid(sid)
    url = body.rtmps_url.strip()
    if not re.fullmatch(r"rtmps?://[\w.\-]+(:\d+)?/[\w/\-]*", url):
        raise HTTPException(400, "RTMPS URL looks wrong")
    key = body.stream_key.strip() if body.stream_key is not None else None
    if key is not None and key != "" and not re.fullmatch(r"[\w\-]{8,80}", key):
        raise HTTPException(400, "stream key format not recognised")
    if body.clear_key:
        _yt_write(sid, url, "")
        db.log_event("warning", "stream", "YouTube stream key removed", sid)
        services.action("stream", "restart", sid)
    else:
        _yt_write(sid, url, key if key else None)
    if key is not None:
        # A changed/cleared key invalidates any previous auto-bind failure reason — the next
        # bind attempt (auto or manual Re-bind) starts clean rather than showing a stale error.
        youtube_oauth.clear_bind_error(sid)
    if body.output_enabled is not None:
        db.set_setting(sid, "output_target", "youtube" if body.output_enabled else "none")
    if body.meta is not None:
        cur_meta = db.get_setting(sid, "youtube_meta") or {}
        allowed = dict(cur_meta)   # partial saves never blank fields that were not submitted
        allowed.update({k: str(v)[:2000] for k, v in body.meta.items() if k in ("title", "description", "category", "latency", "visibility", "channel", "public_url", "public_description")})
        if allowed.get("public_url") and not re.fullmatch(r"https://(www\.)?(youtube\.com|youtu\.be)/\S+", allowed["public_url"]):
            raise HTTPException(400, "public URL must be a youtube.com / youtu.be link")
        db.set_setting(sid, "youtube_meta", allowed)
    db.log_event("info", "stream", "YouTube settings saved" + (" (new stream key)" if key else ""), sid)
    if key:
        services.action("stream", "restart", sid)
    return youtube_get(sid, user)


# ---------------------------------------------------------------------------
# YouTube OAuth account connection (optional — see docs/youtube-oauth.md).
# Stream-Key-Only mode above works fully without any of this. A failure anywhere in this
# section (bad token, API error, missing client JSON) can never stop Liquidsoap/FFmpeg — it
# only ever affects what this dashboard can *verify*, never what it actually streams.
OAUTH_STATE_COOKIE = "hgc_yt_oauth_state"


@app.get("/api/youtube/oauth/connect")
def youtube_oauth_connect(reauthorize: bool = False, user: str = Depends(current_user)):
    if not youtube_oauth.client_json_available():
        raise HTTPException(409, "YouTube OAuth client JSON not found on the server — see docs/youtube-oauth.md")
    try:
        auth_url, state = youtube_oauth.authorization_url(reauthorize=reauthorize)
    except Exception as e:
        raise HTTPException(500, f"Could not start YouTube OAuth: {e}")
    resp = RedirectResponse(auth_url, status_code=302)
    resp.set_cookie(OAUTH_STATE_COOKIE, state, max_age=600, httponly=True, samesite="lax", secure=True)
    return resp


@app.get("/api/youtube/oauth/callback")
def youtube_oauth_callback(request: Request, code: str | None = None, state: str | None = None,
                            error: str | None = None, user: str = Depends(current_user)):
    cookie_state = request.cookies.get(OAUTH_STATE_COOKIE)
    if error:
        db.log_event("warning", "system", f"YouTube OAuth declined or failed: {error}")
        return RedirectResponse("/#/youtube", status_code=302)
    if not state or not cookie_state or state != cookie_state:
        raise HTTPException(400, "OAuth state mismatch — please try connecting again")
    state_payload = youtube_oauth.parse_state(state)
    code_verifier = state_payload.get("cv") if state_payload else None
    if not code_verifier:
        raise HTTPException(400, "OAuth state mismatch — please try connecting again")
    if not code:
        raise HTTPException(400, "missing authorization code")
    try:
        youtube_oauth.exchange_code(code, code_verifier)
        identity = youtube_oauth.get_identity(force=True)
    except Exception as e:
        db.log_event("error", "system", f"YouTube OAuth callback failed: {e}")
        raise HTTPException(500, "Could not complete the YouTube connection")
    if identity.get("connected"):
        youtube_oauth.reconcile_bindings_on_connect(identity.get("channel_id"))
        db.log_event("info", "system", f"YouTube account connected: {identity.get('channel_title')}")
        # Auto-bind any station that has a stream key saved but no binding yet, so the operator
        # doesn't have to click "Bind station to YouTube stream" after every fresh connect.
        # Deliberately skipped for a station that already has ANY binding (even a stale one) —
        # re-matching a rotated key/changed broadcast/changed account stays a manual Re-bind
        # action (see youtube_oauth.discover_and_bind's docstring and the UI's Re-bind button).
        for sid in config.STATION_IDS:
            if youtube_oauth.get_binding(sid) is not None:
                continue
            key = _yt_read(sid).get("YOUTUBE_STREAM_KEY", "")
            if len(key) < 4:
                continue
            try:
                youtube_oauth.discover_and_bind(sid, key)
                db.log_event("info", "stream", "YouTube station auto-bound after account connect", sid)
            except RuntimeError as e:
                db.log_event("warning", "stream", f"YouTube auto-bind after connect did not complete: {e}", sid)
    resp = RedirectResponse("/#/youtube", status_code=302)
    resp.delete_cookie(OAUTH_STATE_COOKIE)
    return resp


@app.get("/api/youtube/oauth/status")
def youtube_oauth_status(force: bool = False, user: str = Depends(current_user)):
    if not youtube_oauth.client_json_available():
        return {"connected": False, "client_configured": False}
    identity = youtube_oauth.get_identity(force=force)
    return {"client_configured": True, **identity}


@app.post("/api/youtube/oauth/disconnect")
def youtube_oauth_disconnect(user: str = Depends(current_user)):
    youtube_oauth.disconnect()
    youtube_oauth.invalidate_health_cache()
    db.log_event("info", "system", "YouTube account disconnected")
    return {"ok": True}


@app.get("/api/stations/{sid}/youtube/broadcast")
def youtube_broadcast_state(sid: str, force: bool = False, user: str = Depends(current_user)):
    _sid(sid)
    return youtube_oauth.get_youtube_state(sid, force=force)


@app.post("/api/stations/{sid}/youtube/broadcast/rebind")
def youtube_broadcast_rebind(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    d = _yt_read(sid)
    key = d.get("YOUTUBE_STREAM_KEY", "")
    if len(key) < 4:
        raise HTTPException(409, "No stream key saved for this station yet")
    try:
        binding = youtube_oauth.discover_and_bind(sid, key)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    db.log_event("info", "stream", "YouTube broadcast re-bound to a discovered stream/broadcast", sid)
    return binding


class YouTubeTransitionBody(BaseModel):
    status: str


@app.post("/api/stations/{sid}/youtube/broadcast/{broadcast_id}/transition")
def youtube_broadcast_transition(sid: str, broadcast_id: str, body: YouTubeTransitionBody, user: str = Depends(current_user)):
    _sid(sid)
    if body.status not in ("testing", "live", "complete"):
        raise HTTPException(400, "invalid transition status")
    # Backend-authoritative legality check (see youtube_oauth.legal_transitions) — this is what
    # actually prevents the UI-safety bug found in the 2026-09-20/21 outage (a `complete`
    # broadcast still showing enabled Start Testing / Go Live buttons): the frontend's buttons
    # are a display hint only, this is the real gate. Forced fresh (not cached) so a mutation
    # is never allowed against a stale lifecycle read.
    state = youtube_oauth.get_youtube_state(sid, force=True)
    if body.status not in (state.get("legal_transitions") or []):
        raise HTTPException(409, f"'{body.status}' is not a legal transition from the current "
                                  f"lifecycle ({state.get('lifecycle_status') or 'unknown'})")
    try:
        youtube_oauth.transition_broadcast(sid, broadcast_id, body.status)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        db.log_event("error", "stream", f"YouTube broadcast transition to {body.status} failed: {e}", sid)
        raise HTTPException(500, f"Transition failed: {e}")
    db.log_event("warning", "stream", f"Operator transitioned YouTube broadcast to {body.status}", sid)
    return {"ok": True}


@app.post("/api/stations/{sid}/youtube/test")
def youtube_test(sid: str, user: str = Depends(current_user)):
    """Network test of the RTMPS ingest endpoint (DNS + TCP + TLS). The key itself can only be
    validated by publishing, which is what Start Output does."""
    import socket, ssl
    from urllib.parse import urlparse
    _sid(sid)
    u = urlparse(_yt_read(sid)["YOUTUBE_RTMPS_URL"])
    host, port = u.hostname, u.port or (443 if u.scheme == "rtmps" else 1935)
    t0 = time.time()
    try:
        ip = socket.gethostbyname(host)
        with socket.create_connection((host, port), timeout=6) as sock:
            if u.scheme == "rtmps":
                ctx = ssl.create_default_context()
                with ctx.wrap_socket(sock, server_hostname=host) as tls:
                    cert = tls.getpeercert(); proto = tls.version()
            else:
                cert, proto = None, "plain"
        ms = int((time.time() - t0) * 1000)
        return {"ok": True, "host": host, "ip": ip, "port": port, "tls": proto, "ms": ms,
                "cert_subject": dict(x[0] for x in cert["subject"]) if cert else None,
                "note": "Endpoint reachable. The stream key is only verified when the output publishes."}
    except Exception as e:
        return {"ok": False, "host": host, "port": port, "error": str(e)}


# ---------------------------------------------------------------------------
# Monitoring & Alerts (see docs/monitoring-alerts.md) — telemetry history, the semantic
# health this page shares with /v1/health/broadcast, and safe test/simulation actions.
# Real incidents reuse the existing events/alerts tables (db.log_event/resolve_alerts) —
# see youtube_ingest/youtube_lifecycle categories raised from the watchdog — rather than a
# second, parallel incident system.
TELEMETRY_RANGES = {"30m": 1800, "1h": 3600, "6h": 21600, "24h": 86400, "7d": 604800}


def _telemetry_series(sid: str, range_key: str) -> dict:
    seconds = TELEMETRY_RANGES.get(range_key, 3600)
    rows = db.query_telemetry(sid, time.time() - seconds)
    # Downsample for the longer ranges — a browser chart doesn't need one point per 15s over
    # 7 days, and this keeps the response small without a separate rollup table.
    target_points = 360
    if len(rows) > target_points:
        step = len(rows) / target_points
        rows = [rows[int(i * step)] for i in range(target_points)]
    now = time.time()
    last_ts = rows[-1]["ts"] if rows else None
    age = (now - last_ts) if last_ts else None
    freshness = "no_data" if age is None else ("live" if age < 45 else "stale")

    def stats(key):
        vals = [r[key] for r in rows if r[key] is not None]
        if not vals:
            return {"current": None, "min": None, "avg": None, "max": None}
        return {"current": vals[-1], "min": min(vals), "avg": round(sum(vals) / len(vals), 3), "max": max(vals)}

    return {
        "station": sid, "range": range_key, "sample_count": len(rows), "freshness": freshness,
        "last_sample_age_sec": round(age, 1) if age is not None else None,
        "points": [{"ts": r["ts"], "fps": r["fps"], "speed": r["speed"], "bitrate_kbps": r["bitrate_kbps"],
                    "overall_level": r["overall_level"]} for r in rows],
        "fps": stats("fps"), "speed": stats("speed"), "bitrate_kbps": stats("bitrate_kbps"),
    }


@app.get("/api/monitoring/telemetry")
def monitoring_telemetry(station: str = "lofi", range: str = "1h", user: str = Depends(current_user)):
    _sid(station)
    if range not in TELEMETRY_RANGES:
        raise HTTPException(400, f"range must be one of {list(TELEMETRY_RANGES)}")
    return _telemetry_series(station, range)


@app.get("/api/monitoring/overview")
def monitoring_overview(station: str = "lofi", user: str = Depends(current_user)):
    _sid(station)
    stream = _stream_status(station)
    st = db.get_settings(station)
    health = _youtube_health(station, stream, st)
    yt_state = youtube_oauth.get_youtube_state(station)
    open_incidents = db.q("SELECT id,severity,category,title,message,updated_at,count FROM alerts "
                           "WHERE state IN ('open','acknowledged') AND category IN "
                           "('stream','silence','usb','youtube_ingest','youtube_lifecycle') "
                           "ORDER BY updated_at DESC LIMIT 20")
    return {
        "station": station,
        "monitoring_active": True,   # this endpoint answering IS the local-monitoring-active signal
        "external_monitor": {"configured": True, "label": "hetzner-usg (external)",
                              "note": "HGC cannot observe this monitor's own last-check time from here — use Send Test Push to verify the channel end-to-end."},
        "local_monitor": {"configured": True, "label": "pi-node-01 (LAN-local)",
                           "note": "Same limitation as above — verified via the same test push."},
        "alerting_armed": _ntfy_topic() is not None,
        "email": email_status(),
        "broadcast_health": health["overall"],
        "youtube": {"lifecycle_status": yt_state.get("lifecycle_status"), "stream_status": yt_state.get("stream_status"),
                    "bound": yt_state.get("bound"), "connected": yt_state.get("connected")},
        "encoder": {"fps": stream.get("fps"), "speed": health.get("speed"), "bitrate_kbps": stream.get("bitrate_kbps"),
                    "drop_frames": stream.get("drop_frames"), "state": stream.get("state"),
                    "uptime_sec": stream.get("uptime_sec"), "restarts": stream.get("restarts")},
        "liquidsoap_alive": liq.alive(station),
        "open_incidents": [dict(r) for r in open_incidents],
        "open_incident_count": len(open_incidents),
    }


ALERT_RULES = [
    {"key": "youtube_ingest", "condition": "YouTube liveStream ingest inactive while connected+bound", "severity": "critical"},
    {"key": "youtube_lifecycle", "condition": "YouTube broadcast lifecycle is complete/revoked", "severity": "warning"},
    {"key": "stream_stall_heartbeat", "condition": "No FFmpeg -progress heartbeat for 30s", "severity": "critical"},
    {"key": "stream_stall_first", "condition": "No first FFmpeg -progress line 20s after start", "severity": "critical"},
    {"key": "stream_stall_forward", "condition": "FFmpeg heartbeat live but frame/out_time frozen 30s", "severity": "critical"},
    {"key": "liquidsoap_stall", "condition": "Audio position frozen 90s while a track is on air", "severity": "critical"},
    {"key": "silence", "condition": "Output silent (RMS < 0.0005) for 90s while a track is on air", "severity": "critical"},
    {"key": "usb", "condition": "Media drive unmounted, read-only, or filesystem in shutdown state", "severity": "critical"},
    {"key": "speed_degraded", "condition": "Realtime speed < 0.85x", "severity": "warning"},
    {"key": "drop_frames", "condition": "Dropped frames > 50 this run", "severity": "warning"},
]


@app.get("/api/monitoring/rules")
def monitoring_rules(user: str = Depends(current_user)):
    """Fixed defaults for this release — see docs/monitoring-alerts.md for why these aren't
    yet operator-editable (thresholds live in code next to the checks they describe, so they
    can never drift out of sync with what's actually being evaluated)."""
    return {"rules": ALERT_RULES}


class MonitoringTestBody(BaseModel):
    kind: str   # push | simulate_down | simulate_warning | simulate_recovery


@app.post("/api/monitoring/test")
def monitoring_test(body: MonitoringTestBody, station: str = "lofi", user: str = Depends(current_user)):
    _sid(station)
    if body.kind == "push":
        ok = ntfy_send("HUNGREE Goat TEST [Control]", f"Test push from {station} — if you see this, alerting is working.", "default")
        if not ok:
            raise HTTPException(409, "No ntfy topic configured — see docs/monitoring-alerts.md")
        return {"ok": True}
    if body.kind == "email":
        ok, err = email_send("HUNGREE Goat TEST", f"Test email from {station} — if you see this, Resend alerting is working.")
        if not ok:
            raise HTTPException(409, err or "Email send failed — see docs/monitoring-alerts.md")
        return {"ok": True}
    if body.kind == "simulate_down":
        db.log_event("critical", "test", f"[TEST] Simulated outage on {station} — no real service was affected", station)
        ntfy_send("HUNGREE Goat TEST OUTAGE [Control]", f"[TEST] Simulated outage on {station} — not a real incident.", "default")
        return {"ok": True}
    if body.kind == "simulate_warning":
        db.log_event("warning", "test", f"[TEST] Simulated warning on {station} — no real service was affected", station)
        return {"ok": True}
    if body.kind == "simulate_recovery":
        n = db.resolve_alerts("test", station)
        ntfy_send("HUNGREE Goat TEST RECOVERED [Control]", f"[TEST] Simulated recovery on {station}.", "default")
        return {"ok": True, "resolved": n}
    raise HTTPException(400, "kind must be one of: push, email, simulate_down, simulate_warning, simulate_recovery")


@app.get("/api/version")
def version():
    return {"assets": _asset_version()}


def _asset_version() -> str:
    """index.html names every built file by its hash, so it changes exactly when the panel does."""
    try:
        return hashlib.sha1((config.STATIC_DIR / "index.html").read_bytes()).hexdigest()[:10]
    except OSError:
        return "none"


# ---------------------------------------------------------------------------
# Go Live From This Device: authenticated WebSocket carrying raw PCM from the browser's
# microphone → FFmpeg (MP3) → Liquidsoap's live harbor mount. Only the control backend
# talks to the harbor; the browser never sees ports, passwords or the control socket.
DJ_SESSIONS: dict[str, dict] = {}


@app.websocket("/api/stations/{sid}/dj/ws")
async def dj_ws(websocket: WebSocket, sid: str):
    user = auth.check(websocket.cookies.get(auth.COOKIE))
    if not user or sid not in config.STATIONS:
        await websocket.close(code=4401)
        return
    await websocket.accept()
    st = config.station(sid)
    rate = int(websocket.query_params.get("rate", "48000")); ch = int(websocket.query_params.get("channels", "1"))
    rate = rate if rate in (44100, 48000) else 48000; ch = 1 if ch != 2 else 2
    pw = (config.SECRETS_DIR / f"live-{sid}.password").read_text().strip()
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-f", "s16le", "-ar", str(rate), "-ac", str(ch), "-i", "pipe:0",
           "-ac", "2", "-ar", "48000", "-c:a", "libmp3lame", "-b:a", "192k", "-content_type", "audio/mpeg", "-ice_name", "HUNGREE Goat DJ",
           "-f", "mp3", f"icecast://source:{pw}@127.0.0.1:{st['live_port']}/live"]
    proc = await __import__("asyncio").create_subprocess_exec(*cmd, stdin=__import__("asyncio").subprocess.PIPE, stderr=__import__("asyncio").subprocess.PIPE)
    DJ_SESSIONS[sid] = {"user": user, "since": time.time(), "bytes": 0}
    db.log_event("info", "stream", f"DJ session opened from the browser by {user}", sid)
    try:
        while True:
            msg = await websocket.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            data = msg.get("bytes")
            if data:
                DJ_SESSIONS[sid]["bytes"] += len(data)
                try:
                    proc.stdin.write(data); await proc.stdin.drain()
                except (BrokenPipeError, ConnectionResetError):
                    err = (await proc.stderr.read()).decode(errors="replace")[-300:]
                    db.log_event("error", "stream", f"DJ audio pipe closed: {err.strip() or 'ffmpeg exited'}", sid)
                    await websocket.send_text(json.dumps({"error": "encoder stopped"}))
                    break
            elif msg.get("text"):
                t = msg["text"]
                if t == "ping":
                    await websocket.send_text(json.dumps({"ok": True, "bytes": DJ_SESSIONS[sid]["bytes"], "live": liq.state(sid).get("live")}))
    except WebSocketDisconnect:
        pass
    finally:
        DJ_SESSIONS.pop(sid, None)
        try:
            proc.stdin.close()
        except Exception:
            pass
        try:
            await __import__("asyncio").wait_for(proc.wait(), 3)
        except Exception:
            proc.kill()
        db.log_event("info", "stream", "DJ session closed", sid)


class DjBody(BaseModel):
    live: bool


@app.post("/api/stations/{sid}/dj/take")
def dj_take(sid: str, body: DjBody, user: str = Depends(current_user)):
    """Take Live = let the live input take priority; Return = hand back to scheduled music."""
    _sid(sid)
    db.set_setting(sid, "live_mic_enabled", body.live)
    try:
        liq.set_var(sid, "live_enabled", body.live)
    except liq.LiqError as e:
        raise HTTPException(503, f"audio engine unavailable: {e}")
    db.log_event("warning" if body.live else "info", "fallback", ("Operator took the station LIVE from the browser" if body.live else "Returned to scheduled music"), sid)
    return {"ok": True, "live": body.live, "session": DJ_SESSIONS.get(sid)}


@app.get("/api/stations/{sid}/dj/status")
def dj_status(sid: str, user: str = Depends(current_user)):
    _sid(sid)
    st = liq.state(sid)
    return {"session": DJ_SESSIONS.get(sid), "harbor_connected": st.get("live") is True, "on_air": st.get("on_air_source") == "live",
            "enabled": bool(db.get_setting(sid, "live_mic_enabled")), "secure_context_required": True}


# ---------------------------------------------------------------------------
# Player skins (private management)
from . import skins as skins_mod  # noqa: E402


@app.get("/api/skins")
def skins_list(user: str = Depends(current_user)):
    d = skins_mod.load()
    all_skins = skins_mod.public_list(include_disabled=True, asset_prefix="/api/skins/assets/")
    rows = {x["id"]: x for x in d["skins"]}
    for x in all_skins:   # a file that vanished from the drive is said out loud, not drawn as a dead player
        v = (rows.get(x["id"]) or {}).get("video")
        x["video_missing"] = bool(v and skins_mod._is_managed(v) and not (skins_mod.SKINS_DIR / v).is_file())
    return {"skins": all_skins, "default": d.get("default"),
            "built_in_count": sum(1 for s in all_skins if s["source"] == "built-in"),
            "custom_count": sum(1 for s in all_skins if s["source"] == "custom"),
            "ambience_options": [{"key": k, "label": v} for k, v in skins_mod.AMBIENCE_LABELS.items()]}


@app.get("/api/skins/assets/{name}")
def skin_asset_admin(name: str, w: int | None = None, user: str = Depends(current_user)):
    """Same file, same rules as public_api.py's /v1/skins/assets/{name} — this exists
    only because control.hungreegoat.com's gateway vhost blocks /v1/ wholesale (on
    purpose: it keeps the public tracks/audio/stream API off the operator-only domain),
    which meant every thumbnail/video/image the Admin UI tried to render 404'd whenever
    Admin was reached through that real domain instead of localhost/LAN. /api/ is already
    proxied through there, so Admin's own <img>/<video> src values point here instead
    (see skins.py::public_list's asset_prefix) while the public player keeps using /v1/."""
    if "/" in name or name.startswith("."):
        raise HTTPException(404)
    p = skins_mod.SKINS_DIR / name
    if not p.is_file():
        raise HTTPException(404)
    if w in live.WIDTHS and p.suffix.lower() in config.IMAGE_EXTS:
        small = live.thumb(p, w)
        if small:
            return FileResponse(small, media_type="image/webp", headers={"Cache-Control": "private, max-age=604800"})
    return FileResponse(p, headers={"Cache-Control": "private, max-age=604800"})


class SkinBody(BaseModel):
    name: str
    description: str = ""
    enabled: bool = True
    accent: str | None = None
    ambience: dict | None = None
    order: int | None = None
    time_mode: str = "always"
    time_variants: dict | None = None
    broadcast_eligible: bool | None = None


@app.post("/api/skins")
def skins_create(body: SkinBody, user: str = Depends(current_user)):
    s = skins_mod.upsert(body.model_dump())
    db.log_event("info", "system", f"Player skin created: {body.name}")
    return s


@app.post("/api/skins/draft")
def skins_draft_create(user: str = Depends(current_user)):
    """Backs the New Skin modal (see skins.create_draft): a real, uploadable-into skin row
    exists from the moment the modal opens, invisible everywhere else until Save."""
    return skins_mod.create_draft()


@app.put("/api/skins/{skin_id}")
def skins_update(skin_id: str, body: SkinBody, user: str = Depends(current_user)):
    try:
        return skins_mod.upsert(body.model_dump(), skin_id, finalize_draft=True)
    except KeyError:
        raise HTTPException(404)


@app.delete("/api/skins/{skin_id}")
def skins_delete(skin_id: str, user: str = Depends(current_user)):
    try:
        skins_mod.delete(skin_id)
    except KeyError:
        raise HTTPException(404)
    db.log_event("info", "system", f"Player skin deleted: {skin_id}")
    return {"ok": True}


@app.post("/api/skins/{skin_id}/default")
def skins_default(skin_id: str, user: str = Depends(current_user)):
    skins_mod.set_default(None if skin_id == "none" else skin_id)
    return {"ok": True}


class SkinOrder(BaseModel):
    order: list[str]


@app.post("/api/skins/reorder")
def skins_reorder(body: SkinOrder, user: str = Depends(current_user)):
    skins_mod.reorder(body.order)
    return {"ok": True}


@app.post("/api/skins/{skin_id}/asset/{kind}")
async def skins_asset(skin_id: str, kind: str, time_key: str | None = None, file: UploadFile | None = File(None),
                      upload_id: str | None = None, filename: str | None = None, user: str = Depends(current_user)):
    if kind not in ("video", "image", "thumbnail"):
        raise HTTPException(400)
    if time_key is not None and time_key not in skins_mod.TIMES:
        raise HTTPException(400, "bad time_key")
    src = _incoming(file, upload_id, filename)
    data = await src.read()
    if isinstance(src, live.StoredUpload):
        src.close()
    if len(data) > 120 * 1024 * 1024:
        raise HTTPException(413, "asset too large (120 MB max)")
    try:
        # ffprobe validation, the auto-thumbnail ffmpeg run and the file write can take
        # seconds per video; doing them on the event loop stalled every other request to
        # Control (internal ones from the audio/stream processes included) for that long —
        # multiplied by ten during a Batch Upload. skins.py serializes its manifest writes.
        name = await asyncio.to_thread(skins_mod.store_asset, skin_id, kind, src.filename or "asset", data, time_key)
        probe = await asyncio.to_thread(skins_mod.probe_asset, name) if kind != "thumbnail" else None
    except ValueError as e:
        raise HTTPException(400, str(e))
    except KeyError:
        raise HTTPException(404)
    db.log_event("info", "system", f"Player skin asset uploaded: {skin_id} ({kind}{' '+time_key if time_key else ''})")
    row = skins_mod.get(skin_id) or {}
    thumb = row.get("thumbnail")
    return {"ok": True, "file": name, "probe": probe, "thumbnail": f"/api/skins/assets/{thumb}" if thumb else None}


@app.post("/api/skins/{skin_id}/thumbnail/generate")
def skins_thumb_generate(skin_id: str, source: str, user: str = Depends(current_user)):
    """'Generate from visual': still frame from the video, or a resized copy of the image."""
    try:
        name = skins_mod.generate_thumbnail(skin_id, source)
    except KeyError:
        raise HTTPException(404, "source asset not found")
    except RuntimeError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "file": name}


# ---------------------------------------------------------------------------
# YouTube Broadcast Visuals (private management) — layered on the skins registry above;
# see hgc/broadcast.py for the model.
from . import broadcast as broadcast_mod  # noqa: E402


@app.get("/api/broadcast")
def broadcast_get(user: str = Depends(current_user)):
    return broadcast_mod.public_state()


class BroadcastMode(BaseModel):
    mode: str
    single_visual: str | None = None
    active_collection: str | None = None


@app.post("/api/broadcast/mode")
def broadcast_mode(body: BroadcastMode, user: str = Depends(current_user)):
    try:
        broadcast_mod.set_mode(body.mode, body.single_visual, body.active_collection)
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.log_event("info", "system", f"Broadcast mode set: {body.mode}")
    return broadcast_mod.public_state()


class BroadcastCollection(BaseModel):
    name: str
    order: str = "sequential"
    video_ids: list[str] = []


@app.post("/api/broadcast/collections")
def broadcast_collection_create(body: BroadcastCollection, user: str = Depends(current_user)):
    c = broadcast_mod.upsert_collection(body.model_dump())
    db.log_event("info", "system", f"Broadcast collection created: {body.name}")
    return c


@app.put("/api/broadcast/collections/{cid}")
def broadcast_collection_update(cid: str, body: BroadcastCollection, user: str = Depends(current_user)):
    try:
        return broadcast_mod.upsert_collection(body.model_dump(), cid)
    except KeyError:
        raise HTTPException(404)


class BroadcastCollectionAdd(BaseModel):
    video_ids: list[str]


@app.post("/api/broadcast/collections/{cid}/videos")
def broadcast_collection_add(cid: str, body: BroadcastCollectionAdd, user: str = Depends(current_user)):
    """Append skins to a collection without rewriting its whole list (used by Batch Upload's
    "Add to Broadcast Visual rotation"); idempotent, so a retry never duplicates an entry."""
    try:
        c = broadcast_mod.add_to_collection(cid, body.video_ids)
    except KeyError:
        raise HTTPException(404, "no such collection")
    except ValueError as e:
        raise HTTPException(400, str(e))
    db.log_event("info", "system", f"Added {len(body.video_ids)} visual(s) to broadcast collection: {c.get('name') or cid}")
    return c


class BroadcastCollectionOrder(BaseModel):
    video_ids: list[str]


@app.put("/api/broadcast/collections/{cid}/order")
def broadcast_collection_order(cid: str, body: BroadcastCollectionOrder, user: str = Depends(current_user)):
    """Drag-and-drop reorder on Broadcast Visuals: replaces the collection's rotation order
    in one atomic write (see broadcast.set_order). 409 if the page was stale."""
    try:
        c = broadcast_mod.set_order(cid, body.video_ids)
    except KeyError:
        raise HTTPException(404, "no such collection")
    except ValueError as e:
        raise HTTPException(409, str(e))
    db.log_event("info", "system", f"Broadcast collection reordered: {c.get('name') or cid}")
    return c


@app.delete("/api/broadcast/collections/{cid}")
def broadcast_collection_delete(cid: str, user: str = Depends(current_user)):
    try:
        broadcast_mod.delete_collection(cid)
    except KeyError:
        raise HTTPException(404)
    return {"ok": True}


# ---------------------------------------------------------------------------
# HUNGREE Goat DJ Studio: Auto-DJ, Workout Profiles, Mastering, Mixes
from . import dj as dj_mod  # noqa: E402


@app.get("/api/dj/manifest")
def dj_manifest(station: str = "lofi", playlist: str = "workout", user: str = Depends(current_user)):
    _sid(station)
    try:
        return dj_mod.manifest(station, playlist)
    except KeyError:
        raise HTTPException(404, "no such playlist")


class WorkoutProfileBody(BaseModel):
    name: str
    workout_type: str = "general"
    default_duration_sec: int = 1800
    default_intensity: str = "moderate"
    double_time: bool = True
    max_tempo_adjust_pct: float = 6
    transition_duration_sec: float = 8
    transition_type: str = "blend"
    energy_curve: str = "warmup,build,peak,cooldown"
    artist_repeat_gap: int = 3
    recent_history_window: int = 20
    mastering_preset: str = "workout_streaming"
    enabled: bool = True
    tempo_mode: str = "automatic"
    tempo_boost_pct: float | None = None
    target_bpm: float | None = None


@app.get("/api/dj/profiles")
def dj_profiles_list(user: str = Depends(current_user)):
    return dj_mod.profile_list()


@app.post("/api/dj/profiles")
def dj_profiles_create(body: WorkoutProfileBody, user: str = Depends(current_user)):
    try:
        return dj_mod.profile_upsert(body.model_dump())
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.put("/api/dj/profiles/{pid}")
def dj_profiles_update(pid: int, body: WorkoutProfileBody, user: str = Depends(current_user)):
    try:
        return dj_mod.profile_upsert(body.model_dump(), pid)
    except KeyError:
        raise HTTPException(404)
    except ValueError as e:
        raise HTTPException(400, str(e))


@app.delete("/api/dj/profiles/{pid}")
def dj_profiles_delete(pid: int, user: str = Depends(current_user)):
    try:
        dj_mod.profile_delete(pid)
    except KeyError:
        raise HTTPException(404)
    return {"ok": True}


@app.get("/api/dj/mixes")
def dj_mixes_list(station: str | None = None, user: str = Depends(current_user)):
    return dj_mod.mix_list(station)


@app.get("/api/dj/mixes/{mid}")
def dj_mix_get(mid: int, user: str = Depends(current_user)):
    m = dj_mod.mix_get(mid)
    if not m:
        raise HTTPException(404)
    m = dict(m)
    m["recipe"] = dj_mod.mix_recipe(mid)
    return m


class MixCreateBody(BaseModel):
    station: str = "lofi"
    title: str | None = None
    playlist_id: int | None = None
    profile_id: int | None = None
    workout_type: str = "general"
    intensity: str = "moderate"
    target_duration_sec: float = 300
    mastering_preset: str = "workout_streaming"


@app.post("/api/dj/mixes")
def dj_mix_create(body: MixCreateBody, user: str = Depends(current_user)):
    _sid(body.station)
    title = body.title or dj_mod.mix_title(body.workout_type, body.intensity, body.target_duration_sec)
    m = dj_mod.mix_create(station=body.station, title=title, playlist_id=body.playlist_id, profile_id=body.profile_id,
                          workout_type=body.workout_type, intensity=body.intensity,
                          target_duration_sec=body.target_duration_sec, mastering_preset=body.mastering_preset)
    db.log_event("info", "system", f"DJ mix started: {title}", body.station)
    return m


class MixGenerateBody(BaseModel):
    playlist: str = "workout"
    transition_sec: float = 8
    transition_type: str = "blend"
    # Real playback-speed acceleration (see dj_orchestrator.py _resolve_tempo) — "automatic"
    # derives a boost from the mix's own intensity; "original" applies none.
    tempo_mode: str = "automatic"
    tempo_boost_pct: float | None = None
    target_bpm: float | None = None
    key_lock: bool = True


@app.post("/api/dj/mixes/{mid}/generate")
def dj_mix_generate(mid: int, body: MixGenerateBody, user: str = Depends(current_user)):
    """Kick off the real record -> master -> save pipeline in a background subprocess (see
    hgc/dj_orchestrator.py). Progress is just the mix's own `status` column (creating ->
    recording -> mastering -> ready/failed) — poll GET /api/dj/mixes/{mid}, no separate
    job-state endpoint needed."""
    m = dj_mod.mix_get(mid)
    if not m:
        raise HTTPException(404)
    if m["status"] in ("recording", "mastering"):
        return m

    def run():
        import subprocess, sys
        try:
            cmd = [sys.executable, "-m", "hgc.dj_orchestrator", "generate",
                   "--mix-id", str(mid), "--station", m["station"], "--playlist", body.playlist,
                   "--duration", str(m["target_duration_sec"]),
                   "--transition-sec", str(body.transition_sec), "--transition-type", body.transition_type,
                   "--tempo-mode", body.tempo_mode, "--key-lock", "1" if body.key_lock else "0"]
            if body.tempo_boost_pct is not None:
                cmd += ["--tempo-boost-pct", str(body.tempo_boost_pct)]
            if body.target_bpm is not None:
                cmd += ["--target-bpm", str(body.target_bpm)]
            r = subprocess.run(
                cmd, cwd=str(config.APP_DIR), capture_output=True, text=True,
                timeout=max(600, m["target_duration_sec"] * 2 + 300))
            if r.returncode != 0:
                db.log_event("error", "system", f"DJ mix generate failed (#{mid}): {r.stderr[-800:]}", m["station"])
        except Exception as e:
            db.log_event("error", "system", f"DJ mix generate error (#{mid}): {e}", m["station"])
    threading.Thread(target=run, daemon=True).start()
    return dj_mod.mix_get(mid)


class MixStatusBody(BaseModel):
    status: str
    actual_duration_sec: float | None = None
    measured_lufs: float | None = None
    measured_true_peak_db: float | None = None
    sample_rate: int | None = None
    bit_depth: int | None = None
    notes: str | None = None
    title: str | None = None


@app.put("/api/dj/mixes/{mid}")
def dj_mix_update(mid: int, body: MixStatusBody, user: str = Depends(current_user)):
    if not dj_mod.mix_get(mid):
        raise HTTPException(404)
    fields = {k: v for k, v in body.model_dump().items() if k != "status" and v is not None}
    try:
        return dj_mod.mix_set_status(mid, body.status, **fields)
    except ValueError as e:
        raise HTTPException(400, str(e))


class MixRecipeBody(BaseModel):
    tracks: list[dict]


@app.post("/api/dj/mixes/{mid}/recipe")
def dj_mix_recipe(mid: int, body: MixRecipeBody, user: str = Depends(current_user)):
    if not dj_mod.mix_get(mid):
        raise HTTPException(404)
    dj_mod.mix_set_recipe(mid, body.tracks)
    return {"ok": True}


@app.post("/api/dj/mixes/{mid}/upload")
async def dj_mix_upload(mid: int, raw: bool = False, file: UploadFile = File(...), user: str = Depends(current_user)):
    """Save the mastered (or, with ?raw=1, pre-master) recording for a mix. Transactional in
    spirit: the mix's `status` only becomes 'ready' via a separate PUT after this succeeds
    and ffprobe confirms the file is really decodable — never on upload alone."""
    m = dj_mod.mix_get(mid)
    if not m:
        raise HTTPException(404)
    data = await file.read()
    if len(data) < 44:  # smaller than a bare WAV header — definitely not real audio
        raise HTTPException(400, "file too small to be real audio")
    ext = Path(file.filename or "mix.wav").suffix.lower() or ".wav"
    target_dir = config.MIXES_RAW_DIR if raw else config.MIXES_DIR
    name = f"mix-{mid}{'-raw' if raw else ''}{ext}"
    dest = target_dir / name
    tmp = dest.with_suffix(".tmp")
    tmp.write_bytes(data)
    import subprocess
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration,size", "-select_streams", "a:0",
                        "-show_entries", "stream=sample_rate,channels", "-of", "json", str(tmp)],
                       capture_output=True, text=True, timeout=30)
    try:
        probe = json.loads(r.stdout or "{}")
    except json.JSONDecodeError:
        probe = {}
    if r.returncode != 0 or not probe.get("streams"):
        tmp.unlink(missing_ok=True)
        raise HTTPException(400, "uploaded file is not decodable audio")
    tmp.replace(dest)
    field = "raw_filename" if raw else "filename"
    dj_mod.mix_set_status(mid, m["status"], **{field: name, "file_size": len(data)})
    return {"ok": True, "file": name, "probe": {
        "duration": float((probe.get("format") or {}).get("duration") or 0),
        "sample_rate": int((probe["streams"][0]).get("sample_rate") or 0),
        "channels": int((probe["streams"][0]).get("channels") or 0),
    }}


@app.get("/api/dj/mixes/{mid}/audio.wav")
def dj_mix_audio(mid: int, request: Request, user: str = Depends(current_user)):
    m = dj_mod.mix_get(mid)
    if not m or not m.get("filename"):
        raise HTTPException(404)
    p = config.MIXES_DIR / m["filename"]
    if not p.is_file():
        raise HTTPException(404)
    size = p.stat().st_size
    hdr = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400", "Content-Type": "audio/wav"}
    rng = request.headers.get("range")
    if rng and rng.startswith("bytes="):
        a, _, b = rng[6:].partition("-")
        start = int(a) if a else max(0, size - int(b or 0)); end = int(b) if (b and a) else size - 1
        end = min(end, size - 1)
        if start > end:
            raise HTTPException(416)
        def gen():
            with open(p, "rb") as f:
                f.seek(start); left = end - start + 1
                while left > 0:
                    chunk = f.read(min(65536, left)); left -= len(chunk)
                    if not chunk:
                        break
                    yield chunk
        hdr.update({"Content-Range": f"bytes {start}-{end}/{size}", "Content-Length": str(end - start + 1)})
        return StreamingResponse(gen(), status_code=206, headers=hdr)
    return FileResponse(p, media_type="audio/wav", headers=hdr)


@app.get("/api/dj/mixes/{mid}/download")
def dj_mix_download(mid: int, user: str = Depends(current_user)):
    m = dj_mod.mix_get(mid)
    if not m or not m.get("filename"):
        raise HTTPException(404)
    p = config.MIXES_DIR / m["filename"]
    if not p.is_file():
        raise HTTPException(404)
    return FileResponse(p, media_type="audio/wav", filename=dj_mod.safe_download_filename(m))


@app.delete("/api/dj/mixes/{mid}")
def dj_mix_delete(mid: int, user: str = Depends(current_user)):
    try:
        dj_mod.mix_delete(mid)
    except KeyError:
        raise HTTPException(404)
    db.log_event("info", "system", f"DJ mix deleted: #{mid}")
    return {"ok": True}


_DJ_ANALYSIS_STATE: dict = {"running": False, "total": 0, "done": 0, "playlist": None}


@app.post("/api/dj/analyze")
def dj_analyze_start(station: str = "lofi", playlist: str = "workout", user: str = Depends(current_user)):
    _sid(station)
    if _DJ_ANALYSIS_STATE["running"]:
        return _DJ_ANALYSIS_STATE
    try:
        pending = dj_mod.analysis_pending(station, playlist)
    except KeyError:
        raise HTTPException(404, "no such playlist")
    _DJ_ANALYSIS_STATE.update(running=True, total=len(pending), done=0, playlist=playlist)

    def run():
        try:
            import subprocess, sys
            r = subprocess.run([sys.executable, "-m", "hgc.dj_orchestrator", "analyze", "--station", station, "--playlist", playlist],
                               cwd=str(config.APP_DIR), capture_output=True, text=True, timeout=1800)
            if r.returncode != 0:
                db.log_event("error", "system", f"DJ analysis failed: {r.stderr[-500:]}", station)
            else:
                _DJ_ANALYSIS_STATE["done"] = _DJ_ANALYSIS_STATE["total"]
        except Exception as e:
            db.log_event("error", "system", f"DJ analysis error: {e}", station)
        finally:
            _DJ_ANALYSIS_STATE["running"] = False
    threading.Thread(target=run, daemon=True).start()
    return _DJ_ANALYSIS_STATE


@app.get("/api/dj/analyze/status")
def dj_analyze_status(user: str = Depends(current_user)):
    return _DJ_ANALYSIS_STATE


@app.post("/api/library/prepare-mp3")
def prepare_mp3(user: str = Depends(current_user)):
    """Pre-transcode the whole catalog for Explore mode (runs in the background)."""
    from . import public_api
    def run():
        n = 0
        for r in db.q("SELECT id FROM tracks WHERE corrupt=0 AND enabled=1"):
            if public_api.ensure_mp3(r["id"]):
                n += 1
        db.log_event("info", "media", f"Explore-mode MP3 cache ready: {n} tracks")
    threading.Thread(target=run, daemon=True).start()
    return {"ok": True}


# ---------------------------------------------------------------------------
# Public read-only API (api.hungreegoat.com) — registered before the SPA catch-all
from . import public_api  # noqa: E402
app.include_router(public_api.router)


# ---------------------------------------------------------------------------
# Static frontend
app.mount("/assets", StaticFiles(directory=str(config.STATIC_DIR / "assets")), name="assets")
# HUNGREE Goat DJ Studio (vendored Aurdour + mastering DSP — see apps/dj-studio/NOTICE.md).
# Same origin as Control on purpose: shares the hgc_session cookie (no second login), and
# every sensitive call it makes (manifest, mix save/audio) goes through the authenticated
# /api/dj/* routes above — the static shell itself carries no secrets, same as Control's own.
# Prepared to also be reachable as dj.hungreegoat.com once the gateway routes that hostname
# here (see infra/gateway/nginx/control.hungreegoat.com.conf for the existing pattern).
if config.DJ_STUDIO_DIR.exists():
    app.mount("/dj", StaticFiles(directory=str(config.DJ_STUDIO_DIR), html=True), name="dj-studio")


def _index() -> HTMLResponse:
    return HTMLResponse((config.STATIC_DIR / "index.html").read_text(), headers={"Cache-Control": "no-cache, must-revalidate"})


@app.get("/")
def index():
    return _index()


@app.get("/{path:path}")
def spa(path: str):
    p = (config.STATIC_DIR / path).resolve()
    if p.is_file() and p.is_relative_to(config.STATIC_DIR.resolve()) and not path.startswith("api/"):
        if path.startswith("app/"):       # built files: the name changes when the content does
            hdr = {"Cache-Control": "public, max-age=31536000, immutable"}
        elif p.suffix in (".js", ".css", ".html"):
            hdr = {"Cache-Control": "no-cache, must-revalidate"}
        else:
            hdr = {"Cache-Control": "public, max-age=86400"}
        return FileResponse(p, headers=hdr)
    if path.startswith(("api/", "app/")):
        raise HTTPException(404)
    return _index()
