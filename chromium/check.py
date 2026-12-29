#!/usr/bin/env python3
"""Verify the native patch against exact upstream files, or a full local src/."""

import argparse
import base64
import concurrent.futures
import pathlib
import re
import subprocess
import tempfile

REVISION = "d5259508ce2741a8a95a777bc5322901f84ffbf2"
PATCH = pathlib.Path(__file__).resolve().with_name("0001-agent-chat.patch")


def git(directory, *args):
    return subprocess.check_output(["git", "-C", directory, *args], text=True).rstrip("\n")


def fetch_file(root, name):
    url = f"https://chromium.googlesource.com/chromium/src/+/{REVISION}/{name}?format=TEXT"
    raw = subprocess.check_output(
        ["curl", "-fsS", "--proto", "=https", "--max-time", "25", "--retry", "2", url]
    )
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(base64.b64decode(raw.strip(), validate=True))


def manifest():
    patch = PATCH.read_text()
    files = re.findall(
        r"^diff --git a/(chrome/[a-zA-Z_/.]+) b/\1\nindex ([0-9a-f]{40})\.\.([0-9a-f]{40}) 100644$",
        patch, re.MULTILINE,
    )
    if (
        not files
        or len(files) != patch.count("diff --git ")
        or any(".." in name for name, _, _ in files)
    ):
        raise SystemExit("Invalid patch manifest")
    return files


def check(root, files, *, patched=False):
    for name, old, new in files:
        if git(root, "hash-object", "--no-filters", "--", name) != (new if patched else old):
            raise SystemExit(f"Unexpected {'patched' if patched else 'base'} file: {name}")
    mode = "--reverse" if patched else "--whitespace=error-all"
    git(root, "apply", "--check", mode, PATCH)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--src", type=pathlib.Path, help="Local Chromium src/ at the pinned revision")
    args = parser.parse_args()
    files = manifest()
    if args.src:
        if git(args.src, "rev-parse", "HEAD") != REVISION:
            raise SystemExit(f"Expected Chromium revision {REVISION}")
        check(args.src, files)
    else:
        with tempfile.TemporaryDirectory(prefix="agent-chromium-") as directory:
            root = pathlib.Path(directory)
            git(root, "init", "-q")
            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(lambda row: fetch_file(root, row[0]), files))
            check(root, files)
            git(root, "apply", PATCH)
            check(root, files, patched=True)
    print(f"Patch applies to {len(files)} files at {REVISION}. No build performed.")


if __name__ == "__main__":
    main()
