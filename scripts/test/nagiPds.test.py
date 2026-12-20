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
import unverified_cleanup as cleanup  # noqa: E402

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


BOT_DID = "did:plc:qcwhrvzx6wmi5hz775uyi6fh"
ADMIN_DID = "did:plc:" + "z" * 24
TESTER_DID = "did:plc:" + "y" * 24


def did(n):
    return "did:plc:" + f"{n:024d}".translate(str.maketrans("0123456789", "abcdefghij"))


def account(n, age=timedelta(hours=30), **fields):
    return cleanup.Account(did=did(n), handle=f"spam{n}.pds.nagi.nexus", created_at=NOW - age, **fields)


class FakeAdmin:
    def __init__(self, test, fail=None):
        self.test, self.fail = test, fail

    def __call__(self, url, identifier, password):
        self.test.logins.append((identifier, password))
        if self.fail == "login":
            raise cleanup.AdminError("com.atproto.server.createSession: HTTP 401 AuthFactorTokenRequired")
        return self

    def delete(self, target):
        if self.fail == "delete":
            raise cleanup.AdminError("com.atproto.admin.deleteAccount: HTTP 403 AdminRequired")
        if self.fail == "timeout":
            raise TimeoutError()
        self.test.deleted.append(target)
        self.test.db.pop(target, None)

    def close(self):
        self.test.closed += 1


class CleanupTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.state = Path(directory.name) / "state" / "cleanup.json"
        self.sent, self.deleted, self.logins, self.closed = [], [], [], 0
        self.db = {}

    def put(self, *accounts):
        for item in accounts:
            self.db[item.did] = item

    def env(self, **extra):
        return {"NAGI_PDS_CLEANUP_STATE": str(self.state), "NAGI_PDS_DISCORD_WEBHOOK_URL": "https://hook.test/secret",
                "NAGI_PDS_CLEANUP_DELETE": "true", "NAGI_PDS_CLEANUP_KEEP_DIDS": f"{ADMIN_DID} {TESTER_DID}",
                "NAGI_PDS_CLEANUP_ADMIN_IDENTIFIER": ADMIN_DID, "NAGI_PDS_CLEANUP_ADMIN_PASSWORD": "pw-secret",
                **extra}

    def run_cleanup(self, now=NOW, env=None, admin=None, notifier=None, rechecker=None, mode="auto",
                    reader=None):
        def default_reader(_container):
            # 本物の SQL と同じく、未認証だけを返す。
            return sorted((a for a in self.db.values() if not a.verified), key=lambda a: (a.created_at, a.did))

        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = cleanup.run(
                env if env is not None else self.env(), now,
                reader=reader or default_reader,
                rechecker=rechecker or (lambda _container, target: self.db.get(target)),
                admin_factory=admin or FakeAdmin(self),
                notifier=notifier or (lambda _hook, message: self.sent.append(message)), mode=mode)
        self.output = output.getvalue()
        return code

    def saved(self):
        return json.loads(self.state.read_text())

    def test_verified_accounts_are_never_deleted(self):
        for channel in ("email_verified", "discord_verified", "telegram_verified", "signal_verified"):
            with self.subTest(channel):
                verified = account(1, age=timedelta(days=30), **{channel: True})
                self.assertEqual(cleanup.skip_reason(verified, cleanup.Config.from_env(self.env()), NOW),
                                 "認証済み")
                self.db = {verified.did: verified}
                # 読み取りが誤って返しても、判定で落とす。
                self.assertEqual(self.run_cleanup(reader=lambda _c: [verified]), 0)
                self.assertEqual(self.deleted, [])

    def test_grace_period_boundary(self):
        exact, over = account(1, age=timedelta(hours=24)), account(2, age=timedelta(hours=24, seconds=1))
        self.put(exact, over)
        self.run_cleanup()
        self.assertEqual(self.deleted, [over.did], self.output)
        self.run_cleanup(NOW + timedelta(seconds=1))
        self.assertEqual(self.deleted, [over.did, exact.did])

    def test_grace_hours_come_from_env(self):
        self.put(account(1, age=timedelta(hours=3)))
        self.run_cleanup(env=self.env(NAGI_PDS_CLEANUP_GRACE_HOURS="48"))
        self.run_cleanup(env=self.env(NAGI_PDS_CLEANUP_GRACE_HOURS="2"))
        self.assertEqual(self.deleted, [did(1)])

    def test_admins_keep_list_and_bot_are_never_deleted(self):
        self.put(cleanup.Account(did=ADMIN_DID, handle="admin", created_at=NOW - timedelta(days=9), is_admin=True),
                 cleanup.Account(did=TESTER_DID, handle="tester", created_at=NOW - timedelta(days=9)),
                 cleanup.Account(did=BOT_DID, handle="bot", created_at=NOW - timedelta(days=9)),
                 account(3, is_admin=True), account(4, deactivated=True), account(5, takendown=True),
                 account(6, migrated=True), account(7, delegated=True))
        self.assertEqual(self.run_cleanup(), 0)
        self.assertEqual(self.deleted, [])
        self.assertEqual(self.logins, [])

    def test_bot_is_kept_even_without_keep_list_entry(self):
        self.put(cleanup.Account(did=BOT_DID, handle="bot", created_at=NOW - timedelta(days=9)))
        self.run_cleanup(env=self.env(NAGI_PDS_CLEANUP_KEEP_DIDS=ADMIN_DID))
        self.assertEqual(self.deleted, [])

    def test_recheck_right_before_deleting(self):
        first, second, third = account(1), account(2), account(3)
        self.put(first, second, third)
        changed = {first.did: account(1, email_verified=True), second.did: account(2, is_admin=True), third.did: None}
        self.run_cleanup(rechecker=lambda _c, target: changed[target])
        self.assertEqual(self.deleted, [])
        self.assertEqual(self.sent, [])

    def test_recheck_with_new_keep_list_entry(self):
        self.put(account(1))
        env = self.env(NAGI_PDS_CLEANUP_KEEP_DIDS=f"{ADMIN_DID} {did(1)}")
        self.run_cleanup(env=env)
        self.assertEqual(self.deleted, [])

    def test_limit_per_run_carries_over_to_the_next_run(self):
        self.put(*(account(n, age=timedelta(hours=30 + n)) for n in range(7)))
        self.run_cleanup()
        self.assertEqual(len(self.deleted), 5)
        # 古いものから消す
        self.assertEqual(self.deleted, [did(n) for n in range(6, 1, -1)])
        self.run_cleanup(NOW + timedelta(minutes=10))
        self.assertEqual(sorted(self.deleted), sorted(did(n) for n in range(7)))
        self.run_cleanup(NOW + timedelta(minutes=20), env=self.env(NAGI_PDS_CLEANUP_MAX_PER_RUN="1"))
        self.assertEqual(len(self.deleted), 7)

    def test_long_lists_are_split_into_short_messages(self):
        handle = "x" * 200 + ".pds.nagi.nexus"
        for n in range(12):
            self.db[did(n)] = cleanup.Account(did=did(n), handle=handle, created_at=NOW - timedelta(hours=30 + n))
        self.run_cleanup(env=self.env(NAGI_PDS_CLEANUP_MAX_PER_RUN="12", NAGI_PDS_CLEANUP_DELETE="false"))
        self.assertEqual(len(self.sent), 3)
        self.assertTrue(all(len(m) < 1900 for m in self.sent))
        self.assertEqual(len(self.saved()["planned"]), 12)
        self.sent.clear()
        self.run_cleanup(NOW + timedelta(minutes=10), env=self.env(NAGI_PDS_CLEANUP_MAX_PER_RUN="12"))
        self.assertEqual(len(self.deleted), 12)
        self.assertEqual(len(self.sent), 3)
        self.assertTrue(all(len(m) < 1900 for m in self.sent))
        self.assertEqual(sum(did(n) in "".join(self.sent) for n in range(12)), 12)

    def test_custom_limit(self):
        self.put(*(account(n) for n in range(3)))
        self.run_cleanup(env=self.env(NAGI_PDS_CLEANUP_MAX_PER_RUN="2"))
        self.assertEqual(len(self.deleted), 2)

    def test_deleted_record_survives_failed_notification_and_is_sent_once(self):
        self.put(account(1))

        def broken(hook, _message):
            raise OSError(hook)

        self.assertEqual(self.run_cleanup(notifier=broken), 1)
        self.assertNotIn("secret", self.output)
        self.assertEqual(self.deleted, [did(1)])
        self.assertEqual(self.saved()["deleted"][did(1)]["notified"], False)
        self.run_cleanup(NOW + timedelta(minutes=10))
        self.run_cleanup(NOW + timedelta(minutes=20))
        self.assertEqual(self.deleted, [did(1)])
        self.assertEqual(len(self.sent), 1)
        self.assertIn(did(1), self.sent[0])
        self.assertIn("spam1.pds.nagi.nexus", self.sent[0])
        self.assertIn("JST", self.sent[0])

    def test_deletion_is_recorded_before_notifying(self):
        self.put(account(1))

        def check_state(_hook, message):
            self.assertIn(did(1), self.saved()["deleted"])
            self.sent.append(message)

        self.run_cleanup(notifier=check_state)
        self.assertEqual(len(self.sent), 1)

    def test_dry_run_deletes_nothing(self):
        self.put(account(1))
        self.assertEqual(self.run_cleanup(mode="dry-run"), 0)
        self.assertEqual((self.deleted, self.logins), ([], []))
        self.assertEqual(len(self.sent), 1)
        self.assertIn("まだ消していません", self.sent[0])

    def test_default_without_enabling_deletes_nothing(self):
        self.put(account(1))
        for value in (None, "", "false", "FALSE"):
            with self.subTest(value):
                env = self.env()
                if value is None:
                    del env["NAGI_PDS_CLEANUP_DELETE"]
                else:
                    env["NAGI_PDS_CLEANUP_DELETE"] = value
                self.assertEqual(self.run_cleanup(env=env), 0)
                self.assertEqual((self.deleted, self.logins), ([], []))

    def test_dry_run_notice_is_sent_once_per_account_and_respects_the_limit(self):
        self.put(*(account(n, age=timedelta(hours=30 + n)) for n in range(7)))
        env = self.env(NAGI_PDS_CLEANUP_DELETE="false")
        self.run_cleanup(env=env)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(sum(did(n) in self.sent[0] for n in range(7)), 5)
        self.assertIn("ほか 2 件", self.sent[0])
        self.run_cleanup(NOW + timedelta(minutes=10), env=env)
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(sum(did(n) in self.sent[1] for n in range(7)), 2)
        self.run_cleanup(NOW + timedelta(minutes=20), env=env)
        self.run_cleanup(NOW + timedelta(hours=7), env=env)
        self.assertEqual(len(self.sent), 2)
        self.assertEqual(self.deleted, [])

    def test_dry_run_notice_is_retried_after_failure(self):
        self.put(account(1))
        env = self.env(NAGI_PDS_CLEANUP_DELETE="false")
        self.assertEqual(self.run_cleanup(env=env, notifier=lambda *_: (_ for _ in ()).throw(OSError())), 1)
        self.run_cleanup(NOW + timedelta(minutes=10), env=env)
        self.assertEqual(len(self.sent), 1)

    def test_planned_notice_is_forgotten_once_verified(self):
        self.put(account(1))
        env = self.env(NAGI_PDS_CLEANUP_DELETE="false")
        self.run_cleanup(env=env)
        self.put(account(1, email_verified=True))
        self.run_cleanup(NOW + timedelta(minutes=10), env=env)
        self.assertEqual(self.saved()["planned"], {})

    def test_delete_is_refused_when_a_safeguard_is_missing(self):
        self.put(account(1))
        for name in ("NAGI_PDS_CLEANUP_KEEP_DIDS", "NAGI_PDS_CLEANUP_ADMIN_IDENTIFIER",
                     "NAGI_PDS_CLEANUP_ADMIN_PASSWORD"):
            with self.subTest(name):
                self.sent.clear()
                self.state.unlink(missing_ok=True)
                self.assertEqual(self.run_cleanup(env=self.env(**{name: ""})), 1)
                self.assertEqual((self.deleted, self.logins), ([], []))
                self.assertIn(name, self.sent[0])
                self.assertNotIn("pw-secret", self.output + self.sent[0])
        self.assertEqual(self.run_cleanup(env=self.env(NAGI_PDS_DISCORD_WEBHOOK_URL="")), 1)
        self.assertEqual((self.deleted, self.logins), ([], []))

    def test_bad_settings_stop_everything(self):
        self.put(account(1))
        for extra in ({"NAGI_PDS_CLEANUP_DELETE": "yes"}, {"NAGI_PDS_CLEANUP_KEEP_DIDS": "bot.pds.nagi.nexus"},
                      {"NAGI_PDS_CLEANUP_MAX_PER_RUN": "0"}, {"NAGI_PDS_CLEANUP_MAX_PER_RUN": "21"},
                      {"NAGI_PDS_CLEANUP_GRACE_HOURS": "0"}, {"NAGI_PDS_CLEANUP_GRACE_HOURS": "x"}):
            with self.subTest(extra):
                self.assertEqual(self.run_cleanup(env=self.env(**extra)), 1)
                self.assertEqual((self.deleted, self.sent), ([], []))

    def test_login_failure_stops_without_deleting_and_is_not_repeated(self):
        self.put(account(1))
        admin = FakeAdmin(self, fail="login")
        self.assertEqual(self.run_cleanup(admin=admin), 1)
        self.assertEqual(self.deleted, [])
        self.assertIn("AuthFactorTokenRequired", self.sent[0])
        self.assertNotIn("pw-secret", self.output + self.sent[0])
        # メールの 2FA だと試すたびにメールが出るので、6時間はログインを試さない。
        self.assertEqual(self.run_cleanup(NOW + timedelta(minutes=10), admin=admin), 1)
        self.assertEqual((len(self.logins), len(self.sent)), (1, 1))
        self.run_cleanup(NOW + timedelta(hours=6), admin=admin)
        self.assertEqual((len(self.logins), len(self.sent)), (2, 2))
        # 直れば消す
        self.run_cleanup(NOW + timedelta(hours=12, minutes=1))
        self.assertEqual(self.deleted, [did(1)])
        self.assertNotIn("session_failed_at", self.saved())

    def test_refused_delete_stops_the_run(self):
        self.put(account(1), account(2))
        admin = FakeAdmin(self, fail="delete")
        self.assertEqual(self.run_cleanup(admin=admin), 1)
        self.assertEqual(self.deleted, [])
        self.assertEqual(self.saved()["deleted"], {})
        self.assertEqual(self.closed, 1)

    def test_missing_response_is_checked_against_the_database(self):
        self.put(account(1), account(2))
        admin = FakeAdmin(self, fail="timeout")
        # 応答は無いが消えていなかった：止める
        self.assertEqual(self.run_cleanup(admin=admin), 1)
        self.assertEqual(self.saved()["deleted"], {})
        # 応答は無いが消えていた：消した記録として知らせる
        self.sent.clear()

        class Gone(FakeAdmin):
            def delete(inner, target):
                self.db.pop(target)
                raise TimeoutError()

        self.run_cleanup(NOW + timedelta(hours=6, minutes=1), admin=Gone(self))
        self.assertEqual(set(self.saved()["deleted"]), {did(1), did(2)})
        self.assertTrue(any("応答が無かった" in m for m in self.sent))

    def test_unreadable_database_changes_nothing(self):
        self.assertEqual(self.run_cleanup(reader=lambda _c: (_ for _ in ()).throw(
            subprocess.CalledProcessError(1, "psql", "postgres://tranquil:password@db"))), 1)
        self.assertNotIn("password", self.output)
        self.assertFalse(self.state.exists())

    def test_print_only_changes_nothing(self):
        self.put(account(1), account(2, email_verified=True), account(3, age=timedelta(hours=1)))
        self.assertEqual(self.run_cleanup(mode="print"), 0)
        self.assertEqual((self.deleted, self.sent, self.logins), ([], [], []))
        self.assertFalse(self.state.exists())
        self.assertIn(did(1), self.output)
        self.assertNotIn("pw-secret", self.output)

    def test_broken_state_file_does_not_cause_duplicate_deletes(self):
        self.put(account(1))
        self.state.parent.mkdir(parents=True)
        self.state.write_text("{")
        self.assertEqual(self.run_cleanup(), 0)
        self.assertEqual(self.deleted, [did(1)])

    def test_queries_are_read_only_and_do_not_read_email_addresses(self):
        for sql in (cleanup.CANDIDATES_SQL, cleanup.ACCOUNT_SQL):
            self.assertIn("begin read only;", sql)
            self.assertNotRegex(sql, r"\bemail\b")
            self.assertNotRegex(sql, r"\b(recipient|password\w*|phone|insert|update|delete)\b")
            self.assertNotRegex(sql.replace("u.email_verified", ""), r"email")
        self.assertIn(":'did'", cleanup.ACCOUNT_SQL)

    def test_new_verification_channel_stops_everything(self):
        cleanup.check_verified_columns(list(cleanup.VERIFIED_COLUMNS))
        for columns in (["email_verified", "discord_verified", "telegram_verified"],
                        [*cleanup.VERIFIED_COLUMNS, "matrix_verified"]):
            with self.subTest(columns):
                with self.assertRaises(cleanup.SchemaChanged):
                    cleanup.check_verified_columns(columns)
        self.put(account(1))

        def changed(_container):
            cleanup.check_verified_columns([*cleanup.VERIFIED_COLUMNS, "matrix_verified"])

        self.assertEqual(self.run_cleanup(reader=changed), 1)
        self.assertEqual((self.deleted, self.logins), ([], []))
        self.assertIn("matrix_verified", self.sent[0])
        self.run_cleanup(NOW + timedelta(minutes=10), reader=changed)
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.run_cleanup(reader=changed, mode="print"), 1)

    def test_account_reader_rejects_values_that_are_not_dids(self):
        with self.assertRaises(ValueError):
            cleanup.read_account("db", "did:plc:x'; drop table users; --")

    def test_bad_rows_are_rejected(self):
        row = {"did": did(1), "handle": "h", "created": 0, **dict.fromkeys(cleanup.BOOL_FIELDS, False)}
        cleanup.Account.from_row(row)
        with self.assertRaises(ValueError):
            cleanup.Account.from_row({**row, "email_verified": None})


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
