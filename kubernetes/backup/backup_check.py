"""Checks for a restored production config snapshot (layout of kubernetes/backup)."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
from pathlib import Path
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ElementTree

MAX_RESTORE_BYTES = 4 * 1024**3
MAX_AGE = timedelta(hours=36)
SILO_DATA = Path("config/silo/silo")
SILO_BACKUPS = SILO_DATA / "artwork/backups"
PLEX = Path("plex/Library/Application Support/Plex Media Server")
REQUIRED_FILES = {
    "plex": Path("config") / PLEX / "Preferences.xml",
    "qbittorrent": Path("config/qbittorrent/qBittorrent/qBittorrent.conf"),
    "weaver": Path("config/weaver/encryption.key"),
    "scryer": Path("config/scryer/encryption.key"),
}
REQUIRED_DATABASES = {
    "plex": Path("stage") / PLEX / "Plug-in Support/Databases/com.plexapp.plugins.library.db",
    "weaver": Path("stage/weaver/weaver.db"),
    "scryer": Path("stage/scryer/scryer.db"),
}
OPTIONAL_DATABASES = {
    "n8n": Path("stage/n8n/.n8n/database.sqlite"),
    "bitwarden": Path("stage/bitwarden/vault.db"),
}


def snapshot_instant(value):
    instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if instant.tzinfo is None:
        raise ValueError("Snapshot timestamp requires a timezone")
    return instant.astimezone(timezone.utc)


def latest_snapshot(snapshots):
    return max(snapshots, key=lambda item: snapshot_instant(item["time"]))


def snapshot_age_failure(snapshot_time, now=None):
    age = (now or datetime.now(timezone.utc)) - snapshot_instant(snapshot_time)
    if age < timedelta(0):
        return "latest snapshot is future-dated"
    return None if age <= MAX_AGE else f"latest snapshot is {age} old (limit {MAX_AGE})"


def database_check(path, *, plex=False):
    uri = path.absolute().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True)) as connection:
        tables = connection.execute("select count(*) from sqlite_master where type='table'").fetchone()[0]
        try:
            result = connection.execute("pragma integrity_check").fetchone()[0]
        except sqlite3.OperationalError as error:
            # Plex's custom FTS tokenizer is unavailable to stock SQLite.
            if not plex or "tokenizer" not in str(error):
                raise
            result = "ok-schema-only"
    return {"tables": tables, "integrity": result if result in ("ok", "ok-schema-only") else "failed"}


def silo_backup_check(root):
    """Find a recent native backup with an intact PostgreSQL archive and blobs."""
    backup_root = root / SILO_BACKUPS
    if not backup_root.resolve().is_relative_to(root.resolve()):
        raise ValueError("Silo backup folder resolves outside the snapshot")
    newest = None
    for path in backup_root.glob("*/*/manifest.json"):
        if path.is_symlink() or not path.resolve().is_relative_to(backup_root.resolve()):
            continue
        try:
            manifest = json.loads(path.read_text())
            if (manifest["format"] != "silo-backup" or manifest["kind"] == "before-upgrade"
                    or manifest.get("encrypted") or snapshot_age_failure(manifest["completed_at"])):
                continue
            completed_at = manifest["completed_at"]
            if newest and snapshot_instant(completed_at) <= snapshot_instant(newest["completedAt"]):
                continue
            objects = {entry["name"]: entry for entry in manifest["objects"]}
            if not {"db.dump", "blobs.tar"}.issubset(objects) or not objects.keys() <= {
                "db.dump", "blobs.tar", "restore-set.tar"
            }:
                continue
            for name, metadata in objects.items():
                file = path.parent / name
                if file.is_symlink() or not file.is_file() or file.stat().st_size != metadata["size"]:
                    break
                with file.open("rb") as stream:
                    if name == "db.dump" and stream.read(5) != b"PGDMP":
                        break
                    stream.seek(0)
                    if file_digest(stream, "sha256").hexdigest() != metadata["sha256"]:
                        break
            else:
                newest = {"integrity": "ok-native-archive", "completedAt": completed_at}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    return newest


def verify_restore(root):
    root = Path(root)
    failures, databases = [], {}
    # Do not let a link in an archive redirect checks outside the restored copy.
    for relative in [*REQUIRED_FILES.values(), *REQUIRED_DATABASES.values(), *OPTIONAL_DATABASES.values(),
                     Path("config/beszel/id_ed25519"), Path("stage/beszel/data.db")]:
        if not (root / relative).resolve().is_relative_to(root.resolve()):
            raise ValueError("Restored file resolves outside the snapshot")
    for app, relative in REQUIRED_FILES.items():
        path = root / relative
        if not path.is_file() or path.stat().st_size == 0:
            failures.append(f"{app}: missing {relative}")
    preferences = root / REQUIRED_FILES["plex"]
    if preferences.is_file():
        try:
            if ElementTree.parse(preferences).getroot().tag != "Preferences":
                failures.append("plex: Preferences.xml has an unexpected root")
        except ElementTree.ParseError:
            failures.append("plex: Preferences.xml does not parse")

    def check_database(app, path, required=True):
        if not path.is_file():
            if required:
                failures.append(f"{app}: missing staged database {path.name}")
            return
        try:
            result = database_check(path, plex=app == "plex")
        except sqlite3.DatabaseError:
            # Continue checking the other apps without publishing raw SQLite diagnostics.
            result = {"tables": None, "integrity": "failed"}
        databases[app] = result
        if result["integrity"] == "failed" or not result["tables"]:
            failures.append(f"{app}: staged database failed its integrity check")

    for app, relative in REQUIRED_DATABASES.items():
        check_database(app, root / relative)
    beszel_identity = root / "config/beszel/id_ed25519"
    beszel_database = root / "stage/beszel/data.db"
    if beszel_identity.exists() or beszel_database.exists():
        check_database("beszel", beszel_database)
        if not beszel_identity.is_file() or beszel_identity.stat().st_size == 0:
            failures.append("beszel: missing or empty hub identity")
    for app, relative in OPTIONAL_DATABASES.items():
        check_database(app, root / relative, required=(root / "config" / app).is_dir())
    if (root / SILO_DATA).is_dir():
        silo = silo_backup_check(root)
        if silo is None:
            failures.append("silo: no recent complete native backup passed archive verification")
        else:
            databases["silo"] = silo
    files = sum(1 for path in root.rglob("*") if path.is_file())
    return {"files": files, "databases": databases, "failures": failures}


def restore_and_verify(env, staging):
    """Check one immutable snapshot ID in a fresh directory, even if a newer backup arrives."""
    def restic(*args):
        result = subprocess.run(["restic", *args], env=env, capture_output=True, timeout=1800)
        if result.returncode:
            raise RuntimeError(f"restic {args[0]} failed, private output suppressed")
        return result.stdout

    snapshots = json.loads(restic("snapshots", "--host", "cloudlab", "--tag", "configs", "--json"))
    if not snapshots:
        raise RuntimeError("No matching config snapshot")
    latest = latest_snapshot(snapshots)
    age = snapshot_age_failure(latest["time"])
    if age:
        raise RuntimeError(age)
    size = json.loads(restic("stats", latest["id"], "--mode", "restore-size", "--json"))["total_size"]
    if not 0 < size <= MAX_RESTORE_BYTES:
        raise RuntimeError("Restore is empty or over the 4 GiB limit")
    staging.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="verify-", dir=staging) as target:
        restic("restore", latest["id"], "--target", target, "--verify")
        report = verify_restore(target)
    return {"reviewedAtEpoch": int(time.time()), "snapshotId": latest["id"], "snapshotTime": latest["time"],
            "restoreBytes": size, "restoredCopyRemoved": True, **report}


if __name__ == "__main__":
    os.umask(0o077)
    try:
        result = restore_and_verify(os.environ, Path("/tmp"))
    except RuntimeError as error:
        sys.exit(str(error))
    except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
        sys.exit("Recovery check failed during repository access, inspection or cleanup")
    print(json.dumps({key: result[key] for key in ("snapshotTime", "files", "databases", "failures")}))
    sys.exit(1 if result["failures"] else 0)
