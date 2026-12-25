import socket
import struct
import threading
import unittest
from unittest.mock import patch

from runtime.download_vpn_probe import connect, udp_payload


class DownloadVpnProbeTest(unittest.TestCase):
    def test_proxy_cannot_downgrade_authentication_or_trigger_direct_fallback(self):
        client, server = socket.socketpair()
        def downgrade():
            with server:
                self.assertEqual(server.recv(3), b"\x05\x01\x02")
                server.sendall(b"\x05\x00")
        peer = threading.Thread(target=downgrade)
        peer.start()
        with patch("runtime.download_vpn_probe.socket.create_connection", return_value=client) as dial:
            with self.assertRaisesRegex(RuntimeError, "no fallback"):
                connect({"proxyHost": "10.0.0.1", "proxyPassword": "test-only"}, "example.com", 443)
            self.assertEqual(dial.call_count, 1)
        peer.join(timeout=2)

    def test_udp_probe_rejects_fragmented_truncated_or_unrelated_dns_packets(self):
        header = b"\x00\x00\x00\x01" + b"\x0a\x80\x00\x01\x00\x35"
        response = (struct.pack("!HHHHHH", 0xC10D, 0x8180, 1, 1, 0, 0)
                    + b"\x07example\x03com\x00\x00\x01\x00\x01"
                    + b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 60, 4) + b"\x01\x02\x03\x04")
        self.assertTrue(udp_payload(header + response, 0xC10D)["udpDnsThroughTunnelVerified"])
        for packet in (b"", header[:2] + b"\x01" + header[3:] + response,
                       header + response[:8], header + b"\x00\x01" + response[2:]):
            with self.assertRaises(RuntimeError):
                udp_payload(packet, 0xC10D)
