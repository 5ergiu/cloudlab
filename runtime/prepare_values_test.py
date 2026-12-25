import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scripts import prepare_values as values


class PrepareValuesTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.addCleanup(os.umask, os.umask(0o077))
        self.enterContext(patch.object(values, "PRIVATE", self.root))
        self.enterContext(patch.object(values.subprocess, "run", side_effect=self.fake_run))
        self.enterContext(patch("builtins.print"))
        (self.root / "sealed-secrets-public.pem").touch()
        self.secrets = {}

    def fake_run(self, command, **kwargs):
        if command[0] == "kubectl":
            self.assertIn("get", command)
            return SimpleNamespace(stdout=b'{"subsets":[{"addresses":[{"ip":"10.0.0.1"}]}]}')
        self.assertEqual(command[0], "kubeseal")
        secret = json.loads(kwargs["input"])
        meta = secret["metadata"]
        self.secrets[meta["namespace"], meta["name"]] = data = secret["stringData"]
        sealed = {"spec": {"encryptedData": dict.fromkeys(data, "sealed")}}
        return SimpleNamespace(stdout=json.dumps(sealed).encode())

    def prepare(self, *args, target=None):
        with patch.object(sys, "argv", ["prepare_values.py", *args]):
            values.main()
        path = self.root / f"{target or args[0]}-values.json"
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn("fake-secret", path.read_text())
        return json.loads(path.read_text())

    def test_tailscale_seals_both_keys_and_failed_rotation_keeps_old_values(self):
        with patch.dict(os.environ, TAILSCALE_CLIENT_ID="id", TAILSCALE_CLIENT_SECRET="fake-secret"):
            result = self.prepare("tailscale")
            self.assertEqual(result["encryptedData"], {"client_id": "sealed", "client_secret": "sealed"})
            self.assertIn(("tailscale", "tailscale-operator-oauth"), self.secrets)
            os.environ["TAILSCALE_CLIENT_SECRET"] = ""
            with self.assertRaises(ValueError):
                self.prepare("tailscale")
            self.assertEqual(json.loads((self.root / "tailscale-values.json").read_text()), result)

    @patch.object(values, "pulumi", return_value="fake-secret")
    def test_backup_heartbeat_is_opt_in(self, _config):
        self.assertFalse(self.prepare("backup")["healthchecks"]["enabled"])
        url = self.root / "ping"
        url.write_text("https://hc-ping.com/00000000-0000-4000-8000-000000000000")
        result = self.prepare("backup", "--healthchecks-url-file", str(url))
        self.assertTrue(result["healthchecks"]["enabled"])
        self.assertEqual(result["encryptedData"]["HC_PING_ID"], "sealed")
        self.assertNotIn("00000000", json.dumps(result))

    def test_certificate_keeps_ingress_settings(self):
        (self.root / "public-ingress-values.json").write_text('{"publicHosts":["plex"]}')
        (self.root / "settings.json").write_text('{"oci":{"alertRecipient":"dev@example.com"}}')
        (self.root / "cloudflare-certificate-token").write_text("fake-secret")
        result = self.prepare("certificate", target="public-ingress")
        self.assertEqual(result["publicHosts"], ["plex"])
        self.assertEqual(result["renewal"]["apiIps"], ["10.0.0.1"])
        self.assertIn(("ingress", "cloudlab-certificate"), self.secrets)

    def test_monitoring_only_prepares_credentials_and_retains_beszel_password(self):
        (self.root / "runtime-alerts.json").write_text('{"discordWebhookUrl":"fake-secret"}')
        result = self.prepare("observability")
        self.assertNotIn("chart", result)
        self.assertEqual(result["encryptedData"]["discord-webhook-url"], "sealed")
        password = self.root / "beszel-admin-password"
        first = password.read_text()
        self.prepare("observability")
        self.assertEqual(first, password.read_text())

    def test_runner_and_router_credentials_are_sealed_separately(self):
        app = self.root / "github-runners"
        app.mkdir()
        (app / "app.json").write_text(json.dumps({
            "app_id": 1, "installation_id": 2, "secret_name": "arc-example-app-github-app",
            "repositories": {"example-app": {"url": "https://github.com/example-owner/example-app", "maxRunners": 4}},
        }))
        (app / "app.pem").write_text("-----BEGIN PRIVATE KEY-----\nYWJj\n-----END PRIVATE KEY-----\n")
        self.prepare("github-runners")
        self.assertIn(("arc-runners", "arc-example-app-github-app"), self.secrets)
        router = self.root / "runner-router"
        router.mkdir()
        settings = {"apply": False, "freeOnlyConfirmed": False, "githubMonthlyUsd": "1",
                    "name": "example-app-runner-router", "repository": "example-owner/example-app",
                    "runnerLabel": "example-app-oke"}
        for provider in ("sengi", "buildpulse", "ubicloud"):
            settings[provider + "MonthlyCredits"] = 1
            settings[provider + "ConnectedAt"] = "2026-01-01T00:00:00Z"
        (router / "settings.json").write_text(json.dumps(settings))
        (router / "github-repo.token").write_text("github_pat_fixture")
        (router / "github-billing.token").write_text("ghp_fixture")
        result = self.prepare("runner-router")
        self.assertIn(("arc-systems", "example-app-runner-router"), self.secrets)
        self.assertFalse(result["apply"])
        self.assertNotIn("fixture", json.dumps(result))

    def test_replacement_only_changes_existing_pins_and_preserves_receipt_time(self):
        worker = {"nodeName": "new", "workerInstanceId": "instance", "bootId": "boot"}
        receipt = {"replacement": worker, "reviewedAt": "2026-01-01T00:00:00Z",
                   "configIoVerified": True, "encryptedParavirtualizedAttachmentVerified": True}
        source = self.root / "media-ownership-values.json"
        original = {"enabled": True, "resources": [
            {"kind": "Pod", "spec": {"nodeName": "old", "containers": [{"name": "plex"}]}},
            {"kind": "Deployment", "spec": {"template": {"spec": {"nodeName": "old"}}}},
            {"kind": "Pod", "spec": {}}, {"kind": "Service", "spec": {}},
        ]}
        source.write_text(json.dumps(original))
        (self.root / "config-storage-review.json").write_text(json.dumps(receipt))
        target = "media-ownership-replacement"
        result = self.prepare("media-replacement", target=target)
        self.assertEqual(json.loads(source.read_text()), original)
        original["resources"][0]["spec"]["nodeName"] = "new"
        original["resources"][1]["spec"]["template"]["spec"]["nodeName"] = "new"
        self.assertEqual(result, original)
        review = json.loads((self.root / f"{target}-review.json").read_text())
        self.assertEqual(review, {**worker, "reviewedAt": receipt["reviewedAt"],
                                  "sourceSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
                                  "valuesSha256": hashlib.sha256((self.root / f"{target}-values.json").read_bytes()).hexdigest()})
