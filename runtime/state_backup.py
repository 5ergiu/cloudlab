"""Example macOS encrypted state-backup volume binding."""
import json
from pathlib import Path
import plistlib
import subprocess
import uuid

SETTINGS = Path.home() / ".config/cloudlab/settings.json"


def _binding():
    try:
        volume = json.loads(SETTINGS.read_text())["deployment"]["backupVolume"]
        mount = Path(volume["mount"])
        volume_uuid = str(uuid.UUID(volume["uuid"])).upper()
    except (OSError, ValueError, KeyError, TypeError):
        raise RuntimeError("Configure the private external backup volume first") from None
    if mount.parent != Path("/Volumes"):
        raise RuntimeError("The backup mount must be an external macOS volume")
    return str(mount), volume_uuid


def _inspect(path):
    try:
        result = subprocess.run(["diskutil", "info", "-plist", path], capture_output=True, timeout=30)
        return plistlib.loads(result.stdout) if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired, plistlib.InvalidFileException):
        return None


def require_repository(inspect=_inspect, binding=_binding):
    """Return the repository only when the configured external volume is mounted."""
    mount, volume_uuid = binding()
    info = inspect(mount) or {}
    if info.get("MountPoint") != mount or info.get("VolumeUUID") != volume_uuid:
        raise RuntimeError("The expected external volume is unavailable; no state backup was made")
    return str(Path(mount) / ".cloudlab-state-backup")
