import hashlib
import json
import os
import shutil
import sqlite3
import statistics
import sys
import tempfile
import time


def fsync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def verify(root, identity, initialize):
    if not os.path.ismount(root) or os.geteuid() != 1000:
        raise RuntimeError("Expected the config mount and nonroot application UID")
    sentinel = os.path.join(root, ".cloudlab-config-identity")
    if os.path.lexists(sentinel):
        if os.path.islink(sentinel):
            raise RuntimeError("Config identity must not be a symlink")
        with open(sentinel, encoding="ascii") as source:
            if source.read() != identity:
                raise RuntimeError("Wrong config-volume identity")
    else:
        if not initialize:
            raise RuntimeError("Config-volume identity is missing; refuse verification")
        with open(sentinel, "x", encoding="ascii") as target:
            target.write(identity)
            target.flush()
            os.fsync(target.fileno())
        fsync_directory(root)
    space = os.statvfs(root)
    available = space.f_bavail * space.f_frsize
    if available < 1024**3:
        raise RuntimeError("Config storage has less than 1 GiB available")
    directory = tempfile.mkdtemp(prefix=".cloudlab-io-", dir=root)
    try:
        chunk = b"cloudlab-config-io\n".ljust(1024 * 1024, b"\0")
        path = os.path.join(directory, "payload")
        expected = hashlib.sha256()
        start = time.monotonic()
        with open(path, "xb") as target:
            for _ in range(32):
                target.write(chunk)
                expected.update(chunk)
            target.flush()
            os.fsync(target.fileno())
        write_seconds = time.monotonic() - start
        renamed = os.path.join(directory, "renamed")
        os.rename(path, renamed)
        fsync_directory(directory)
        actual = hashlib.sha256()
        with open(renamed, "rb") as source:
            while data := source.read(1024 * 1024):
                actual.update(data)
        if actual.digest() != expected.digest():
            raise RuntimeError("Config payload checksum differs after durable rename")
        database = os.path.join(directory, "probe.sqlite")
        connection = sqlite3.connect(database)
        try:
            if connection.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                raise RuntimeError("SQLite WAL mode unavailable")
            connection.execute("PRAGMA synchronous=FULL")
            connection.execute("CREATE TABLE probe (id INTEGER PRIMARY KEY, payload TEXT)")
            connection.commit()
            latencies = []
            for index in range(100):
                start = time.monotonic()
                connection.execute("INSERT INTO probe VALUES (?, ?)", (index, "config-io" * 32))
                connection.commit()
                latencies.append(time.monotonic() - start)
            connection.execute("INSERT INTO probe VALUES (?, ?)", (100, "rolled-back"))
            connection.rollback()
            checkpoint = connection.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
            if checkpoint[0] != 0:
                raise RuntimeError("SQLite checkpoint was blocked")
        finally:
            connection.close()
        reopened = sqlite3.connect(database)
        try:
            if reopened.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise RuntimeError("SQLite integrity check failed")
            if reopened.execute("SELECT count(*) FROM probe").fetchone()[0] != 100:
                raise RuntimeError("SQLite commit/rollback/reopen mismatch")
        finally:
            reopened.close()
        used = sum(os.stat(os.path.join(directory, name)).st_size for name in os.listdir(directory))
        if used > 64 * 1024**2:
            raise RuntimeError("Config probe exceeded its 64 MiB bound")
        return {
            "configIoVerified": True,
            "nonrootUid": os.geteuid(),
            "filesystemBytes": space.f_blocks * space.f_frsize,
            "availableBytes": available,
            "payloadBytes": 32 * 1024**2,
            "temporaryBytes": used,
            "durableWriteSeconds": round(write_seconds, 4),
            "sqliteVersion": sqlite3.sqlite_version,
            "sqliteCommittedTransactions": 100,
            "sqliteCommitMedianSeconds": round(statistics.median(latencies), 4),
            "sqliteCommitP95Seconds": round(sorted(latencies)[94], 4),
            "applicationPerformanceQualified": False,
        }
    finally:
        shutil.rmtree(directory)
        fsync_directory(root)


if __name__ == "__main__":
    if len(sys.argv) != 4 or sys.argv[3] not in ("initialize", "verify"):
        raise RuntimeError("Expected config path, identity, and initialize or verify mode")
    print(json.dumps(verify(sys.argv[1], sys.argv[2], sys.argv[3] == "initialize")))
