"""Example macOS encrypted state-backup volume binding."""
import plistlib
import subprocess

MOUNT = "/Volumes/ExampleBackup"
VOLUME_UUID = "11111111-2222-4333-8444-555555555555"
REPOSITORY = MOUNT + "/.cloudlab-state-backup"


def _inspect(path):
    try:
        result = subprocess.run(["diskutil", "info", "-plist", path], capture_output=True, timeout=30)
        return plistlib.loads(result.stdout) if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, plistlib.InvalidFileException):
        return None


def require_repository(inspect=_inspect):
    """Return the repository path only when the expected ExampleBackup volume is mounted."""
    info = inspect(MOUNT) or {}
    if info.get("MountPoint") != MOUNT or info.get("VolumeUUID") != VOLUME_UUID:
        raise RuntimeError(
            f"ExampleBackup ({VOLUME_UUID}) is not mounted at {MOUNT}; no state backup was made.")
    return REPOSITORY
