"""Exercise projector packaging using only miniature temporary ZIP files."""

from pathlib import Path
import struct
import sys
import tempfile
import unittest
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from haqu_apk import add_profile


FILES = ("AndroidManifest.xml", "classes.dex", "resources.arsc",
         "assets/app-legacy.js", "assets/tv.css")
PROFILE = "assets/vipvideo-projector.txt"


class HaquApkTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "in.apk"
        self.output = Path(tmp.name) / "out.apk"

    def fixture(self, *extra, skip=None):
        with zipfile.ZipFile(self.source, "w") as archive:
            for name in FILES + extra:
                if name != skip:
                    kind = zipfile.ZIP_DEFLATED if name.startswith("assets/") else zipfile.ZIP_STORED
                    archive.writestr(name, name.encode(), kind)

    def test_only_appends_compressed_profile(self):
        self.fixture("META-INF/com/android/build/gradle/app-metadata.properties")
        before = self.source.read_bytes()
        add_profile(self.source, self.output)
        self.assertEqual(self.source.read_bytes(), before)
        with zipfile.ZipFile(self.source) as old, zipfile.ZipFile(self.output) as new:
            self.assertIsNone(new.testzip())
            self.assertEqual(new.namelist(), old.namelist() + [PROFILE])
            self.assertEqual(new.read(PROFILE), b"haqu-k2-pro\n")
            self.assertEqual(new.getinfo(PROFILE).compress_type, zipfile.ZIP_DEFLATED)
            self.assertEqual(self.output.read_bytes()[:old.start_dir], before[:old.start_dir])
            for entry in old.infolist():
                self.assertEqual(new.getinfo(entry.filename).header_offset, entry.header_offset)
                self.assertEqual(new.read(entry.filename), old.read(entry))

    def reject(self):
        with self.assertRaises((ValueError, zipfile.BadZipFile)):
            add_profile(self.source, self.output)
        self.assertFalse(self.output.exists())

    def test_reject_signed_profile_and_missing_entries(self):
        for extra in ("META-INF/CERT.SF", "META-INF/key.rsa", "META-INF/key.DSA",
                      "META-INF/key.EC", "META-INF/SIG-KEY", PROFILE):
            with self.subTest(extra=extra):
                self.fixture(extra)
                self.reject()
        for name in FILES:
            with self.subTest(skip=name):
                self.fixture(skip=name)
                self.reject()

    def test_reject_signing_block(self):
        self.fixture()
        with zipfile.ZipFile(self.source) as archive:
            offset = archive.start_dir
        data = bytearray(self.source.read_bytes())
        footer = struct.pack("<QQ", 24, 24) + b"APK Sig Block 42"
        data[offset:offset] = footer
        struct.pack_into("<I", data, len(data) - 6, offset + len(footer))
        self.source.write_bytes(data)
        with zipfile.ZipFile(self.source) as archive:
            self.assertIsNone(archive.testzip())
        self.reject()

    def test_reject_duplicate_and_bad_crc(self):
        with self.assertWarns(UserWarning):
            self.fixture("classes.dex")
        self.reject()
        self.fixture()
        data = self.source.read_bytes()
        self.source.write_bytes(data.replace(b"classes.dexclasses.dex", b"classes.dexBROKEN!.dex"))
        self.reject()

    def test_never_overwrite(self):
        self.fixture()
        self.output.write_bytes(b"keep")
        for path in (self.source, self.output):
            before = path.read_bytes()
            with self.assertRaises(FileExistsError):
                add_profile(self.source, path)
            self.assertEqual(path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
