"""Run the Mac's verified external-drive backup, then copy and restore-test it in R2."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from runtime.state_backup import require_repository

PRIVATE = Path.home() / ".config/cloudlab-example"
CONFIG = ["--stack", "dev", "--config-file", str(PRIVATE / "Pulumi.cloudlab.dev.yaml")]
SNAPSHOT_ID = re.compile(r"[a-f0-9]{64}")


def run(stage, args, env=None, cwd=ROOT, timeout=120, allowed=(0,)):
    try:
        result = subprocess.run(args, capture_output=True, timeout=timeout, env=env, cwd=cwd)
    except (OSError, subprocess.TimeoutExpired):
        raise RuntimeError(f"{stage} could not run or timed out; output suppressed.") from None
    if result.returncode not in allowed:
        raise RuntimeError(f"{stage} failed (exit {result.returncode}); output suppressed.")
    return result


def pulumi(name):
    result = run("Read private R2 configuration", ["pulumi", "config", "get", name, *CONFIG],
                 cwd=ROOT / "infra/cloudlab", timeout=60)
    return result.stdout.decode().strip()


def alert():
    print("State backup failed; operator intervention is required.", file=sys.stderr)


def copy_and_verify(source, destination, password_file, snapshot_id, env):
    if not isinstance(snapshot_id, str) or not SNAPSHOT_ID.fullmatch(snapshot_id):
        raise RuntimeError("The external backup did not provide a valid snapshot ID.")
    restic = ["restic", "--repo", destination, "--password-file", str(password_file)]
    source_options = ["--from-repo", source, "--from-password-file", str(password_file)]
    probe = run("Open offsite repository", [*restic, "cat", "config"], env, allowed=(0, 10))
    if probe.returncode == 10:
        # Restic 0.19 distinguishes a missing repository from access and password failures.
        run("Initialize offsite repository",
            [*restic, "init", "--copy-chunker-params", *source_options], env)
    run("Copy verified snapshot", [*restic, "copy", *source_options, snapshot_id], env)
    listing = run("Read offsite snapshot index",
                  [*restic, "snapshots", "--json", "--tag", "cloudlab-state"], env)
    snapshots = json.loads(listing.stdout)
    match = next((item["id"] for item in snapshots
                  if item["id"] == snapshot_id or item.get("original") == snapshot_id), None)
    if not isinstance(match, str) or not SNAPSHOT_ID.fullmatch(match):
        raise RuntimeError("The verified external snapshot was not found offsite after copying.")
    with tempfile.TemporaryDirectory(prefix="cloudlab-offsite-restore-") as target:
        run("Restore and verify offsite snapshot",
            [*restic, "restore", match, "--target", target, "--verify"], env)
    return match, len(snapshots)


def main():
    os.umask(0o077)
    local = require_repository()
    if not Path(local).is_dir():
        raise RuntimeError("The external backup repository is missing; no state backup was made")
    run("Back up and restore-test external drive", ["bun", "run", "state:backup", local],
        timeout=600)
    print("Encrypted external-drive backup and restore verified.", flush=True)
    review = json.loads((PRIVATE / "recovery-review.json").read_text())
    if (review.get("repository") != local
            or review.get("restoredPulumiSecretDecryptionVerified") is not True):
        raise RuntimeError("The external backup review did not verify recovery for this repository.")
    account = pulumi("cloudlab:r2AccountId")
    if not re.fullmatch(r"[a-f0-9]{32}", account):
        raise RuntimeError("Invalid R2 account configuration.")
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("RESTIC_") and key != "AWS_SESSION_TOKEN"}
    env.update(AWS_ACCESS_KEY_ID=pulumi("cloudlab:r2AccessKeyId"),
               AWS_SECRET_ACCESS_KEY=pulumi("cloudlab:r2SecretAccessKey"),
               AWS_DEFAULT_REGION="auto")
    snapshot, count = copy_and_verify(
        local, f"s3:https://{account}.r2.cloudflarestorage.com/cloudlab/state",
        PRIVATE / "pulumi-passphrase", review.get("snapshotId"), env,
    )
    (PRIVATE / "state-backup-offsite-review.json").write_text(json.dumps({
        "reviewedAtEpoch": int(time.time()), "r2Snapshots": count,
        "sourceSnapshotId": review["snapshotId"], "r2SnapshotId": snapshot,
        "externalDriveBackupVerified": True, "offsiteSnapshotRestoreVerified": True,
    }, indent=2) + "\n")
    print("Encrypted offsite snapshot copied and restore verified.")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, KeyError, ValueError) as error:
        alert()
        message = str(error) if isinstance(error, RuntimeError) else "Private backup data could not be read or written."
        sys.exit(f"State backup failed: {message}")
