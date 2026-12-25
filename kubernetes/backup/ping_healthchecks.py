"""Send only the success signal for a fully checked backup."""

import http.client
import os
import re
import sys
import time
from contextlib import closing


PING_ID_PATTERN = r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
PING_HOST = "hc-ping.com"


def main():
    ping_id = os.environ.get("HC_PING_ID", "")
    if not re.fullmatch(PING_ID_PATTERN, ping_id):
        print("Backup passed, but the Healthchecks ping ID is invalid", file=sys.stderr)
        return 1

    for attempt in range(3):
        if attempt:
            time.sleep(2)
        try:
            with closing(http.client.HTTPSConnection(PING_HOST, timeout=10)) as connection:
                connection.request("POST", f"/{ping_id}")
                with connection.getresponse() as response:
                    # The API also returns HTTP 200 for unrecognised or rate-limited pings.
                    if response.status == 200 and response.read(64).strip() == b"OK":
                        print("Healthchecks backup heartbeat accepted")
                        return 0
        except (OSError, http.client.HTTPException):
            continue
    print("Backup passed, but Healthchecks did not acknowledge the heartbeat", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
