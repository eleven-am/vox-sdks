"""Rebuild the committed Cargo.lock from a fresh resolution and check it matches.

Usage: python3 tools/replay-lock-pins.py

Copies the crate into a temporary directory, runs `cargo generate-lockfile`, then lowers
every crate whose committed version differs with `cargo update -p NAME@FRESH --precise
COMMITTED` until none differs, and compares the result with the committed Cargo.lock.
Exit status 0 means the committed lock is exactly what cargo writes from Cargo.toml plus
those documented `--precise` steps; there is no hand edit in it.
"""

import filecmp
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

CRATE = Path(__file__).resolve().parent.parent
COPIED = ["Cargo.toml", "build.rs", "src", "proto", "examples", "tests", "fixtures", "clippy.toml"]
PACKAGE = re.compile(r'name = "([^"]+)"\nversion = "([^"]+)"\nsource = "registry')
MAX_ROUNDS = 6


def locked(path):
    return PACKAGE.findall(path.read_text())


def compatibility(version):
    parts = version.split(".")
    return parts[0] if parts[0] != "0" else ".".join(parts[:2])


def committed_counterpart(committed, name, fresh):
    same = [v for v in committed.get(name, ()) if compatibility(v) == compatibility(fresh)]
    return same[0] if len(same) == 1 else None


def lower(workdir, name, fresh, committed):
    spec = f"{name}@{fresh}"
    result = subprocess.run(
        ["cargo", "update", "-p", spec, "--precise", committed],
        cwd=workdir, capture_output=True, text=True,
    )
    if result.returncode != 0:
        print(f"could not lower {spec} to {committed}: {result.stderr.strip().splitlines()[-1]}")
    return result.returncode == 0


def main():
    committed = {}
    for name, version in locked(CRATE / "Cargo.lock"):
        committed.setdefault(name, set()).add(version)
    with tempfile.TemporaryDirectory() as scratch:
        workdir = Path(scratch)
        for entry in COPIED:
            source = CRATE / entry
            target = workdir / entry
            shutil.copytree(source, target) if source.is_dir() else shutil.copy(source, target)
        subprocess.run(["cargo", "generate-lockfile"], cwd=workdir, check=True)
        for _ in range(MAX_ROUNDS):
            differing = [
                (name, version, committed_counterpart(committed, name, version))
                for name, version in locked(workdir / "Cargo.lock")
            ]
            differing = [(n, v, c) for n, v, c in differing if c and c != v]
            if not differing:
                break
            for name, version, target in differing:
                lower(workdir, name, version, target)
        same = filecmp.cmp(CRATE / "Cargo.lock", workdir / "Cargo.lock", shallow=False)
    print("the committed lock is reproduced" if same else "the committed lock differs")
    sys.exit(0 if same else 1)


main()
