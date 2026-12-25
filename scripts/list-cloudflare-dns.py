"""List authoritative DNS records using the existing private Pulumi token."""
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.request

os.umask(0o077)
ROOT = Path(__file__).resolve().parent.parent
PRIVATE = Path.home() / ".config/cloudlab"

if len(sys.argv) != 1:
    raise SystemExit("Use dns:cloudflare-list")

zone_file = PRIVATE / "cloudflare-zone-review.json"
if not zone_file.is_file():
    raise SystemExit("Private Cloudflare zone review is missing")

zone = json.loads(zone_file.read_text())
zone_id = zone.get("zoneId")
domain = json.loads((PRIVATE / "settings.json").read_text())["deployment"]["domain"]
if not isinstance(zone_id, str) or len(zone_id) != 32:
    raise SystemExit("The reviewed Cloudflare zone ID is invalid")

result = subprocess.run(
    [
        "pulumi",
        "config",
        "get",
        "cloudlab:cloudflareToken",
        "--stack",
        "dev",
        "--config-file",
        str(PRIVATE / "Pulumi.cloudlab.dev.yaml"),
    ],
    cwd=ROOT / "infra/cloudlab",
    capture_output=True,
    timeout=60,
)
if result.returncode:
    raise SystemExit("The private Cloudflare provisioning token could not be read")

token = result.stdout.decode().strip()
if not token or any(character.isspace() for character in token):
    raise SystemExit("The private Cloudflare provisioning token is invalid")

url = f"https://api.cloudflare.com/client/v4/zones/{zone_id}/dns_records?per_page=100"
request = urllib.request.Request(
    url,
    headers={
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
    },
)
with urllib.request.urlopen(request, timeout=30) as response:
    payload = json.load(response)

if not payload.get("success"):
    raise SystemExit("Cloudflare did not acknowledge the DNS record read")

records = sorted(
    (
        {
            "name": record["name"],
            "type": record["type"],
            "content": record["content"],
            "proxied": record["proxied"],
            "ttl": record["ttl"],
        }
        for record in payload["result"]
        if isinstance(record, dict)
    ),
    key=lambda record: (record["name"], record["type"], record["content"]),
)
print(json.dumps({"zone": domain, "records": records}, indent=2))
