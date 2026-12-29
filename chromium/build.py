#!/usr/bin/env python3
"""Check, prepare or build the pinned Agent Browser Chromium checkout on macOS."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shlex
import shutil
import subprocess
import sys
import tempfile
import zipfile

sys.dont_write_bytecode = True
import check

UPSTREAM = "https://chromium.googlesource.com/chromium/src.git"
DEPOT_REVISION = "e3c9f56cb18a39d0986507614bcd38d33d5aaeba"
OUT = Path("out/Agent")
APP = OUT / "Chromium.app"
EXE = Path("Contents/MacOS/Chromium")
GN_ARGS = "is_debug=false is_component_build=false symbol_level=0 use_remoteexec=false"
SUITE = "StartupBrowserCreatorImplTest.AgentChat"
TESTS = {SUITE + name for name in (
    "PinsOnceAndKeepsOtherTabs", "OnlyAtRegularStartup", "RestrictsEndpoint",
)}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def host():
    require(sys.platform == "darwin", "Mac required")
    require(shutil.which("ditto"), "ditto missing")
    return platform.platform()


def xcode():
    developer = Path(output("xcode-select", "-p"))
    require((developer / "Platforms/MacOSX.platform").is_dir(),
            f"{developer} lacks full Xcode. Select Xcode with DEVELOPER_DIR.")
    version = output("xcodebuild", "-version").replace("\n", ", ")
    output("xcodebuild", "-checkFirstLaunchStatus")
    return f"{version} ({developer})"


def sdk():
    path = Path(output("xcrun", "--sdk", "macosx", "--show-sdk-path"))
    require(path.is_dir() and (path / "System/Library/Frameworks").is_dir(), f"Missing macOS SDK at {path}")
    return f'{output("xcrun", "--sdk", "macosx", "--show-sdk-version")} ({path})'


def verify_repo(path, revision):
    require((path / ".git").is_dir() and (path / ".git").resolve() == path / ".git",
            f"Expected Git checkout at {path}")
    actual = check.git(path, "rev-parse", "HEAD")
    require(actual == revision, f"{path} at {actual}, expected {revision}")
    status = check.git(path, "status", "--porcelain=v1", "-z", "--untracked-files=normal")
    return set(status.split("\0")) - {""}


def depot_tools():
    programs = {name: shutil.which(name) for name in ("gclient", "gn", "autoninja")}
    missing = ", ".join(name for name, path in programs.items() if not path)
    require(not missing, f"Missing from PATH: {missing}")
    roots = {Path(path).parent for path in programs.values()}
    require(len(roots) == 1, "Use gclient, gn and autoninja from the same depot_tools")
    tools = roots.pop()
    require(tools.is_absolute(), "Use an absolute depot_tools path")
    require(not verify_repo(tools, DEPOT_REVISION), "Dirty depot_tools checkout")
    return f"{tools} at {DEPOT_REVISION}"


def source_state(root):
    src = root / "src"
    config = root / ".gclient"
    require(config.is_file() and not config.is_symlink(),
            f"Missing regular file {config}. Run prepare in an empty directory.")
    changes = verify_repo(src, check.REVISION)
    files = check.manifest()
    require(not changes or changes == {f" M {name}" for name, _, _ in files},
            "Unexpected Git changes. Only the exact unstaged patch is allowed.")
    check.check(src, files, patched=bool(changes))
    return "patched" if changes else "clean"


def preflight(root, action):
    failures = []

    def probe(label, fn):
        try:
            print(f"[OK] {label}: {fn()}", flush=True)
        except (OSError, ValueError, SystemExit, subprocess.CalledProcessError) as error:
            failures.append(label)
            print(f"[FAIL] {label}: {error}", file=sys.stderr)

    fresh = not root.exists() or (root.is_dir() and not any(root.iterdir()))
    state = "empty"

    def disk():
        volume = root if root.exists() else root.parent
        free = shutil.disk_usage(volume).free / (1024 ** 3)
        minimum = 150 if fresh else 80
        detail = f"{volume}: {free:.1f} GiB free, need {minimum} GiB"
        require(free >= minimum, detail)
        return detail

    def workspace():
        nonlocal state
        require(not any(c.isspace() for c in str(root)), "Use a path without whitespace")
        require(os.access(root if root.exists() else root.parent, os.W_OK), "Directory not writable")
        require(action != "prepare" or fresh, "prepare requires a new or empty directory")
        require(action != "build" or not fresh, "Run prepare before build")
        if not fresh:
            state = source_state(root)
            for path in (root / "src" / OUT, root / "src" / APP, root / "dist"):
                require(path.resolve() == path, f"Refusing symlink: {path}")
            if action == "build":
                require(not (root / "dist").exists(), "Move the existing dist directory before rebuilding")
        return f"{root} ({state})"

    print(f"Chromium {check.REVISION}, {len(check.manifest())} patch files", flush=True)
    probe("macOS", host)
    probe("disk", disk)
    probe("Git", lambda: output("git", "--version"))
    probe("Xcode", xcode)
    probe("macOS SDK", sdk)
    probe("depot_tools", depot_tools)
    probe("workspace", workspace)
    require(not failures, "Preflight failed: " + ", ".join(failures))
    return state


def verify_tests(summary):
    runs = json.loads(summary.read_text()).get("per_iteration_data", [])
    require(len(runs) == 1 and set(runs[0]) == TESTS, "Expected exactly the three AgentChat tests")
    for test, results in runs[0].items():
        require(len(results) == 1 and results[0].get("status") == "SUCCESS", f"Test failed: {test}")


def checksum(archive):
    with zipfile.ZipFile(archive) as bundle:
        name = (Path(APP.name) / EXE).as_posix()
        require(name in bundle.namelist() and bundle.getinfo(name).file_size > 0
                and bundle.testzip() is None, "Invalid Chromium.app archive")
    digest = hashlib.sha256()
    with archive.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    archive.with_suffix(".zip.sha256").write_text(f"{digest.hexdigest()}  {archive.name}\n")


def execute(action, root, state, stage, dry_run):
    def run(cwd, *args):
        print(f"[{cwd}] {shlex.join(map(str, args))}", flush=True)
        if not dry_run:
            subprocess.run(args, cwd=cwd, check=True)

    src = root / "src"
    if action == "prepare":
        run(root, "gclient", "config", "--unmanaged", "--name=src", UPSTREAM)
        run(root, "gclient", "sync", "--no-history", "--nohooks", "--revision", "src@" + check.REVISION)
        if not dry_run:
            require(source_state(root) == "clean", "Expected a clean checkout after sync")
        run(root, "gclient", "runhooks")
        return

    if state != "patched":
        run(src, "git", "apply", "--whitespace=error-all", check.PATCH)
    if not dry_run:
        require(source_state(root) == "patched", "Patch verification failed")
    run(src, "gn", "gen", OUT, "--args=" + GN_ARGS)
    run(src, "autoninja", "-C", OUT, "chrome", "unit_tests")
    summary = stage / "tests.json"
    run(src, OUT / "unit_tests", "--gtest_filter=" + SUITE + "*", "--test-launcher-retry-limit=0",
        "--test-launcher-summary-output=" + str(summary))
    print("Verify all three AgentChat tests and Chromium.app before packaging", flush=True)
    if not dry_run:
        verify_tests(summary)
        executable = src / APP / EXE
        require(executable.resolve() == executable and executable.is_file() and os.access(executable, os.X_OK),
                f"Expected executable: {executable}")
        require(source_state(root) == "patched", "Sources changed while building")
        (stage / "dist").mkdir()
    archive = stage / "dist" / f"Chromium-agent-{check.REVISION[:12]}-{platform.machine()}.zip"
    run(src, "ditto", "-c", "-k", "--sequesterRsrc", "--keepParent", APP, archive)
    if not dry_run:
        checksum(archive)
        (stage / "dist").rename(root / "dist")
    print(f"ZIP + SHA-256: {root / 'dist' / archive.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["preflight", "prepare", "build"])
    parser.add_argument("--workdir", required=True, type=Path, help="Checkout parent, containing src/")
    parser.add_argument("--dry-run", action="store_true", help="Print commands only, assume a clean checkout")
    args = parser.parse_args()
    root = args.workdir.expanduser().resolve()
    if args.dry_run:
        if args.action == "preflight":
            parser.error("preflight is already read-only")
        print(f"DRY RUN (no checks or changes) — {check.REVISION}")
        execute(args.action, root, "clean", root / "<temporary>", True)
        return

    for key in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_COUNT"):
        os.environ.pop(key, None)
    os.environ.update(DEPOT_TOOLS_UPDATE="0", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                      GIT_OPTIONAL_LOCKS="0", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    state = preflight(root, args.action)
    if args.action == "preflight":
        return
    root.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix=".agent-") as directory:
        stage = Path(directory)
        os.environ["GIT_CONFIG_GLOBAL"] = str(stage / "gitconfig")
        execute(args.action, root, state, stage, False)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError, zipfile.BadZipFile) as exc:
        sys.exit(f"Error: {exc}")
