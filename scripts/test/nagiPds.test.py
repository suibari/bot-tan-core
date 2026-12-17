from datetime import datetime, timedelta, timezone
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "scripts/nagi-pds"))
import signup_watch as watch  # noqa: E402

NOW = datetime(2026, 12, 17, 3, 0, tzinfo=timezone.utc)  # 日本時間 12:00
QUIET = dict.fromkeys(watch.KEYS, 0)


class WatchTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "state.json"
        # 1日の集計は送信済みにして、しきい値の通知だけを見る。
        self.write_state({"summary_date": "2026-12-17"})
        self.sent = []

    def write_state(self, state):
        self.state.write_text(json.dumps(state))

    def run_watch(self, stats=None, now=NOW, invite=False, notifier=None, env=None, **kwargs):
        def reader(_container):
            if isinstance(stats, Exception):
                raise stats
            return {**QUIET, **(stats or {})}

        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = watch.run(
                {"NAGI_PDS_WATCH_STATE": str(self.state), "NAGI_PDS_DISCORD_WEBHOOK_URL": "https://hook.test/secret",
                 **(env or {})},
                now, stats_reader=reader, invite_reader=lambda _url: invite,
                notifier=notifier or (lambda _hook, message: self.sent.append(message)), **kwargs)
        self.output = output.getvalue()
        return code

    def test_limits_alert_at_the_exact_value(self):
        limits = watch.Limits()
        cases = {"new_1h": 10, "new_24h": 30, "mail_24h": 80, "mail_failed_24h": 3,
                 "mail_stuck": 1, "blob_bytes_24h": 5 * watch.GIB}
        for key, value in cases.items():
            with self.subTest(key):
                self.assertEqual(watch.find_alerts({**QUIET, key: value - 1}, limits), {})
                self.assertEqual(len(watch.find_alerts({**QUIET, key: value}, limits)), 1)

    def test_same_alert_is_repeated_only_after_remind_hours(self):
        self.run_watch({"new_1h": 10})
        self.run_watch({"new_1h": 12}, NOW + timedelta(minutes=10))
        self.assertEqual(len(self.sent), 1)
        self.assertIn("registration.sh close", self.sent[0])
        self.run_watch({"new_1h": 12}, NOW + timedelta(hours=6))
        self.assertEqual(len(self.sent), 2)

    def test_alert_again_after_recovery_and_for_another_limit(self):
        self.run_watch({"new_1h": 10})
        self.run_watch({"new_1h": 10, "new_24h": 30}, NOW + timedelta(minutes=10))
        self.assertEqual(len(self.sent), 2)
        self.run_watch({}, NOW + timedelta(minutes=20))
        self.run_watch({"new_1h": 10}, NOW + timedelta(minutes=30))
        self.assertEqual(len(self.sent), 3)

    def test_close_command_is_not_suggested_when_already_invite_only(self):
        self.run_watch({"new_1h": 10}, invite=True)
        self.assertNotIn("registration.sh close", self.sent[0])

    def test_failed_notification_is_retried(self):
        def broken(hook, _message):
            raise OSError(hook)

        self.assertEqual(self.run_watch({"new_1h": 10}, notifier=broken), 1)
        self.assertNotIn("secret", self.output)
        self.assertEqual(self.run_watch({"new_1h": 10}, NOW + timedelta(minutes=10)), 0)
        self.assertEqual(len(self.sent), 1)

    def test_missing_webhook_fails_only_when_there_is_something_to_send(self):
        env = {"NAGI_PDS_DISCORD_WEBHOOK_URL": ""}
        self.assertEqual(self.run_watch({}, env=env), 0)
        self.assertEqual(self.run_watch({"new_1h": 10}, env=env), 1)
        self.assertEqual(json.loads(self.state.read_text())["alerted"], {})

    def test_unreadable_database_alerts_on_the_second_run(self):
        error = RuntimeError("postgres://tranquil:password@db")
        self.run_watch(error)
        self.assertEqual(self.sent, [])
        self.run_watch(error, NOW + timedelta(minutes=10))
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("password", self.output + self.sent[0])
        self.run_watch({}, NOW + timedelta(minutes=20))
        self.run_watch(error, NOW + timedelta(minutes=30))
        self.assertEqual(len(self.sent), 1)

    def test_read_failure_does_not_forget_sent_alerts(self):
        self.run_watch({"new_24h": 30})
        self.run_watch(RuntimeError(), NOW + timedelta(minutes=10))
        self.run_watch({"new_24h": 30}, NOW + timedelta(minutes=20))
        self.assertEqual(len(self.sent), 1)

    def test_summary_is_sent_once_a_day_after_nine_jst(self):
        self.write_state({"summary_date": "2026-12-16"})
        self.run_watch({}, datetime(2026, 12, 16, 23, 59, tzinfo=timezone.utc))  # 8:59
        self.assertEqual(self.sent, [])
        self.run_watch({}, datetime(2026, 12, 17, 0, 0, tzinfo=timezone.utc))  # 9:00
        self.run_watch({}, datetime(2026, 12, 17, 0, 10, tzinfo=timezone.utc))
        self.assertEqual(len(self.sent), 1)

    def test_print_only_neither_sends_nor_saves(self):
        before = self.state.read_text()
        self.assertEqual(self.run_watch({"new_1h": 10}, print_only=True), 0)
        self.assertEqual((self.sent, self.state.read_text()), ([], before))

    def test_broken_state_file_does_not_stop_the_watch(self):
        self.state.write_text("{")
        self.assertEqual(self.run_watch({"new_1h": 10}), 0)
        self.assertEqual(len(self.sent), 2)

    def test_limits_come_from_env_and_bad_values_are_rejected(self):
        limits = watch.Limits.from_env({"NAGI_PDS_WATCH_NEW_1H": "3", "NAGI_PDS_WATCH_NEW_24H": ""})
        self.assertEqual((limits.new_1h, limits.new_24h), (3, 30))
        for env in ({"NAGI_PDS_WATCH_NEW_1H": "0"}, {"NAGI_PDS_WATCH_SUMMARY_HOUR": "24"}):
            with self.assertRaises(ValueError):
                watch.Limits.from_env(env)

    def test_query_is_read_only_and_does_not_read_identities(self):
        self.assertIn("begin read only;", watch.SQL)
        for column in ("handle", "did", "recipient", "body"):
            self.assertNotRegex(watch.SQL, rf"\b{column}\b")


