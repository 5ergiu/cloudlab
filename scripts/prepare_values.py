"""Generate private GitOps values for one component. No cluster writes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PRIVATE = Path.home() / ".config/cloudlab"
sys.path.insert(0, str(ROOT / "kubernetes/backup"))
from ping_healthchecks import PING_HOST, PING_ID_PATTERN


def private_text(path):
    if not path.is_file() or path.stat().st_mode & 0o077 or path.resolve().is_relative_to(ROOT):
        raise ValueError(f"{path.name} must be a protected file outside the repository")
    return path.read_text()


def seal(name, namespace, data):
    cert = PRIVATE / "sealed-secrets-public.pem"
    if not cert.is_file():
        raise ValueError("Missing Sealed Secrets certificate")
    if not all(isinstance(value, str) and value.strip() for value in data.values()):
        raise ValueError(f"Missing credentials for {name}")
    secret = {
        "apiVersion": "v1", "kind": "Secret", "type": "Opaque",
        "metadata": {"name": name, "namespace": namespace}, "stringData": data,
    }
    result = subprocess.run(
        ["kubeseal", "--cert", str(cert), "--format", "json"],
        input=json.dumps(secret).encode(), capture_output=True, check=True, timeout=60,
    )
    encrypted = json.loads(result.stdout)["spec"]["encryptedData"]
    if encrypted.keys() != data.keys() or not all(encrypted.values()):
        raise ValueError(f"Incomplete sealed credentials for {name}")
    return encrypted


def pulumi(key):
    result = subprocess.run(
        ["pulumi", "config", "get", key, "--stack", "dev", "--config-file",
         str(PRIVATE / "Pulumi.cloudlab.dev.yaml")],
        cwd=ROOT / "infra/cloudlab", capture_output=True, check=True, timeout=60,
    )
    return result.stdout.decode().strip()


def images():
    return json.loads((ROOT / "kubernetes/gitops/media-images.json").read_text())


def backup(args):
    data = {}
    if args.healthchecks_url_file:
        url = private_text(args.healthchecks_url_file).strip()
        match = re.fullmatch(rf"https://{re.escape(PING_HOST)}/({PING_ID_PATTERN})", url)
        if not match:
            raise ValueError("Expected a Healthchecks HTTPS UUID success URL")
        data["HC_PING_ID"] = match[1]
    account = pulumi("r2AccountId")
    data.update({
        "AWS_ACCESS_KEY_ID": pulumi("r2AccessKeyId"),
        "AWS_SECRET_ACCESS_KEY": pulumi("r2SecretAccessKey"),
        "RESTIC_PASSWORD": pulumi("backupRepoPassword"),
        "RESTIC_REPOSITORY": f"s3:https://{account}.r2.cloudflarestorage.com/cloudlab/configs",
    })
    return {
        "enabled": True, "encryptedData": seal("cloudlab-backup", "media", data),
        "healthchecks": {"enabled": "HC_PING_ID" in data},
    }


def certificate(args):
    token = private_text(args.token_file or PRIVATE / "cloudflare-certificate-token").strip()
    if not token or any(character.isspace() for character in token):
        raise ValueError("Expected one dedicated DNS token")
    values = json.loads(private_text(PRIVATE / "public-ingress-values.json"))
    settings = json.loads(private_text(PRIVATE / "settings.json"))
    result = subprocess.run(
        ["kubectl", "--kubeconfig", str(PRIVATE / "kubeconfig"), "--request-timeout=30s",
         "-n", "default", "get", "endpoints", "kubernetes", "-o", "json"],
        capture_output=True, check=True, timeout=60,
    )
    ips = sorted({a["ip"] for s in json.loads(result.stdout)["subsets"] for a in s["addresses"]})
    if not ips:
        raise ValueError("Missing Kubernetes API endpoints")
    pins = images()
    values["renewal"] = {
        "enabled": True, "schedule": "15 4 * * *", "legoImage": pins["lego"]["image"],
        "pythonImage": pins["pythonGlibc"]["image"], "email": settings["oci"]["alertRecipient"],
        "apiIps": ips, "encryptedData": seal("cloudlab-certificate", "ingress", {"CLOUDFLARE_DNS_API_TOKEN": token}),
    }
    return values


def tailscale(_args):
    return {"encryptedData": seal("tailscale-operator-oauth", "tailscale", {
        "client_id": os.environ.get("TAILSCALE_CLIENT_ID", "").strip(),
        "client_secret": os.environ.get("TAILSCALE_CLIENT_SECRET", "").strip(),
    })}


def observability(_args):
    webhook = json.loads(private_text(PRIVATE / "runtime-alerts.json")).get("discordWebhookUrl")
    encrypted = seal("cloudlab-observability", "observability", {
        "discord-webhook-url": webhook, "uptime-discord-webhook-url": webhook,
    })
    password_file = PRIVATE / "beszel-admin-password"
    if not password_file.exists():
        with password_file.open("x") as output:
            output.write(secrets.token_urlsafe(32) + "\n")
    beszel = {"beszel-email": "admin@cloudlab.local", "beszel-password": private_text(password_file).strip()}
    agent_file = PRIVATE / "beszel-agent.json"
    if agent_file.is_file():
        agent = json.loads(private_text(agent_file))
        beszel.update({"beszel-key": agent["key"], "beszel-token": agent["token"]})
    return {
        "encryptedData": encrypted, "beszelEncryptedData": seal("cloudlab-beszel", "media", beszel),
        "beszelAgent": {"enabled": agent_file.is_file()},
    }


PEM = re.compile(
    r"-----BEGIN (RSA )?PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END (RSA )?PRIVATE KEY-----\n?"
)


def runners(_args):
    directory = PRIVATE / "github-runners"
    app = json.loads(private_text(directory / "app.json"))
    ids = {key: str(app.get(key, "")).strip() for key in ("app_id", "installation_id")}
    if not all(value.isdigit() for value in ids.values()):
        raise RuntimeError("app.json needs numeric app_id and installation_id")
    key = private_text(directory / "app.pem").strip() + "\n"
    if not PEM.fullmatch(key):
        raise RuntimeError("app.pem must contain exactly one GitHub App private key")
    name = app.get("secret_name")
    repositories = app.get("repositories")
    if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name):
        raise RuntimeError("app.json needs the existing ARC secret_name")
    if not isinstance(repositories, dict) or not repositories:
        raise RuntimeError("app.json needs the approved private ARC repositories")
    return {"githubAppSecretName": name, "repositories": repositories,
            "encryptedData": seal(name, "arc-runners", {
        "github_app_id": ids["app_id"], "github_app_installation_id": ids["installation_id"],
        "github_app_private_key": key,
    })}


def router(_args):
    directory = PRIVATE / "runner-router"
    settings = json.loads(private_text(directory / "settings.json"))
    keys = {
        "apply",
        "freeOnlyConfirmed",
        "name",
        "repository",
        "runnerLabel",
        "githubMonthlyUsd",
        "sengiMonthlyCredits",
        "sengiConnectedAt",
        "buildpulseMonthlyCredits",
        "buildpulseConnectedAt",
        "ubicloudMonthlyCredits",
        "ubicloudConnectedAt",
    }
    if not isinstance(settings, dict) or settings.keys() != keys:
        raise RuntimeError("Router settings.json must contain only the documented allowance and mode fields")
    if type(settings["apply"]) is not bool or type(settings["freeOnlyConfirmed"]) is not bool:
        raise RuntimeError("Router apply and freeOnlyConfirmed must be booleans")
    if settings["apply"] and not settings["freeOnlyConfirmed"]:
        raise RuntimeError("Confirm free-only provider settings before enabling live writes")
    credentials = {
        "GITHUB_REPO_TOKEN": private_text(directory / "github-repo.token").strip(),
        "GITHUB_BILLING_TOKEN": private_text(directory / "github-billing.token").strip(),
    }
    if not re.fullmatch(r"github_pat_[A-Za-z0-9_]+", credentials["GITHUB_REPO_TOKEN"]) or not re.fullmatch(
        r"ghp_[A-Za-z0-9]+", credentials["GITHUB_BILLING_TOKEN"],
    ):
        raise RuntimeError("Router needs a fine-grained repository token and a separate classic billing token")
    if not isinstance(settings["name"], str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", settings["name"]):
        raise RuntimeError("Router settings require the existing resource name")
    return {**settings, "encryptedData": seal(settings["name"], "arc-systems", credentials)}


def save(target, values):
    with tempfile.TemporaryDirectory(dir=PRIVATE) as directory:
        staged = Path(directory) / target.name
        staged.write_text(json.dumps(values, indent=2) + "\n")
        staged.replace(target)


def media_replacement(_args):
    receipt = json.loads(private_text(PRIVATE / "config-storage-review.json"))
    worker = receipt.get("replacement")
    if not worker or not receipt.get("configIoVerified") or not receipt.get("encryptedParavirtualizedAttachmentVerified"):
        raise ValueError("Run config:verify --verify-replacement first")
    source = private_text(PRIVATE / "media-ownership-values.json")
    values = json.loads(source)
    for resource in values["resources"]:
        if resource["kind"] not in ("Pod", "Deployment"):
            continue
        spec = resource["spec"]
        if resource["kind"] == "Deployment":
            spec = spec["template"]["spec"]
        if spec.get("nodeName"):
            spec["nodeName"] = worker["nodeName"]
    return values, {
        **worker, "reviewedAt": receipt["reviewedAt"],
        "sourceSha256": hashlib.sha256(source.encode()).hexdigest(),
    }


def main():
    parser = argparse.ArgumentParser(prog="cloudlab gitops prepare", description=__doc__)
    commands = parser.add_subparsers(dest="component", required=True)
    for name, prepare in (("tailscale", tailscale), ("observability", observability),
                          ("github-runners", runners), ("runner-router", router)):
        commands.add_parser(name).set_defaults(prepare=prepare, target=name)
    commands.add_parser("media-replacement").set_defaults(prepare=media_replacement, target="media-ownership-replacement")
    backups = commands.add_parser("backup")
    backups.add_argument("--healthchecks-url-file", type=Path)
    backups.set_defaults(prepare=backup, target="backup")
    renewal = commands.add_parser("certificate")
    renewal.add_argument("token_file", nargs="?", type=Path, help="Dedicated Cloudflare DNS token file")
    renewal.set_defaults(prepare=certificate, target="public-ingress")
    args = parser.parse_args()
    os.umask(0o077)
    PRIVATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    values = args.prepare(args)
    target = PRIVATE / f"{args.target}-values.json"
    if args.component == "media-replacement":
        values, review = values
        save(target, values)
        review["valuesSha256"] = hashlib.sha256(target.read_bytes()).hexdigest()
        save(PRIVATE / "media-ownership-replacement-review.json", review)
    else:
        save(target, values)
    print(f"Prepared {target.name}. No cluster changes.")


if __name__ == "__main__":
    main()
