"""List crates in Cargo.lock that were published on or after a cutoff date.

Usage: python3 tools/audit-lock-dates.py YYYY-MM-DD [path/to/Cargo.lock]

The cutoff is the day a crate version must predate: for the 14-day rule, today minus 14 days.
Exit status 0 means every registry crate in the lock was published before the cutoff.

To fix a finding, lower the crate with `cargo update -p NAME@VERSION --precise OLDER`, in
dependency order, and run this script again. Crates whose siblings require exact versions
(the wasm-bindgen family) cannot be lowered one at a time; Cargo.toml pins that family
through the wasm-only dependency `wasm-bindgen = "=VERSION"`, and Cargo then selects the
matching siblings itself.
"""

import json
import re
import sys
import time
import urllib.request

REGISTRY_API = "https://crates.io/api/v1/crates/{name}/versions?per_page=100"
PACKAGE = re.compile(r'name = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry')
RETRIES = 4
PAUSE_SECONDS = 0.3


def published_days(name):
    request = urllib.request.Request(
        REGISTRY_API.format(name=name), headers={"User-Agent": "cargo-lock-date-audit"}
    )
    for attempt in range(RETRIES):
        try:
            with urllib.request.urlopen(request) as response:
                versions = json.load(response)["versions"]
            return {entry["num"]: entry["created_at"][:10] for entry in versions}
        except OSError:
            time.sleep(2 ** attempt)
    raise SystemExit(f"could not read the publish dates of {name}")


def main():
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    cutoff = sys.argv[1]
    lock = open(sys.argv[2] if len(sys.argv) > 2 else "Cargo.lock").read()
    too_new = []
    for name, version in PACKAGE.findall(lock):
        published = published_days(name).get(version)
        if published is None or published >= cutoff:
            too_new.append((name, version, published))
        time.sleep(PAUSE_SECONDS)
    for name, version, published in too_new:
        print(f"{name} {version} published {published or 'unknown'}")
    print(f"{len(too_new)} crate versions on or after {cutoff}")
    sys.exit(1 if too_new else 0)


main()
