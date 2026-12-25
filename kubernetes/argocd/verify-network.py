import http.client
import json
import socket
import ssl
import sys


def require_blocked(host, port):
    try:
        connection = socket.create_connection((host, port), timeout=5)
    except (TimeoutError, ConnectionRefusedError):
        return
    except OSError as error:
        if error.errno not in (101, 113):
            raise
        return
    connection.close()
    raise RuntimeError("A connection expected to be blocked succeeded")


if sys.argv[1] not in ("allow", "deny"):
    raise ValueError("Expected allow or deny probe mode")
if sys.argv[1] == "deny":
    require_blocked("argocd-server.argocd.svc", 443)
    print(json.dumps({"crossNamespaceIngressDenied": True}))
else:
    context = ssl.create_default_context(cadata=sys.argv[2])
    connection = http.client.HTTPSConnection("argocd-server", 443, context=context, timeout=10)
    try:
        connection.request("GET", "/healthz")
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError("Argo HTTPS readiness failed")
        response.read(4096)
    finally:
        connection.close()
    socket.getaddrinfo("github.com", 443)
    external = http.client.HTTPSConnection("github.com", timeout=10)
    try:
        external.request("HEAD", "/")
        if external.getresponse().status != 200:
            raise RuntimeError("Verified public HTTPS egress failed")
    finally:
        external.close()
    require_blocked("169.254.169.254", 80)
    print(json.dumps({
        "argoHttpsCertificateAndHealthVerified": True,
        "dnsAndVerifiedHttpsEgress": True,
        "metadataDenied": True,
    }))
