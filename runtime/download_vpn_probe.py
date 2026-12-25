import http.client
import ipaddress
import json
import socket
import ssl
import struct
import sys


def receive(stream, count):
    data = b""
    while len(data) < count:
        part = stream.recv(count - len(data))
        if not part:
            raise RuntimeError("Proxy closed before its bounded response")
        data += part
    return data


def address(stream, kind):
    if kind == 1:
        return socket.inet_ntoa(receive(stream, 4))
    if kind == 4:
        return socket.inet_ntop(socket.AF_INET6, receive(stream, 16))
    if kind == 3:
        return receive(stream, receive(stream, 1)[0]).decode("ascii")
    raise RuntimeError("Unknown SOCKS address type")


def connect(config, host, port, operation=1):
    stream = socket.create_connection((config["proxyHost"], 1080), timeout=8)
    stream.settimeout(8)
    handed_off = False
    try:
        stream.sendall(b"\x05\x01\x02")
        if receive(stream, 2) != b"\x05\x02":
            raise RuntimeError("Authenticated SOCKS5 is required; no fallback")
        user, password = b"qbittorrent", config["proxyPassword"].encode()
        if len(password) > 255:
            raise RuntimeError("Proxy password exceeds protocol bound")
        stream.sendall(b"\x01" + bytes([len(user)]) + user + bytes([len(password)]) + password)
        if receive(stream, 2) != b"\x01\x00":
            raise RuntimeError("Proxy authentication rejected")
        encoded = host.encode("ascii")
        if len(encoded) > 255:
            raise RuntimeError("Proxy destination exceeds protocol bound")
        stream.sendall(bytes([5, operation, 0, 3, len(encoded)]) + encoded + struct.pack("!H", port))
        response = receive(stream, 4)
        if response[:3] != b"\x05\x00\x00":
            raise RuntimeError("SOCKS operation rejected; no direct connection attempted")
        bound = address(stream, response[3])
        bound_port = struct.unpack("!H", receive(stream, 2))[0]
        handed_off = True
        return stream, bound, bound_port
    finally:
        if not handed_off:
            stream.close()


def tcp_probe(config):
    stream, _, _ = connect(config, "api.ipify.org", 443)
    context = ssl.create_default_context(cafile="/etc/ssl/certs/ca-certificates.crt")
    with context.wrap_socket(stream, server_hostname="api.ipify.org") as tls:
        tls.sendall(b"GET / HTTP/1.1\r\nHost: api.ipify.org\r\nUser-Agent: CloudlabVpnQualification/1\r\nConnection: close\r\n\r\n")
        response = http.client.HTTPResponse(tls)
        response.begin()
        if response.status != 200:
            raise RuntimeError("External TLS witness did not acknowledge")
        data = response.read(1025)
        if len(data) > 1024:
            raise RuntimeError("External witness exceeded response bound")
        value = ipaddress.ip_address(data.decode().strip())
        if value.version != 4 or not value.is_global:
            raise RuntimeError("Expected a public IPv4 VPN egress address")
    return {"tlsVerified": True, "publicIp": str(value), "remoteHostnamePassedToProxy": True}


def udp_payload(packet, expected_id):
    if len(packet) < 10 or packet[:3] != b"\x00\x00\x00":
        raise RuntimeError("Invalid or fragmented SOCKS UDP response")
    kind = packet[3]
    if kind == 1:
        offset = 10
    elif kind == 4:
        offset = 22
    elif kind == 3:
        offset = 7 + packet[4]
    else:
        raise RuntimeError("Unknown SOCKS UDP address")
    body = packet[offset:]
    if len(body) < 12:
        raise RuntimeError("Truncated proxied DNS response")
    identifier, flags, questions, answers, _, _ = struct.unpack("!HHHHHH", body[:12])
    if identifier != expected_id or not flags & 0x8000 or flags & 0x20F or questions != 1 or not 1 <= answers <= 32:
        raise RuntimeError("Proxied DNS response did not answer the owned query")
    def skip_name(position):
        while position < len(body):
            size = body[position]
            if size & 0xC0 == 0xC0:
                if position + 1 >= len(body) or ((size & 0x3F) << 8 | body[position + 1]) >= len(body):
                    break
                return position + 2
            if size & 0xC0 or position + size + 1 > len(body):
                break
            position += size + 1
            if not size:
                return position
        raise RuntimeError("Malformed proxied DNS name")
    position = skip_name(12) + 4
    valid_answer = False
    for _ in range(answers):
        position = skip_name(position)
        if position + 10 > len(body):
            raise RuntimeError("Truncated proxied DNS answer")
        kind, cls, _, length = struct.unpack("!HHIH", body[position:position + 10])
        position += 10
        if position + length > len(body):
            raise RuntimeError("Truncated proxied DNS data")
        valid_answer = valid_answer or kind == 1 and cls == 1 and length == 4
        position += length
    if not valid_answer:
        raise RuntimeError("Proxied DNS response has no complete IPv4 answer")
    return {"udpDnsThroughTunnelVerified": True, "answerCount": answers}


def udp_probe(config):
    stream, relay, port = connect(config, "0.0.0.0", 0, operation=3)
    try:
        if relay == "0.0.0.0":
            relay = config["proxyHost"]
        if ipaddress.ip_address(relay).version != 4:
            raise RuntimeError("Expected an IPv4 SOCKS UDP relay")
        identifier = 0xC10D
        query = struct.pack("!HHHHHH", identifier, 0x0100, 1, 0, 0, 0)
        query += b"\x07example\x03com\x00\x00\x01\x00\x01"
        packet = b"\x00\x00\x00\x01" + socket.inet_aton(config["dns"]) + b"\x00\x35" + query
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
            udp.settimeout(8)
            udp.connect((relay, port))
            udp.send(packet)
            response = udp.recv(4096)
        return {**udp_payload(response, identifier), "relayPort": port}
    finally:
        stream.close()


if __name__ == "__main__":
    config = json.load(sys.stdin)
    mode = config.get("mode", "both")
    if mode not in ("tcp", "udp", "both"):
        raise RuntimeError("Unknown bounded VPN probe mode")
    result = {}
    if mode in ("tcp", "both"):
        result.update(tcp_probe(config))
    if mode in ("udp", "both"):
        result.update(udp_probe(config))
    print(json.dumps(result))
