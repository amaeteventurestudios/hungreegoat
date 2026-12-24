"""What the control panel needs on every page, in one small answer.

The old panel asked for overview, alerts, schedules, playlists and the page's own data every
five seconds. GET /api/live replaces all of that: one station, only the fields the panel draws.
Also here: small covers (a 42 px thumbnail never needs the 800 px original) and chunked
uploads (the proxy in front of the panel refuses request bodies over 100 MB).
"""
from __future__ import annotations
import hashlib
import io
import re
import threading
import time
from pathlib import Path

from . import config

THUMB_DIR = config.DATA_DIR / "thumbs"
UPLOAD_DIR = config.DATA_DIR / "uploads"
WIDTHS = (96, 520, 720)
CHUNK_MAX = 32 * 1024 * 1024
UPLOAD_MAX = 2 * 1024 * 1024 * 1024
_ID = re.compile(r"[a-f0-9]{16,40}")
_lock = threading.Lock()


def thumb(src: Path, width: int) -> Path | None:
    """A WebP copy of `src` no wider than `width`, kept on the system disk. None when the
    original can't be read as an image, so the caller serves the original instead."""
    if width not in WIDTHS:
        raise ValueError("width must be one of " + ", ".join(map(str, WIDTHS)))
    try:
        s = src.stat()
        key = hashlib.sha1(f"{src}|{s.st_mtime_ns}|{s.st_size}|{width}".encode()).hexdigest()
        out = THUMB_DIR / f"{key}.webp"
        if out.is_file():
            return out
        from PIL import Image
        with Image.open(src) as im:
            im.draft("RGB", (width * 2, width * 2))
            im = im.convert("RGB")
            im.thumbnail((width, width))
            buf = io.BytesIO()
            im.save(buf, "WEBP", quality=80)
        THUMB_DIR.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(f".{threading.get_ident()}.tmp")
        tmp.write_bytes(buf.getvalue())
        tmp.replace(out)
        return out
    except Exception:
        return None


# ---- chunked uploads -------------------------------------------------------
def _part(uid: str) -> Path:
    if not _ID.fullmatch(uid):
        raise ValueError("bad upload id")
    return UPLOAD_DIR / f"{uid}.part"


def purge_uploads(max_age: float = 6 * 3600) -> None:
    if UPLOAD_DIR.is_dir():
        for p in UPLOAD_DIR.glob("*.part"):
            try:
                if time.time() - p.stat().st_mtime > max_age:
                    p.unlink()
            except OSError:
                pass


def add_chunk(uid: str, offset: int, data: bytes) -> int:
    """Append one chunk and return the new size. A chunk that arrives twice (the browser
    retried after a dropped reply) is written over itself, never appended again."""
    if len(data) > CHUNK_MAX:
        raise ValueError("chunk too large")
    p = _part(uid)
    with _lock:
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        size = p.stat().st_size if p.exists() else 0
        if offset > size or offset < 0:
            raise ValueError(f"expected offset {size}")
        if offset + len(data) > UPLOAD_MAX:
            raise ValueError("file too large")
        with open(p, "r+b" if p.exists() else "w+b") as f:
            f.seek(offset)
            f.write(data)
            f.truncate()
        return offset + len(data)


class StoredUpload:
    """A finished chunked upload with the two things the upload routes use from Starlette's
    UploadFile: a filename and an async read(). Deletes its temporary file on close()."""

    def __init__(self, uid: str, filename: str):
        self.path = _part(uid)
        if not self.path.is_file():
            raise KeyError(uid)
        self.filename = Path(filename).name
        self._f = open(self.path, "rb")

    async def read(self, n: int = -1) -> bytes:
        return self._f.read(n)

    def close(self) -> None:
        self._f.close()
        self.path.unlink(missing_ok=True)


# ---- sign-in throttle ------------------------------------------------------
_fails: dict[str, list[float]] = {}


def login_blocked(ip: str, limit: int = 5, window: float = 60.0) -> bool:
    now = time.time()
    with _lock:
        _fails[ip] = [t for t in _fails.get(ip, []) if now - t < window]
        if not _fails[ip]:
            _fails.pop(ip)
            return False
        return len(_fails[ip]) >= limit


def login_failed(ip: str) -> None:
    with _lock:
        _fails.setdefault(ip, []).append(time.time())
