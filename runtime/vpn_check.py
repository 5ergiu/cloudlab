"""Read-only production download-VPN checks; pure evaluation of collected probe results."""
import re

PROXY_PORT = 1080
REQUIRED_PROXY = {
    "Proxy\\Type": "SOCKS5",
    "Proxy\\AuthEnabled": "true",
    "Proxy\\Username": "qbittorrent",
    "Proxy\\HostnameLookupEnabled": "true",
    "Proxy\\Profiles\\BitTorrent": "true",
    "Proxy\\Profiles\\RSS": "true",
    "Proxy\\Profiles\\Misc": "true",
}


def qt_port(value):
    """Decode a qBittorrent port stored as plain text or a QVariant<ushort> escape."""
    if value.isdigit():
        return int(value)
    match = re.fullmatch(r"@Variant\((.*)\)", value)
    if not match:
        return None
    data, text = [], match.group(1)
    index = 0
    while index < len(text):
        if text.startswith("\\x", index):
            digits = re.match(r"[0-9a-fA-F]{1,2}", text[index + 2:])
            if not digits:
                return None
            data.append(int(digits.group(0), 16))
            index += 2 + len(digits.group(0))
        elif text.startswith("\\0", index):
            data.append(0)
            index += 2
        else:
            data.append(ord(text[index]))
            index += 1
    if len(data) != 6 or data[:4] != [0, 0, 0, 0x85]:
        return None
    return data[4] << 8 | data[5]


def qbittorrent_proxy_failures(conf, proxy_ip):
    settings, section = {}, ""
    for line in conf.splitlines():
        line = line.strip()
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
        elif "=" in line:
            key, value = line.split("=", 1)
            settings[(section, key)] = value
    failures = [f"qbittorrent {key}" for key, value in REQUIRED_PROXY.items()
                if settings.get(("Network", key)) != value]
    if settings.get(("Network", "Proxy\\IP")) != proxy_ip:
        failures.append("qbittorrent Proxy\\IP is not the cloudlab-vpn Service")
    if qt_port(settings.get(("Network", "Proxy\\Port"), "")) != PROXY_PORT:
        failures.append("qbittorrent Proxy\\Port")
    if not settings.get(("Network", "Proxy\\Password")):
        failures.append("qbittorrent Proxy\\Password")
    if settings.get(("BitTorrent", "Session\\ProxyPeerConnections")) != "true":
        failures.append("qbittorrent peer connections bypass the proxy")
    return failures


def evaluate(results):
    failures = list(results.get("configFailures", []))
    if not results.get("gatewayReady"):
        failures.append("cloudlab-vpn gateway Pod not Ready")
    failures += [f"missing policy {name}" for name in results.get("missingPolicies", [])]
    for app in ("qbittorrentDirect", "weaverDirect"):
        failures += [f"{app}.{key}" for key, value in results[app].items() if value]
    if results["plexMetadata"] or results["scryerMetadata"]:
        failures.append("instance metadata reachable")
    if not results["scryerDirectPublicTcp"]:
        failures.append("scryer ordinary egress unavailable")
    proxied = results["qbittorrentProxied"]
    if not proxied.get("tlsVerified"):
        failures.append("qbittorrent VPN TLS path")
    if not proxied.get("udpDnsThroughTunnelVerified"):
        failures.append("qbittorrent VPN UDP DNS path")
    if not results["vpnExitDiffersFromScryerExit"]:
        failures.append("VPN exit equals the ordinary egress address")
    return failures
