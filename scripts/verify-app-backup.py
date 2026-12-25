"""Restore-test the latest production config snapshot from R2; the restored copy is always removed."""
import json
import os
from pathlib import Path
import subprocess
import sys

os.umask(0o077)
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from kubernetes.backup.backup_check import restore_and_verify

if len(sys.argv) != 1:
    sys.exit("Use apps:verify-backup (no arguments)")
PRIVATE = Path.home() / ".config/cloudlab-example"
STAGING = Path.home() / ".local/share/cloudlab-app-backups"


def config(name):
    result = subprocess.run(["pulumi", "config", "get", "cloudlab:" + name, "--stack", "dev", "--config-file",
                             str(PRIVATE / "Pulumi.cloudlab.dev.yaml")],
                            cwd=ROOT / "infra/cloudlab", capture_output=True, timeout=120)
    if result.returncode:
        raise RuntimeError("Reading encrypted backup configuration failed")
    return result.stdout.decode().strip()


ENV = {**os.environ, "AWS_ACCESS_KEY_ID": config("r2AccessKeyId"),
       "AWS_SECRET_ACCESS_KEY": config("r2SecretAccessKey"), "AWS_DEFAULT_REGION": "auto",
       "RESTIC_PASSWORD": config("backupRepoPassword"),
       "RESTIC_REPOSITORY": f"s3:https://{config('r2AccountId')}.r2.cloudflarestorage.com/cloudlab/configs"}


try:
    report = restore_and_verify(ENV, STAGING)
except RuntimeError as error:
    sys.exit(str(error))
except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
    sys.exit("Recovery check failed during repository access, inspection or cleanup")
(PRIVATE / "app-config-backup-review.json").write_text(json.dumps(report, indent=2) + "\n")
print(json.dumps(report, indent=1))
sys.exit(1 if report["failures"] else 0)
