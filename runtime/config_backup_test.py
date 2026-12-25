import hashlib
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

from runtime.config_backup import APPS, MANIFEST, restore_archive, restore_production_archive


def checkpoint(profile="production", *, data=b"payload", directories=None):
    archive = io.BytesIO()
    manifest = {
        "version": 1, "apps": list(APPS), "total_bytes": 7, "profile": profile,
        "files": {"plex/file": hashlib.sha256(b"payload").hexdigest()},
        "directories": directories if directories is not None else {"plex/empty": 0o700},
    }
    with tarfile.open(fileobj=archive, mode="w:gz") as output:
        for name, value in (("plex/file", data), (MANIFEST, json.dumps(manifest).encode())):
            item = tarfile.TarInfo(name)
            item.size = len(value)
            output.addfile(item, io.BytesIO(value))
    archive.seek(0)
    return archive


class HistoricalArchiveTest(unittest.TestCase):
    def test_extracts_only_to_a_new_directory_and_verifies_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory, "restore")
            result = restore_production_archive(checkpoint(), target)
            self.assertTrue(result["hashes_verified"])
            self.assertEqual((target / "plex/file").read_bytes(), b"payload")
            self.assertTrue((target / "plex/empty").is_dir())
            with self.assertRaises(FileExistsError):
                restore_production_archive(checkpoint(), target)
            restore_archive(checkpoint("acceptance"), Path(directory, "acceptance"))

    def test_changed_content_wrong_profile_and_unsafe_directories_fail(self):
        for stream in (checkpoint(data=b"changed"), checkpoint("acceptance"),
                       checkpoint(directories={"../outside": 0o700})):
            with tempfile.TemporaryDirectory() as directory:
                with self.assertRaises(RuntimeError):
                    restore_production_archive(stream, Path(directory, "restore"))
                self.assertFalse(Path(directory, "outside").exists())

    def test_traversal_links_and_missing_hash_manifests_are_rejected(self):
        for name, kind in (("../outside", tarfile.REGTYPE),
                           ("/outside", tarfile.REGTYPE),
                           ("plex/link", tarfile.SYMTYPE),
                           ("plex/preferences", tarfile.REGTYPE)):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                archive = io.BytesIO()
                with tarfile.open(fileobj=archive, mode="w:gz") as output:
                    item = tarfile.TarInfo(name)
                    item.type = kind
                    item.size = 0
                    output.addfile(item, io.BytesIO())
                archive.seek(0)
                with self.assertRaises(RuntimeError):
                    restore_archive(archive, Path(directory, "restore"))
                self.assertFalse(Path(directory, "outside").exists())


if __name__ == "__main__":
    unittest.main()