STUB = '''#!/usr/bin/env python3
import json, os, pathlib, re, sys
name, args = pathlib.Path(sys.argv[0]).name, sys.argv[1:]
with open(os.environ["CALL_LOG"], "a") as log: log.write(json.dumps([name, *args]) + "\\n")
root = pathlib.Path(os.environ["NAGI_PDS_DIR"])
live = root / "live"
if name == "curl":
    if not live.exists(): sys.exit(7)
    print(json.dumps({**json.loads(os.environ["SERVER"]), "inviteCodeRequired": live.read_text() == "true"}))
elif name == "systemctl":
    sys.exit(int(os.environ["TIMER"]))
elif args[0] == "inspect":
    print(os.environ["CONTAINER_ENV"])
elif "ps" in args:
    print("app-id")
elif "restart" in args:
    value = re.search(r"^invite_code_required = (\\w+)$", (root / "config.toml").read_text(), re.M)[1]
    if value == os.environ["BROKEN"]: live.unlink(missing_ok=True)
    else: live.write_text(value)
'''

SERVER = {"version": "0.10.0", "channelVerificationRequired": True, "contact": {"email": "c@example.com"},
          "links": {"privacyPolicy": "https://example.com/p", "termsOfService": "https://example.com/t"}}
MAIL = "\n".join(f"{k}=x" for k in ("MAIL_FROM_ADDRESS", "MAIL_SMARTHOST_HOST",
                                     "MAIL_SMARTHOST_USERNAME", "MAIL_SMARTHOST_PASSWORD"))
CONFIG = '[server]\nhostname = "pds.nagi.nexus"\ninvite_code_required = true\ntrusted_proxy_count = 1\n'


class RegistrationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "bin").mkdir()
        for name in ("docker", "curl", "systemctl"):
            path = self.root / "bin" / name
            path.write_text(STUB)
            path.chmod(0o755)
        (self.root / "config.toml").write_text(CONFIG)
        (self.root / "compose.yml").write_text("services: {}\n")
        (self.root / ".env").write_text("DB_PASSWORD=x\n")
        (self.root / "live").write_text("true")
        (self.root / "calls").touch()

    def run_script(self, *args, server=SERVER, mail=MAIL, timer=0, broken=""):
        return subprocess.run(
            [shutil.which("bash"), str(ROOT / "scripts/nagi-pds/registration.sh"), *args],
            text=True, capture_output=True,
            env={**os.environ, "PATH": f"{self.root}/bin:{os.environ['PATH']}", "NAGI_PDS_DIR": str(self.root),
                 "NAGI_PDS_WAIT_SECONDS": "1", "CALL_LOG": str(self.root / "calls"), "SERVER": json.dumps(server),
                 "CONTAINER_ENV": mail, "TIMER": str(timer), "BROKEN": broken})

    def restarts(self):
        return sum("restart" in line for line in (self.root / "calls").read_text().splitlines())

    def assert_unchanged(self):
        self.assertEqual((self.root / "config.toml").read_text(), CONFIG)
        self.assertEqual(self.restarts(), 0)

    def test_open_without_apply_changes_nothing(self):
        result = self.run_script("open")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_unchanged()

    def test_open_then_close_changes_only_the_invite_line_in_place(self):
        config = self.root / "config.toml"
        inode = config.stat().st_ino
        result = self.run_script("open", "--apply")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config.read_text(), CONFIG.replace("required = true", "required = false"))
        result = self.run_script("close")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(config.read_text(), CONFIG)
        self.assertEqual(config.stat().st_ino, inode)
        self.assertEqual(self.restarts(), 2)

    def test_open_is_refused_when_a_prerequisite_is_missing(self):
        cases = {
            "SSRF": {"server": {**SERVER, "version": "0.9.1"}},
            "認証ゲート": {"server": {**SERVER, "channelVerificationRequired": False}},
            "プライバシーポリシー": {"server": {**SERVER, "links": {}}},
            "問い合わせ先": {"server": {**SERVER, "contact": {}}},
            "MAIL_SMARTHOST_PASSWORD": {"mail": MAIL.replace("PASSWORD=x", "PASSWORD=")},
            "見張り": {"timer": 3},
        }
        for text, kwargs in cases.items():
            with self.subTest(text):
                result = self.run_script("open", "--apply", **kwargs)
                self.assertEqual(result.returncode, 1)
                self.assertIn(text, result.stderr)
                self.assert_unchanged()

    def test_newer_versions_are_accepted(self):
        for version in ("0.10.1", "0.11.0", "1.0.0"):
            self.assertEqual(self.run_script("open", server={**SERVER, "version": version}).returncode, 0)

    def test_close_works_without_any_prerequisite(self):
        (self.root / "config.toml").write_text(CONFIG.replace("required = true", "required = false"))
        (self.root / "live").write_text("false")
        result = self.run_script("close", server={"version": "0.9.1"}, mail="", timer=3)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "config.toml").read_text(), CONFIG)

    def test_failed_open_goes_back_to_invite_only(self):
        result = self.run_script("open", "--apply", broken="false")
        self.assertEqual(result.returncode, 1)
        self.assertEqual((self.root / "config.toml").read_text(), CONFIG)
        self.assertEqual((self.root / "live").read_text(), "true")

    def test_failed_close_never_reopens(self):
        (self.root / "config.toml").write_text(CONFIG.replace("required = true", "required = false"))
        result = self.run_script("close", broken="true")
        self.assertEqual(result.returncode, 1)
        self.assertEqual((self.root / "config.toml").read_text(), CONFIG)

    def test_environment_override_is_refused(self):
        (self.root / ".env").write_text("INVITE_CODE_REQUIRED=false\n")
        result = self.run_script("close")
        self.assertEqual(result.returncode, 1)
        self.assertIn("上書き", result.stderr)
        self.assert_unchanged()

    def test_unknown_arguments_change_nothing(self):
        for args in ((), ("toggle",), ("open", "--force"), ("close", "--apply")):
            with self.subTest(args):
                self.assertNotEqual(self.run_script(*args).returncode, 0)
                self.assert_unchanged()


if __name__ == "__main__":
    unittest.main()
