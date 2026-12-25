from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
import json
import os
import secrets
import shutil
import sqlite3
import subprocess
from unittest.mock import patch
import tempfile
import unittest

from kubernetes.backup.backup_check import (
    OPTIONAL_DATABASES,
    REQUIRED_DATABASES,
    REQUIRED_FILES,
    SILO_BACKUPS,
    latest_snapshot,
    snapshot_age_failure,
    verify_restore,
    restore_and_verify,
)


def build(root):
    for relative in REQUIRED_FILES.values():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text("<Preferences/>" if relative.name == "Preferences.xml" else "x")
    for relative in (*REQUIRED_DATABASES.values(), *OPTIONAL_DATABASES.values()):
        create_database(root / relative)


def create_database(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.execute("create table item (id integer)")


class BackupCheckTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("restic"), "restic must be available on PATH")
    def test_isolated_encrypted_restic_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, staging = root / "source", root / "scratch"
            build(source)
            env = {"PATH": os.environ["PATH"], "HOME": str(root), "RESTIC_REPOSITORY": str(root / "repo"),
                   "RESTIC_PASSWORD": secrets.token_urlsafe(24), "RESTIC_CACHE_DIR": str(root / "cache")}
            def restic(*args):
                subprocess.run(["restic", *args], env=env, cwd=source, check=True, capture_output=True, timeout=60)

            restic("init")
            with self.assertRaisesRegex(RuntimeError, "No matching"):
                restore_and_verify(env, staging)
            restic("backup", "config", "stage", "--host", "cloudlab", "--tag", "configs")
            with patch("kubernetes.backup.backup_check.MAX_RESTORE_BYTES", 1):
                with self.assertRaisesRegex(RuntimeError, "over"):
                    restore_and_verify(env, staging)
            self.assertFalse(staging.exists())
            # Ensure inspection uses the recovered copy even after the source changes.
            (source / REQUIRED_DATABASES["weaver"]).write_bytes(b"invalid")
            result = restore_and_verify(env, staging)
            self.assertEqual(result["failures"], [])
            self.assertEqual(result["databases"]["weaver"]["integrity"], "ok")
            self.assertEqual(list(staging.iterdir()), [])
            restic("backup", "config", "stage", "--host", "cloudlab", "--tag", "configs")
            failed = restore_and_verify(env, staging)
            self.assertIn("weaver: staged database failed its integrity check", failed["failures"])
            self.assertEqual(list(staging.iterdir()), [])

    def test_missing_database_for_installed_optional_app_is_a_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            (root / "config/n8n").mkdir()
            (root / "stage/n8n/.n8n/database.sqlite").unlink()
            # A stale database at the old location cannot satisfy the live layout.
            create_database(root / "stage/n8n/database.sqlite")
            self.assertEqual(verify_restore(root)["failures"], ["n8n: missing staged database database.sqlite"])

    def test_links_outside_restore_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            key = root / REQUIRED_FILES["weaver"]
            key.unlink()
            key.symlink_to(root.parent / "outside")
            with self.assertRaisesRegex(ValueError, "outside"):
                verify_restore(root)

    def test_silo_requires_a_recent_native_archive_with_matching_checksums(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            backup = root / SILO_BACKUPS / "server" / "manual"
            backup.mkdir(parents=True)
            failure = "silo: no recent complete native backup passed archive verification"
            self.assertEqual(verify_restore(root)["failures"], [failure])
            objects = []
            for name, data in {"db.dump": b"PGDMPfixture", "blobs.tar": b"fixture tar"}.items():
                (backup / name).write_bytes(data)
                objects.append({"name": name, "size": len(data), "sha256": sha256(data).hexdigest()})
            now = datetime.now(timezone.utc)
            older = (now - timedelta(hours=1)).isoformat()
            manifest = {"format": "silo-backup", "kind": "manual", "objects": objects,
                        "completed_at": older}
            (backup / "manifest.json").write_text(json.dumps(manifest))
            newer = shutil.copytree(backup, backup.with_name("newer"))
            manifest["completed_at"] = now.isoformat()
            (newer / "manifest.json").write_text(json.dumps(manifest))
            report = verify_restore(root)
            self.assertEqual(report["failures"], [])
            self.assertEqual(report["databases"]["silo"], {
                "integrity": "ok-native-archive", "completedAt": now.isoformat()})
            (newer / "db.dump").write_bytes(b"PGDMPchanged")
            self.assertEqual(verify_restore(root)["databases"]["silo"]["completedAt"], older)
            (backup / "db.dump").write_bytes(b"PGDMPchanged")
            self.assertEqual(verify_restore(root)["failures"], [failure])

    def test_complete_restore_passes(self):
        with tempfile.TemporaryDirectory() as directory:
            build(Path(directory))
            self.assertEqual(verify_restore(directory)["failures"], [])

    def test_missing_database_and_corrupt_preferences_fail(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            (root / REQUIRED_DATABASES["weaver"]).unlink()
            (root / REQUIRED_FILES["plex"]).write_text("<Preferences")
            self.assertEqual(verify_restore(root)["failures"], [
                "plex: Preferences.xml does not parse", "weaver: missing staged database weaver.db"])

    def test_beszel_restore_requires_matching_identity_and_consistent_database(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            identity = root / "config/beszel/id_ed25519"
            identity.parent.mkdir(parents=True)
            identity.write_text("test identity")
            self.assertEqual(verify_restore(root)["failures"], ["beszel: missing staged database data.db"])
            database = root / "stage/beszel/data.db"
            create_database(database)
            report = verify_restore(root)
            self.assertEqual(report["failures"], [])
            self.assertEqual(report["databases"]["beszel"]["integrity"], "ok")
            identity.unlink()
            self.assertEqual(verify_restore(root)["failures"], ["beszel: missing or empty hub identity"])

    def test_corrupt_database_does_not_hide_other_restore_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            build(root)
            (root / REQUIRED_DATABASES["weaver"]).write_bytes(b"corrupt")
            (root / REQUIRED_DATABASES["scryer"]).unlink()
            report = verify_restore(root)
            self.assertEqual(report["failures"], [
                "weaver: staged database failed its integrity check",
                "scryer: missing staged database scryer.db",
            ])
            self.assertEqual(report["databases"]["bitwarden"]["integrity"], "ok")

    def test_latest_snapshot_compares_instants_across_offsets_and_fractions(self):
        snapshots = [
            {"time": "2026-11-19T10:00:00+02:00"},
            {"time": "2026-11-19T08:01:00Z"},
            {"time": "2026-11-19T08:01:00.500000001Z"},
        ]
        self.assertIs(latest_snapshot(snapshots), snapshots[2])
        with self.assertRaises(ValueError):
            latest_snapshot([{"time": "2026-11-19T08:01:00"}])

    def test_snapshot_age_uses_restic_nanosecond_timestamps(self):
        now = datetime(2026, 11, 19, 8, tzinfo=timezone.utc)
        self.assertIsNotNone(snapshot_age_failure("2026-11-19T08:01:00Z", now))
        self.assertIsNone(snapshot_age_failure("2026-11-17T20:00:00Z", now))
        self.assertIsNone(snapshot_age_failure("2026-11-19T07:48:26.804203155Z", now))
        self.assertIsNotNone(snapshot_age_failure("2026-11-17T12:46:38.000000001Z", now))


if __name__ == "__main__":
    unittest.main()
