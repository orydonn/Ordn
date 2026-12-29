"""Offline tests. Use only a temporary Git repository and miniature app bundle."""

from contextlib import ExitStack, redirect_stderr, redirect_stdout
import hashlib
import io
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "chromium"))
import build
import check

RUN = subprocess.run


class BuildTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(dir=HERE, prefix="build-fixture-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root / "src"
        self.stage = self.root / "stage"
        self.stage.mkdir()
        self.log = io.StringIO()
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(redirect_stdout(self.log))
        stack.enter_context(redirect_stderr(self.log))
        stack.enter_context(patch.dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1"))

    def test_test_names_match_real_patch(self):
        names = re.findall(r"^\+TEST_F\((\w+), (AgentChat\w+)\)", check.PATCH.read_text(), re.M)
        self.assertEqual({".".join(parts) for parts in names}, build.TESTS)
        self.assertEqual(len(check.manifest()), 8)

    def test_preflight_validates_ready_mac_and_rejects_mixed_tools(self):
        tools = self.root / "tools"
        (tools / ".git").mkdir(parents=True)
        for name in ("gclient", "gn", "autoninja"):
            (tools / name).touch(mode=0o755)
        (self.root / "Platforms/MacOSX.platform").mkdir(parents=True)
        (self.root / "System/Library/Frameworks").mkdir(parents=True)
        def output(*args):
            return str(self.root) if args[-1] in ("-p", "--show-sdk-path") else "mock version"
        with patch.object(build, "host", return_value="Mac"), patch.object(build, "output", output), \
             patch.object(shutil, "disk_usage", return_value=SimpleNamespace(free=200 * 1024**3)), \
             patch.dict(os.environ, PATH=str(tools)), patch.object(check, "git", side_effect=[build.DEPOT_REVISION, ""]):
            self.assertEqual(build.preflight(self.root / "new", "prepare"), "empty")
        with patch.object(shutil, "which", side_effect=["/one/gclient", "/two/gn", "/one/autoninja"]), \
             self.assertRaisesRegex(ValueError, "same depot_tools"):
            build.depot_tools()

    def test_dry_runs_are_inert(self):
        dest = self.root / "missing"
        with patch.object(subprocess, "run", side_effect=AssertionError("unexpected process")):
            for action in ("prepare", "build"):
                with patch.object(sys, "argv", ["build.py", action, "--workdir", str(dest), "--dry-run"]):
                    build.main()
        self.assertFalse(dest.exists())
        for part in ("src@" + check.REVISION, "git apply", "gn gen", "chrome unit_tests",
                     "--gtest_filter=" + build.SUITE, "--keepParent", "SHA-256"):
            self.assertIn(part, self.log.getvalue())

    def test_preflight_reports_multiple_blockers(self):
        with patch.object(shutil, "disk_usage", return_value=SimpleNamespace(free=1024)), \
             patch.object(shutil, "which", return_value=None), \
             patch.object(build, "output", side_effect=FileNotFoundError("missing")), \
             self.assertRaisesRegex(ValueError, "disk, Git, Xcode, macOS SDK, depot_tools, workspace"):
            build.preflight(self.root, "prepare")
        self.assertIn("requires a new or empty directory", self.log.getvalue())

    def test_repository_guards(self):
        (self.src / ".git").mkdir(parents=True)
        (self.root / ".gclient").touch()
        with patch.object(check, "git", return_value="0" * 40), self.assertRaisesRegex(ValueError, check.REVISION):
            build.source_state(self.root)
        for status in ("?? local\0", "M  chrome/staged.cc\0", " M chrome/partial.cc\0"):
            with patch.object(check, "git", side_effect=[check.REVISION, status]), \
                 self.assertRaisesRegex(ValueError, "Unexpected Git changes"):
                build.source_state(self.root)

    def test_reject_empty_skipped_failed_or_retried_tests(self):
        summary = self.stage / "results.json"
        runs = {name: [{"status": "SUCCESS"}] for name in build.TESTS}
        for invalid in ({}, [], [{"status": "SKIPPED"}], [{"status": "FAILURE"}], [{"status": "SUCCESS"}] * 2):
            data = {} if invalid == {} else {**runs, next(iter(runs)): invalid}
            summary.write_text(json.dumps({"per_iteration_data": [data]}))
            with self.assertRaises(ValueError):
                build.verify_tests(summary)

    def fixture(self):
        (self.root / ".gclient").touch()
        self.src.mkdir()
        check.git(self.src, "init", "-q")
        self.file = self.src / "chrome/test.cc"
        self.file.parent.mkdir()
        self.file.write_text("before\n")
        check.git(self.src, "add", "chrome/test.cc")
        self.file.write_text("after\n")
        fixture = self.root / "fixture.patch"
        fixture.write_text(check.git(self.src, "diff", "--full-index") + "\n")
        self.file.write_text("before\n")
        override = patch.object(check, "PATCH", fixture)
        override.start()
        self.addCleanup(override.stop)
        self.results = {name: [{"status": "SUCCESS"}] for name in build.TESTS}
        self.calls = []

    def repo_status(self, path, revision):
        # The fixture has no commits. Compare the working file with its initial index.
        self.assertEqual((path, revision), (self.src, check.REVISION))
        return {" M " + name for name in check.git(path, "diff", "--name-only").splitlines()}

    def simulate(self, args, **kwargs):
        command = str(args[0])
        self.calls.append(command)
        if command in ("git", "ditto"):
            return RUN(args, **kwargs)
        if command == str(build.OUT / "unit_tests"):
            self.assertIn("--test-launcher-retry-limit=0", args)
            summary = Path(args[-1].split("=", 1)[1])
            summary.write_text(json.dumps({"per_iteration_data": [self.results]}))
        elif command == "autoninja":
            self.assertEqual(self.file.read_text(), "after\n")
            exe = self.src / build.APP / build.EXE
            exe.parent.mkdir(parents=True)
            exe.write_bytes(b"fixture")
            exe.chmod(0o755)
        else:
            self.assertIn(command, ("gn", "gclient"))

    def test_sync_must_produce_pinned_checkout(self):
        with patch.object(subprocess, "run") as run, self.assertRaisesRegex(ValueError, "Missing"):
            build.execute("prepare", self.root, "empty", self.stage, False)
        self.assertEqual(run.call_args.args[0][-2:], ("--revision", "src@" + check.REVISION))
        self.assertIn("--nohooks", run.call_args.args[0])

    def test_failed_tests_leave_no_archive_and_retry_validates_patch(self):
        self.fixture()
        self.results = {}
        with patch.object(build, "verify_repo", self.repo_status), patch.object(subprocess, "run", self.simulate):
            with self.assertRaisesRegex(ValueError, "three AgentChat tests"):
                build.execute("build", self.root, "clean", self.stage, False)
            self.assertNotIn("ditto", self.calls)
            self.assertFalse((self.root / "dist").exists())
            self.assertEqual(build.source_state(self.root), "patched")
            self.file.write_text("other edits\n")
            with self.assertRaisesRegex(SystemExit, "Unexpected patched file"):
                build.source_state(self.root)

    @unittest.skipUnless(shutil.which("ditto"), "Requires macOS ditto")
    def test_real_git_apply_ditto_and_checksum(self):
        self.fixture()
        with patch.object(build, "verify_repo", self.repo_status), patch.object(subprocess, "run", self.simulate):
            state = build.source_state(self.root)
            self.assertEqual(state, "clean")
            build.execute("build", self.root, state, self.stage, False)
        archive, = (self.root / "dist").glob("*.zip")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        self.assertEqual(archive.with_suffix(".zip.sha256").read_text(), f"{digest}  {archive.name}\n")
        with zipfile.ZipFile(archive) as z:
            self.assertEqual(z.read("Chromium.app/Contents/MacOS/Chromium"), b"fixture")
        RUN(["shasum", "-a", "256", "-c", archive.name + ".sha256"], cwd=archive.parent, check=True,
            stdout=subprocess.PIPE)
        unpacked = self.root / "unpacked"
        RUN(["ditto", "-x", "-k", archive, unpacked], check=True)
        self.assertTrue(os.access(unpacked / "Chromium.app" / build.EXE, os.X_OK))


if __name__ == "__main__":
    unittest.main()
