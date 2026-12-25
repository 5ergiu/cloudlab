"""Read historical Cloudlab migration archives into a new local directory.

Production snapshots use restic directly. Keep this reader for old checkpoints.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import tarfile

APPS = ("plex", "qbittorrent", "weaver", "scryer")
MAX_BYTES = 64 * 1024**2
MAX_FILES = 10000
PRODUCTION_MAX_BYTES = 2 * 1024**3
PRODUCTION_MAX_FILES = 20000
CHUNK_BYTES = 64 * 1024
MANIFEST = ".cloudlab-backup-manifest.json"


def restore_archive(source, target):
    return _restore_archive(source, target, MAX_BYTES, MAX_FILES, "acceptance")


def restore_production_archive(source, target):
    return _restore_archive(source, target, PRODUCTION_MAX_BYTES, PRODUCTION_MAX_FILES, "production")


def _restore_archive(source, target, max_bytes, max_files, profile):
    target = Path(target)
    target.mkdir(mode=0o700)
    hashes = {}
    total = 0
    manifest = None
    with tarfile.open(fileobj=source, mode="r|gz") as archive:
        for member in archive:
            name = PurePosixPath(member.name)
            if not member.isfile() or name.is_absolute() or ".." in name.parts or (
                name.as_posix() != member.name
            ):
                raise RuntimeError("Unsafe application backup archive member")
            if member.name == MANIFEST:
                if manifest is not None or member.size > 2 * 1024**2:
                    raise RuntimeError("Invalid app backup manifest")
                manifest = json.loads(archive.extractfile(member).read())
                continue
            if manifest is not None or len(name.parts) < 2 or name.parts[0] not in APPS:
                raise RuntimeError("Archive content is outside the application config set")
            if member.name in hashes or len(hashes) >= max_files:
                raise RuntimeError("Duplicate or excessive application archive members")
            total += member.size
            if member.size < 0 or total > max_bytes:
                raise RuntimeError("Application restore exceeds its payload bound")
            path = target.joinpath(*name.parts)
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with archive.extractfile(member) as reader, path.open("xb") as output:
                while payload := reader.read(CHUNK_BYTES):
                    output.write(payload)
                    digest.update(payload)
            path.chmod(member.mode & 0o700 | 0o600)
            hashes[member.name] = digest.hexdigest()
    if not isinstance(manifest, dict) or type(manifest.get("version")) is not int or manifest["version"] != 1 or (
        manifest.get("apps") != list(APPS) or manifest.get("files") != hashes or
        manifest.get("total_bytes") != total or manifest.get("profile", "acceptance") != profile
    ):
        raise RuntimeError("Restored application configuration does not match its manifest")
    for app in APPS:
        (target / app).mkdir(mode=0o700, exist_ok=True)
    if profile == "production":
        directories = manifest.get("directories", {})
        if type(directories) is not dict or len(directories) > max_files:
            raise RuntimeError("Invalid production directory manifest")
        for relative, mode in directories.items():
            name = PurePosixPath(relative)
            if name.is_absolute() or ".." in name.parts or name.as_posix() != relative or (
                len(name.parts) < 2 or name.parts[0] not in APPS
                or type(mode) is not int or mode < 0 or mode & ~0o700
            ):
                raise RuntimeError("Unsafe production config directory")
            directory = target.joinpath(*name.parts)
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            directory.chmod(mode | 0o700)
    return {"files": len(hashes), "total_bytes": total, "hashes_verified": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--acceptance", action="store_true", help="Read an old disposable test archive")
    args = parser.parse_args()
    if args.destination.resolve().is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error("Restore into a new private directory outside the checkout")
    os.umask(0o077)
    restore = restore_archive if args.acceptance else restore_production_archive
    with args.archive.open("rb") as stream:
        print(json.dumps(restore(stream, args.destination)))
