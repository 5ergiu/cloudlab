import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "config_io_probe", Path(__file__).with_name("config-io-probe.py")
)
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)


class ConfigIoProbeTest(unittest.TestCase):
    def run_probe(self, root, initialize=True):
        with patch.object(probe.os.path, "ismount", return_value=True):
            with patch.object(probe.os, "geteuid", return_value=1000):
                return probe.verify(root, "expected-volume", initialize)

    def test_durable_io_and_sqlite_reopen_leave_only_the_identity(self):
        with tempfile.TemporaryDirectory() as root:
            result = self.run_probe(root)
            self.assertTrue(result["configIoVerified"])
            self.assertEqual(result["sqliteCommittedTransactions"], 100)
            self.assertLessEqual(result["temporaryBytes"], 64 * 1024**2)
            self.assertEqual(os.listdir(root), [".cloudlab-config-identity"])

    def test_wrong_identity_fails_before_any_probe_writes(self):
        with tempfile.TemporaryDirectory() as root:
            sentinel = Path(root, ".cloudlab-config-identity")
            sentinel.write_text("different-volume", encoding="ascii")
            with self.assertRaisesRegex(RuntimeError, "Wrong config-volume"):
                self.run_probe(root)
            self.assertEqual(sentinel.read_text(), "different-volume")
            self.assertEqual(os.listdir(root), [".cloudlab-config-identity"])

    def test_verification_rejects_missing_identity_without_writes(self):
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaisesRegex(RuntimeError, "identity is missing"):
                self.run_probe(root, initialize=False)
            self.assertEqual(os.listdir(root), [])

    def test_verification_accepts_existing_identity(self):
        with tempfile.TemporaryDirectory() as root:
            sentinel = Path(root, ".cloudlab-config-identity")
            sentinel.write_text("expected-volume", encoding="ascii")
            result = self.run_probe(root, initialize=False)
            self.assertTrue(result["configIoVerified"])
            self.assertEqual(os.listdir(root), [".cloudlab-config-identity"])

    def test_failed_rename_cleans_only_its_own_temporary_payload(self):
        with tempfile.TemporaryDirectory() as root:
            untouched = Path(root, "existing-app-config")
            untouched.write_text("preserve")
            with patch.object(probe.os, "rename", side_effect=OSError("rename failed")):
                with self.assertRaisesRegex(OSError, "rename failed"):
                    self.run_probe(root)
            self.assertEqual(untouched.read_text(), "preserve")
            self.assertEqual(
                set(os.listdir(root)),
                {".cloudlab-config-identity", "existing-app-config"},
            )


if __name__ == "__main__":
    unittest.main()
