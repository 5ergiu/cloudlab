import unittest

from runtime.vpn_check import evaluate, qbittorrent_proxy_failures, qt_port

CONF = """[BitTorrent]
Session\\ProxyPeerConnections=true
[Network]
Proxy\\AuthEnabled=true
Proxy\\HostnameLookupEnabled=true
Proxy\\IP=10.96.185.57
Proxy\\Password=secret
Proxy\\Port=@Variant(\\0\\0\\0\\x85\\x4\\x38)
Proxy\\Profiles\\BitTorrent=true
Proxy\\Profiles\\Misc=true
Proxy\\Profiles\\RSS=true
Proxy\\Type=SOCKS5
Proxy\\Username=qbittorrent
"""
CLOSED = {"directPublicTcp": False, "directPublicIpv6Tcp": False, "directClusterDnsUdp": False,
          "directClusterDnsTcp": False, "metadata": False}


def healthy():
    return {"gatewayReady": True, "missingPolicies": [], "configFailures": [],
            "qbittorrentDirect": dict(CLOSED), "weaverDirect": dict(CLOSED),
            "plexMetadata": False, "scryerMetadata": False, "scryerDirectPublicTcp": True,
            "qbittorrentProxied": {"tlsVerified": True, "udpDnsThroughTunnelVerified": True},
            "vpnExitDiffersFromScryerExit": True}


class VpnCheckTest(unittest.TestCase):
    def test_decodes_qvariant_and_plain_ports(self):
        self.assertEqual(qt_port("@Variant(\\0\\0\\0\\x85\\x4\\x38)"), 1080)
        self.assertEqual(qt_port("1080"), 1080)
        self.assertIsNone(qt_port("@Variant(\\0\\0\\0\\x2\\x4\\x38)"))

    def test_production_proxy_config_passes(self):
        self.assertEqual(qbittorrent_proxy_failures(CONF, "10.96.185.57"), [])

    def test_proxy_bypass_and_wrong_service_fail(self):
        conf = CONF.replace("ProxyPeerConnections=true", "ProxyPeerConnections=false")
        failures = qbittorrent_proxy_failures(conf, "10.96.0.1")
        self.assertIn("qbittorrent peer connections bypass the proxy", failures)
        self.assertIn("qbittorrent Proxy\\IP is not the cloudlab-vpn Service", failures)

    def test_direct_egress_and_shared_exit_fail(self):
        self.assertEqual(evaluate(healthy()), [])
        results = healthy()
        results["weaverDirect"]["directPublicTcp"] = True
        results["vpnExitDiffersFromScryerExit"] = False
        self.assertEqual(evaluate(results), ["weaverDirect.directPublicTcp",
                                             "VPN exit equals the ordinary egress address"])


if __name__ == "__main__":
    unittest.main()
