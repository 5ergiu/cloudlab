import importlib.util
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch


path = Path(__file__).resolve().parents[1] / "kubernetes/backup/ping_healthchecks.py"
spec = importlib.util.spec_from_file_location("ping_healthchecks", path)
pinger = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pinger)
PING_ID = "00000000-0000-0000-0000-000000000001"


class BackupHealthchecksTests(unittest.TestCase):
    def test_posts_empty_success_signal_and_requires_acknowledgement(self):
        with patch.dict(pinger.os.environ, HC_PING_ID=PING_ID), \
             patch.object(pinger.http.client, "HTTPSConnection") as https, \
             redirect_stdout(io.StringIO()):
            response = https.return_value.getresponse.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = b"OK\n"
            self.assertEqual(pinger.main(), 0)
            https.assert_called_once_with("hc-ping.com", timeout=10)
            https.return_value.request.assert_called_once_with("POST", f"/{PING_ID}")

    def test_does_not_follow_redirect_or_accept_http_200_with_an_error(self):
        with patch.dict(pinger.os.environ, HC_PING_ID=PING_ID), \
             patch.object(pinger.http.client, "HTTPSConnection") as https, \
             patch.object(pinger.time, "sleep"), \
             redirect_stderr(io.StringIO()) as errors:
            redirect, not_found = MagicMock(), MagicMock()
            redirect.__enter__.return_value.status = 302
            redirect.__enter__.return_value.getheader.return_value = "https://example.com/"
            response = not_found.__enter__.return_value
            response.status = 200
            response.read.return_value = f"not found: {PING_ID}".encode()
            https.return_value.getresponse.side_effect = [redirect, not_found]
            https.return_value.request.side_effect = [None, None, OSError(PING_ID)]
            self.assertEqual(pinger.main(), 1)
            self.assertEqual(https.call_count, 3)
            self.assertTrue(all(call.args[0] == "hc-ping.com" for call in https.call_args_list))
            self.assertIn("Backup passed", errors.getvalue())
            self.assertNotIn(PING_ID, errors.getvalue())

    def test_invalid_id_never_makes_a_request(self):
        with patch.dict(pinger.os.environ, HC_PING_ID=f"{PING_ID}/fail"), \
             patch.object(pinger.http.client, "HTTPSConnection") as https, \
             redirect_stderr(io.StringIO()):
            self.assertEqual(pinger.main(), 1)
            https.assert_not_called()
