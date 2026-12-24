"""The control panel's own server pieces: sign-in length, sign-in throttle, small covers,
chunked uploads, and the one-request state (hgc/live.py, hgc/auth.py)."""
import asyncio
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

_tmp = tempfile.mkdtemp()
os.environ.setdefault("HGC_HOME", _tmp + "/home")
os.environ.setdefault("HGC_MEDIA", _tmp + "/media")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hgc import auth, config, db, live  # noqa: E402

config.ensure_dirs()
db.connect()
auth.bootstrap()


class Sessions(unittest.TestCase):
    def test_remember_lasts_a_year_and_plain_two_weeks(self):
        real = time.time
        for remember, days_ok, days_gone in ((True, 360, 370), (False, 13, 15)):
            tok = auth.issue("operator", remember)
            self.assertEqual(auth.check(tok), "operator")
            try:
                time.time = lambda: real() + days_ok * 86400
                self.assertEqual(auth.check(tok), "operator")
                time.time = lambda: real() + days_gone * 86400
                self.assertIsNone(auth.check(tok))
            finally:
                time.time = real

    def test_new_password_ends_old_sessions(self):
        auth.set_password("operator", "first-password")
        tok = auth.issue("operator", True)
        auth.set_password("operator", "second-password")
        self.assertIsNone(auth.check(tok))
        self.assertEqual(auth.check(auth.issue("operator", True)), "operator")

    def test_cookie_from_before_the_change_still_works(self):
        old = auth.serializer().dumps({"u": "operator", "t": time.time()})
        self.assertEqual(auth.check(old), "operator")
        stale = auth.serializer().dumps({"u": "operator", "t": time.time() - 20 * 86400})
        self.assertIsNone(auth.check(stale))

    def test_tampered_and_empty(self):
        self.assertIsNone(auth.check(auth.issue("operator") + "x"))
        self.assertIsNone(auth.check(None))

    def test_throttle(self):
        for _ in range(5):
            self.assertFalse(live.login_blocked("1.2.3.4"))
            live.login_failed("1.2.3.4")
        self.assertTrue(live.login_blocked("1.2.3.4"))
        self.assertFalse(live.login_blocked("5.6.7.8"))


class Uploads(unittest.TestCase):
    uid = "ab" * 12

    def test_pieces_join_and_a_repeat_is_harmless(self):
        self.assertEqual(live.add_chunk(self.uid, 0, b"hello "), 6)
        self.assertEqual(live.add_chunk(self.uid, 6, b"goat"), 10)
        self.assertEqual(live.add_chunk(self.uid, 6, b"goat"), 10)
        up = live.StoredUpload(self.uid, "../../x/clip.mp4")
        self.assertEqual(up.filename, "clip.mp4")
        self.assertEqual(asyncio.run(up.read()), b"hello goat")
        up.close()
        self.assertFalse(up.path.exists())

    def test_gap_and_bad_id_refused(self):
        with self.assertRaises(ValueError):
            live.add_chunk("cd" * 12, 50, b"x")
        for bad in ("../../etc/passwd", "", "ZZ" * 12):
            with self.assertRaises(ValueError):
                live.add_chunk(bad, 0, b"x")

    def test_old_leftovers_go(self):
        live.add_chunk("ef" * 12, 0, b"x")
        p = live.UPLOAD_DIR / ("ef" * 12 + ".part")
        os.utime(p, (1, 1))
        live.purge_uploads()
        self.assertFalse(p.exists())


class Covers(unittest.TestCase):
    def test_small_copy_changes_with_the_original(self):
        from PIL import Image
        src = Path(_tmp) / "c.jpg"
        Image.new("RGB", (800, 800), "red").save(src)
        a = live.thumb(src, 96)
        with Image.open(a) as im:
            self.assertEqual((im.format, im.size), ("WEBP", (96, 96)))
        Image.new("RGB", (800, 800), "blue").save(src)
        os.utime(src, (2_000_000_000, 2_000_000_000))
        self.assertNotEqual(a, live.thumb(src, 96))
        with self.assertRaises(ValueError):
            live.thumb(src, 97)

    def test_not_an_image(self):
        p = Path(_tmp) / "x.jpg"
        p.write_text("no")
        self.assertIsNone(live.thumb(p, 96))


if __name__ == "__main__":
    unittest.main()
