"""Tests für secret_guard. Start: python3 -m unittest discover -s tools/showcase -p "test_*.py" """

import contextlib
import io
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import secret_guard
from secret_guard import (
    ALLOW_MISSING_OCR_ENV,
    scan_directory,
    scan_file_text,
    scan_image_ocr,
    scan_text_source,
)

# Built at runtime so no token-shaped literal lives in the repository.
FAKE_TOKEN = "ghp_" + "A1" * 18


def fake_ocr(image_to_string):
    """sys.modules-Patch mit Stub-pytesseract und Stub-PIL."""
    pytesseract = types.ModuleType("pytesseract")
    pytesseract.image_to_string = image_to_string
    image = types.SimpleNamespace(open=lambda path: object())
    pil = types.ModuleType("PIL")
    pil.Image = image
    return mock.patch.dict(sys.modules, {"pytesseract": pytesseract, "PIL": pil, "PIL.Image": image})


def ocr_missing():
    return mock.patch.dict(sys.modules, {"pytesseract": None})


def opt_out(value):
    return mock.patch.dict(os.environ, {ALLOW_MISSING_OCR_ENV: value})


class TesseractNotFoundError(EnvironmentError):
    pass


class SecretGuardTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.png = self.dir / "shot.png"
        self.png.write_bytes(b"not really a png")
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop(ALLOW_MISSING_OCR_ENV, None)

    def test_clean_file_is_safe(self):
        f = self.dir / "clean.md"
        f.write_text("Nur harmloser Text.")
        result = scan_file_text(f)
        self.assertTrue(result.safe)
        self.assertEqual(result.status, "clean")
        self.assertEqual(result.summary(), "OK")

    def test_file_with_secret_is_blocked_without_leaking_value(self):
        f = self.dir / "leak.md"
        f.write_text(f"token: {FAKE_TOKEN}")
        result = scan_file_text(f)
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "secrets-found")
        self.assertIn("ghp", [x.pattern_id for x in result.findings])
        self.assertNotIn(FAKE_TOKEN, result.summary())

    def test_read_error_is_blocked(self):
        result = scan_file_text(self.dir / "missing.md")
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "scan-error")
        self.assertIn("FileNotFoundError", result.reason)
        self.assertIn("Scan fehlgeschlagen", result.summary())

    def test_missing_ocr_is_blocked(self):
        with ocr_missing():
            result = scan_image_ocr(self.png)
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "scan-unavailable")
        self.assertIn("pytesseract", result.reason)
        self.assertIn("Scan nicht verfügbar", result.summary())

    def test_missing_tesseract_binary_is_unavailable(self):
        def raise_not_found(_):
            raise TesseractNotFoundError()
        with fake_ocr(raise_not_found):
            result = scan_image_ocr(self.png)
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "scan-unavailable")

    def test_opt_out_lets_missing_ocr_pass_with_warning(self):
        stderr = io.StringIO()
        with ocr_missing(), opt_out("1"), contextlib.redirect_stderr(stderr):
            result = scan_image_ocr(self.png)
        self.assertTrue(result.safe)
        self.assertEqual(result.status, "scan-unavailable")
        self.assertIn(ALLOW_MISSING_OCR_ENV, stderr.getvalue())
        self.assertIn("shot.png", stderr.getvalue())

    def test_opt_out_requires_exact_value(self):
        with ocr_missing(), opt_out("0"):
            self.assertFalse(scan_image_ocr(self.png).safe)
        with ocr_missing(), opt_out("true"):
            self.assertFalse(scan_image_ocr(self.png).safe)

    def test_ocr_exception_is_blocked_even_with_opt_out(self):
        def boom(_):
            raise RuntimeError(f"echoes {FAKE_TOKEN}")
        with fake_ocr(boom), opt_out("1"):
            result = scan_image_ocr(self.png)
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "scan-error")
        self.assertIn("RuntimeError", result.reason)
        self.assertNotIn(FAKE_TOKEN, result.summary())

    def test_ocr_text_with_secret_is_blocked(self):
        with fake_ocr(lambda _: f"Session {FAKE_TOKEN}"):
            result = scan_image_ocr(self.png)
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "secrets-found")

    def test_ocr_clean_text_is_safe(self):
        with fake_ocr(lambda _: "Dashboard"):
            self.assertEqual(scan_image_ocr(self.png).status, "clean")

    def test_text_source_read_failure_is_blocked(self):
        def broken_dom():
            raise RuntimeError("page closed")
        result = scan_text_source(broken_dom, "dashboard")
        self.assertFalse(result.safe)
        self.assertEqual(result.status, "scan-error")
        self.assertIn("dashboard", result.reason)

    def test_text_source_clean(self):
        self.assertTrue(scan_text_source(lambda: "Hallo", "dashboard").safe)

    def test_directory_blocks_unscannable_files(self):
        (self.dir / "clean.md").write_text("ok")
        with ocr_missing():
            result = scan_directory(self.dir)
        self.assertEqual([p.name for p, _ in result.blocked], ["shot.png"])
        self.assertEqual(result.clean, 1)
        self.assertTrue(result.has_issues)

    def test_directory_reports_opted_out_images_as_unscanned(self):
        (self.dir / "clean.md").write_text("ok")
        with ocr_missing(), opt_out("1"), contextlib.redirect_stderr(io.StringIO()):
            result = scan_directory(self.dir)
        self.assertEqual(result.blocked, [])
        self.assertEqual([p.name for p, _ in result.unscanned], ["shot.png"])
        self.assertEqual(result.clean, 1)


if __name__ == "__main__":
    unittest.main()
