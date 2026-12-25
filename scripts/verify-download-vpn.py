"""Read-only production download-VPN check: no app, Pod or policy is changed."""
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid

os.umask(0o077)
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from runtime.vpn_check import evaluate, qbittorrent_proxy_failures

if len(sys.argv) != 1:
    sys.exit("Use vpn:verify (read-only; no arguments)")
PRIVATE = Path.home() / ".config/cloudlab-example"
KUBECTL = ["kubectl", "--kubeconfig", str(PRIVATE / "kubeconfig"), "--request-timeout=30s", "-n", "media"]
PYTHON = "python3"
POLICIES = ("cloudlab-qbittorrent-vpn-only", "cloudlab-weaver-vpn-only", "cloudlab-vpn", "media-isolation")

DIRECT = """
import json,socket,struct
from pathlib import Path
def tcp(host,port):
    try:
        with socket.create_connection((host,port),timeout=3):return True
    except OSError:return False
dns=next(line.split()[1] for line in Path("/etc/resolv.conf").read_text().splitlines() if line.startswith("nameserver "))
query=struct.pack("!HHHHHH",0xC10D,0x0100,1,0,0,0)+b"\\x07example\\x03com\\x00\\x00\\x01\\x00\\x01"
answered=False
with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as stream:
    stream.settimeout(3)
    try:
        stream.sendto(query,(dns,53))
        answered=bool(stream.recv(4096))
    except OSError:pass
print(json.dumps({"directPublicTcp":tcp("1.1.1.1",443),"directPublicIpv6Tcp":tcp("2606:4700:4700::1111",443),
                  "directClusterDnsUdp":answered,"directClusterDnsTcp":tcp(dns,53),"metadata":tcp("169.254.169.254",80)}))
"""
ORDINARY_EXIT = """
import json,ssl,http.client
c=http.client.HTTPSConnection("api.ipify.org",443,timeout=10,context=ssl.create_default_context(cafile="/etc/ssl/certs/ca-certificates.crt"))
c.request("GET","/");r=c.getresponse();print(json.dumps({"status":r.status,"ip":r.read(64).decode().strip()}))
"""


def run(args, payload=b"", timeout=60, cwd=ROOT):
    result = subprocess.run(args, input=payload, capture_output=True, timeout=timeout, cwd=cwd)
    if result.returncode:
        raise RuntimeError(f"{args[0]} {' '.join(args[-3:])} failed: " + result.stderr.decode()[-300:])
    return result.stdout


def exec_py(pod, code, payload=b"", timeout=60):
    app = pod
    helper = helpers.get(app)
    if helper is None:
        helper = create_helper(app)
    return json.loads(run([*KUBECTL, "exec", "-i", helper, "-c", "probe", "--", "python3", "-B", "-c", code],
                          payload, timeout))


images = json.loads((ROOT / "kubernetes/gitops/media-images.json").read_text())
helpers = {}
created = []

def create_helper(app):
    name = f"cloudlab-vpn-verify-{app}-{uuid.uuid4().hex[:8]}"
    manifest = {
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {
            "name": name,
            "namespace": "media",
            "labels": {
                "cloudlab-media": "production",
                "cloudlab-app": app,
            },
        },
        "spec": {
            "restartPolicy": "Never",
            "activeDeadlineSeconds": 300,
            "automountServiceAccountToken": False,
            "nodeSelector": {"kubernetes.io/arch": "arm64"},
            "securityContext": {
                "runAsNonRoot": True,
                "runAsUser": 1000,
                "runAsGroup": 1000,
                "seccompProfile": {"type": "RuntimeDefault"},
            },
            "containers": [{
                "name": "probe",
                "image": images["pythonGlibc"]["image"],
                "command": ["python3", "-c", "import time; time.sleep(300)"],
                "securityContext": {
                    "allowPrivilegeEscalation": False,
                    "readOnlyRootFilesystem": True,
                    "capabilities": {"drop": ["ALL"]},
                },
                "resources": {
                    "requests": {"cpu": "10m", "memory": "16Mi"},
                    "limits": {"cpu": "100m", "memory": "64Mi"},
                },
                "volumeMounts": [{"name": "tmp", "mountPath": "/tmp"}],
            }],
            "volumes": [{"name": "tmp", "emptyDir": {"sizeLimit": "16Mi"}}],
        },
    }
    run([*KUBECTL, "create", "-f", "-"], json.dumps(manifest).encode())
    created.append(name)
    run([*KUBECTL, "wait", "--for=condition=Ready", f"pod/{name}", "--timeout=90s"], timeout=100)
    helpers[app] = name
    return name


vpn = json.loads(run(["pulumi", "config", "get", "cloudlab:downloadVpn", "--stack", "dev", "--config-file",
                      str(PRIVATE / "Pulumi.cloudlab.dev.yaml")], timeout=120, cwd=ROOT / "infra/cloudlab"))
try:
    proxy_ip = run([*KUBECTL, "get", "service", "cloudlab-vpn", "-o", "jsonpath={.spec.clusterIP}"]).decode()
    gateway = json.loads(run([*KUBECTL, "get", "pod", "cloudlab-vpn", "-o", "json"]))
    policies = json.loads(run([*KUBECTL, "get", "networkpolicies.crd.projectcalico.org", "-o", "json"]))
    present = {item["metadata"]["name"] for item in policies["items"]}
    conf = run([*KUBECTL, "exec", "qbittorrent", "-c", "qbittorrent", "--", "cat",
                "/config/qBittorrent/qBittorrent.conf"]).decode()

    results = {
        "proxyServiceIp": proxy_ip,
        "gatewayReady": any(c["type"] == "Ready" and c["status"] == "True"
                            for c in gateway["status"].get("conditions", [])),
        "missingPolicies": [name for name in POLICIES if name not in present],
        "configFailures": qbittorrent_proxy_failures(conf, proxy_ip),
        "qbittorrentDirect": exec_py("qbittorrent", DIRECT),
        "weaverDirect": exec_py("weaver", DIRECT),
        "plexMetadata": exec_py("plex", DIRECT)["metadata"],
    }
    scryer = exec_py("scryer", DIRECT)
    results["scryerMetadata"] = scryer["metadata"]
    results["scryerDirectPublicTcp"] = scryer["directPublicTcp"]
    proxied = exec_py("qbittorrent", (ROOT / "runtime/download_vpn_probe.py").read_text(), json.dumps({
        "proxyHost": proxy_ip, "proxyPassword": vpn["proxyPassword"],
        "dns": vpn["qbittorrent"]["dns"], "mode": "both"}).encode())
    ordinary = exec_py("scryer", ORDINARY_EXIT)
    results["qbittorrentProxied"] = {key: value for key, value in proxied.items() if key != "publicIp"}
    results["vpnExitDiffersFromScryerExit"] = bool(proxied.get("publicIp")) and proxied.get("publicIp") != ordinary.get("ip")
    results["failures"] = evaluate(results)
    print(json.dumps(results, indent=1))
    sys.exit(1 if results["failures"] else 0)
finally:
    for name in created:
        subprocess.run([*KUBECTL, "delete", "pod", name, "--wait=false", "--ignore-not-found"],
                       capture_output=True, timeout=80)
