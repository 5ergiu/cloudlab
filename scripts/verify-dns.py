"""Verify the public DNS records match the live OCI public NLB."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

PRIVATE = Path.home() / ".config/cloudlab-example"
KUBECONFIG = PRIVATE / "kubeconfig"


def fail(message):
    raise SystemExit(message)


def kubectl(*args):
    binary = shutil.which("kubectl")
    if not binary:
        fail("kubectl is unavailable on PATH")
    try:
        result = subprocess.run(
            [binary, "--kubeconfig", str(KUBECONFIG), "--request-timeout=60s", *args],
            capture_output=True,
            text=True,
            timeout=120,
        )
    except subprocess.TimeoutExpired:
        fail("Kubernetes reachability timed out; check the network and OCI authentication")
    if result.returncode:
        fail("Kubernetes reachability failed: " + result.stderr.strip())
    return result.stdout


settings = json.loads((PRIVATE / "settings.json").read_text())
dns = settings["dns"]
if not dns["enabled"]:
    fail("DNS is disabled in the private settings")

live = json.loads(
    kubectl(
        "-n",
        "ingress",
        "get",
        "service",
        "media-ingress",
        "-o",
        "json",
    )
)
ips = sorted(
    {
        item["ip"]
        for item in live.get("status", {}).get("loadBalancer", {}).get("ingress", [])
        if item.get("ip")
    }
)
if dns["nlbIpv4"] not in ips:
    fail(f"DNS settings disagree with live NLB: settings={dns['nlbIpv4']} live={ips}")

dig = shutil.which("dig")
if not dig:
    fail("dig is unavailable")

hostnames = [f"{hostname}.cloudlab.example.invalid" for hostname in dns["hostnames"]]
wrong = []
for hostname in hostnames:
    result = subprocess.run(
        [dig, "+short", "@1.1.1.1", hostname, "A"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    addresses = sorted(set(result.stdout.split()))
    if addresses != [dns["nlbIpv4"]]:
        wrong.append({"hostname": hostname, "resolved": addresses})

if wrong:
    fail("Public DNS drift detected: " + json.dumps(wrong, sort_keys=True))

plex = subprocess.run(
    [
        "curl",
        "--fail",
        "--silent",
        "--show-error",
        "--noproxy",
        "*",
        "--resolve",
        f"plex.cloudlab.example.invalid:443:{dns['nlbIpv4']}",
        "--max-time",
        "15",
        "https://plex.cloudlab.example.invalid/identity",
    ],
    capture_output=True,
    timeout=20,
)
if plex.returncode or b"<MediaContainer" not in plex.stdout:
    fail("Plex public identity endpoint did not pass through the live NLB")

print(
    json.dumps(
        {
            "liveNlbIpv4": dns["nlbIpv4"],
            "dnsHostnamesVerified": len(hostnames),
            "plexIdentityVerified": True,
        },
        sort_keys=True,
    )
)
