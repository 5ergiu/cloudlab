"""Verify the live ARC runner boundary; only a short-lived probe Pod is created and removed."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid

os.umask(0o077)
ROOT = Path(__file__).resolve().parent.parent
PRIVATE = Path.home() / ".config/cloudlab"
KUBECTL = ["kubectl", "--kubeconfig", str(PRIVATE / "kubeconfig"), "--request-timeout=30s"]
def configured_scale_sets():
    values = json.loads((PRIVATE / "github-runners-values.json").read_text())
    return [(f"{name}-oke", config["maxRunners"]) for name, config in values["repositories"].items()]

# Each line prints "<name> <0|1>", 1 meaning the TCP connection succeeded.
PROBE = r"""
set -u
tcp() { if timeout 5 bash -c "exec 3<>/dev/tcp/$2/$3" 2>/dev/null; then echo "$1 1"; else echo "$1 0"; fi; }
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://api.github.com/zen || true)
[ "$code" = 200 ] && echo "githubHttps 1" || echo "githubHttps 0"
tcp metadata 169.254.169.254 80
tcp kubernetesService "$KUBERNETES_IP" 443
tcp apiEndpoint "$API_IP" 6443
tcp kubelet "$NODE_IP" 10250
tcp mediaService "$MEDIA_IP" "$MEDIA_PORT"
"""


def kubectl(*args, payload=None, timeout=60):
    result = subprocess.run([*KUBECTL, *args], input=payload, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f"kubectl {' '.join(args[:3])} failed: {result.stderr[-300:]}")
    return result.stdout


def get(*args):
    return json.loads(kubectl("get", *args, "-o", "json"))


def check_static(failures):
    expected = {"arc-systems": "restricted", "arc-runners": "baseline"}
    for namespace, level in expected.items():
        labels = get("namespace", namespace)["metadata"].get("labels", {})
        if labels.get("pod-security.kubernetes.io/enforce") != level:
            failures.append(f"{namespace} does not enforce {level} Pod Security")
        quota = get("resourcequota", namespace, "-n", namespace)["status"].get("hard", {})
        if quota.get("persistentvolumeclaims") != "0" or quota.get("services.loadbalancers") != "0":
            failures.append(f"{namespace} quota does not forbid claims and load balancers")
        if get("pvc", "-n", namespace)["items"]:
            failures.append(f"{namespace} contains PersistentVolumeClaims")
    controller = get("deployment", "arc-controller", "-n", "arc-systems")
    if controller["status"].get("readyReplicas") != 1:
        failures.append("arc-controller is not ready")
    pods = get("pods", "-n", "arc-systems")["items"]
    for name, maximum in configured_scale_sets():
        listeners = [pod for pod in pods if pod["metadata"]["name"].startswith(f"{name}-")
                     and any(c["type"] == "Ready" and c["status"] == "True"
                             for c in pod["status"].get("conditions", []))]
        if len(listeners) != 1:
            failures.append(f"expected one ready {name} listener, found {len(listeners)}")
        spec = get("autoscalingrunnerset", name, "-n", "arc-runners")["spec"]
        if not 0 < spec.get("maxRunners", 0) <= maximum or spec.get("minRunners", 0) != 0:
            failures.append(f"{name} must scale from zero to at most {maximum}")
        if spec["template"]["spec"].get("automountServiceAccountToken") is not False:
            failures.append(f"{name} mounts a Kubernetes token")
    for pod in get("pods", "-n", "arc-runners", "-l", "actions-ephemeral-runner=True")["items"]:
        if pod["spec"].get("automountServiceAccountToken") is not False:
            failures.append(f"runner {pod['metadata']['name']} mounts a Kubernetes token")


def probe_targets():
    node = get("nodes")["items"][0]
    node_ip = next(a["address"] for a in node["status"]["addresses"] if a["type"] == "InternalIP")
    slices = get("endpointslices", "-n", "default", "-l", "kubernetes.io/service-name=kubernetes")["items"]
    api_ip = slices[0]["endpoints"][0]["addresses"][0]
    media = next(s for s in get("services", "-n", "media")["items"]
                 if s["spec"].get("clusterIP") not in (None, "None") and s["spec"].get("ports"))
    return {
        "KUBERNETES_IP": get("service", "kubernetes", "-n", "default")["spec"]["clusterIP"],
        "API_IP": api_ip,
        "NODE_IP": node_ip,
        "MEDIA_IP": media["spec"]["clusterIP"],
        "MEDIA_PORT": str(media["spec"]["ports"][0]["port"]),
    }


def run_probe():
    scale_set = get("autoscalingrunnerset", configured_scale_sets()[0][0], "-n", "arc-runners")
    image = scale_set["spec"]["template"]["spec"]["containers"][0]["image"]
    name = f"arc-boundary-probe-{uuid.uuid4().hex[:8]}"
    manifest = {
        "apiVersion": "v1",
        "kind": "Pod",
        "metadata": {"name": name, "namespace": "arc-runners", "labels": {"cloudlab-role": "arc-probe"}},
        "spec": {
            "restartPolicy": "Never",
            "activeDeadlineSeconds": 180,
            "automountServiceAccountToken": False,
            "enableServiceLinks": False,
            "priorityClassName": "cloudlab-ci-runner",
            "nodeSelector": {"kubernetes.io/arch": "arm64", "kubernetes.io/os": "linux"},
            "securityContext": {"runAsNonRoot": True, "runAsUser": 1001, "seccompProfile": {"type": "RuntimeDefault"}},
            "containers": [{
                "name": "probe",
                "image": image,
                "command": ["bash", "-c", PROBE],
                "env": [{"name": key, "value": value} for key, value in probe_targets().items()],
                "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
                "resources": {
                    "requests": {"cpu": "10m", "memory": "32Mi", "ephemeral-storage": "64Mi"},
                    "limits": {"cpu": "200m", "memory": "128Mi", "ephemeral-storage": "256Mi"},
                },
            }],
        },
    }
    kubectl("create", "-f", "-", payload=json.dumps(manifest))
    try:
        deadline = time.monotonic() + 210
        while time.monotonic() < deadline:
            phase = get("pod", name, "-n", "arc-runners")["status"].get("phase")
            if phase in ("Succeeded", "Failed"):
                break
            time.sleep(5)
        else:
            raise RuntimeError("probe Pod did not finish; runner quota may be fully used by active jobs")
        output = kubectl("logs", name, "-n", "arc-runners")
    finally:
        kubectl("delete", "pod", name, "-n", "arc-runners", "--ignore-not-found", "--wait=false")
    return {key: value == "1" for key, value in (line.split() for line in output.splitlines() if line.strip())}


def main():
    if len(sys.argv) != 1:
        raise SystemExit("Use github-runners:verify (no arguments)")
    failures = []
    check_static(failures)
    results = run_probe()
    if not results.get("githubHttps"):
        failures.append("runner network cannot reach GitHub over HTTPS")
    for blocked in ("metadata", "kubernetesService", "apiEndpoint", "kubelet", "mediaService"):
        if results.get(blocked, True):
            failures.append(f"runner network reached {blocked}")
    print(json.dumps({"probe": results, "failures": failures}, indent=2))
    if failures:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
