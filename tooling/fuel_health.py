"""Check the actual Fuel Tracker database API, without reading records."""
import json
import re
import urllib.error
import urllib.request
from pathlib import Path

BASE = "https://orsppvmafrqqqpxfvwsu.supabase.co"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def public_key(text):
    if not re.search(r'supabaseUrl:\s*"' + re.escape(BASE) + r'"', text):
        raise ValueError("Unexpected Fuel Tracker project")
    match = re.search(r'supabasePublishableKey:\s*"(sb_publishable_[a-zA-Z0-9_-]+)"', text)
    if not match:
        raise ValueError("Missing publishable key")
    return match.group(1)

def check(key, opener=None):
    if not re.fullmatch(r"sb_publishable_[a-zA-Z0-9_-]+", key):
        raise ValueError("Not a publishable key")
    opener = opener or urllib.request.build_opener(NoRedirect)
    request = urllib.request.Request(
        BASE + "/rest/v1/rpc/fuel_tracker_health_v1",
        headers={"apikey": key, "Accept": "application/json"},
        method="GET",
    )
    try:
        with opener.open(request, timeout=15) as response:
            body = response.read(128)
            if response.status != 200 or json.loads(body) is not True:
                raise ValueError("Unexpected response")
    except urllib.error.HTTPError as exc:
        raise RuntimeError("Database availability check failed: HTTP " + str(exc.code) +
                           (" (project paused)" if exc.code == 540 else "")) from None
    except (OSError, ValueError):
        raise RuntimeError("Database availability could not be verified") from None

def main():
    try:
        key = public_key(Path("config.js").read_text(encoding="utf-8"))
        check(key)
    except (OSError, ValueError, RuntimeError) as exc:
        raise SystemExit(str(exc)) from None
    print("Fuel Tracker database API responded successfully; no private records accessed.")

if __name__ == "__main__":
    main()
