"""scripts/github-webhook/webhook_server.py（#347）。

ASGI アプリを直接呼ぶので uvicorn は要らない。実行はスタブか一時ディレクトリの script で、
本番の deploy.sh・git pull・systemctl・Discord は呼ばない。

WEBHOOK_SERVER_PATH で別の版（修正前のファイルなど）を読み込める。ProductionCompatibilityTests は
旧版とも共通の引数（queue_factory / secret）だけを使うので、旧版で落ちることを確かめられる。
"""

import asyncio
import hashlib
import hmac
import importlib.util
import json
import logging
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from urllib.parse import urlencode

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
SERVER_PATH = os.environ.get("WEBHOOK_SERVER_PATH", str(ROOT / "scripts/github-webhook/webhook_server.py"))

# 本番の deploy.env 相当（webhook の秘密なし）で読み込む。
for name in ("GITHUB_WEBHOOK_SECRET", "GITHUB_WEBHOOK_PATH", "GITHUB_WEBHOOK_REQUIRE_SIGNATURE",
             "GITHUB_WEBHOOK_REPOSITORY", "GITHUB_WEBHOOK_OWNER", "DEPLOY_SCRIPT", "DEPLOY_PROJECT_ROOT",
             "DEPLOY_TIMEOUT_SEC", "FEED_TIMEOUT_SEC", "DEPLOY_BRANCH_REF"):
    os.environ.pop(name, None)
spec = importlib.util.spec_from_file_location("webhook_server", SERVER_PATH)
server = importlib.util.module_from_spec(spec)
sys.modules["webhook_server"] = server  # uvicorn の import と同じく登録する（dataclass が参照する）
spec.loader.exec_module(server)
server.log.setLevel("CRITICAL")

SECRET = "test-secret-value-0123"
BOT = "suibari/bot-tan-core"
LIKESBACK = "suibari/bsky_feed_LikesBack"
LIKETRACER = "suibari/bsky_feed_LikeTracer"

# それまでの本番（/opt/github-webhook/webhook_server.py）と同一のコマンド。
PRODUCTION_COMMANDS = {
    "bot-tan-core": [
        ("/bin/bash", "/home/suibari/work/bsky-affirmative-bot/scripts/deploy.sh"),
    ],
    "bsky_feed_LikesBack": [
        ("git", "-C", "/home/suibari/work/bsky_feed_LikesBack", "pull", "origin", "main"),
        ("sudo", "systemctl", "restart", "bsky-feed-likesback.service"),
    ],
    "bsky_feed_LikeTracer": [
        ("git", "-C", "/home/suibari/work/bsky_feed_LikeTracer", "pull", "origin", "main"),
        ("sudo", "systemctl", "restart", "bsky-feed-liketracer.service"),
    ],
}


def payload_for(full_name=BOT, ref="refs/heads/main", name=None):
    repository = {}
    if full_name is not None:
        repository["full_name"] = full_name
        repository["name"] = full_name.split("/")[-1]
    if name is not None:
        repository["name"] = name
    return {"ref": ref, "after": "a" * 40, "repository": repository}


def sign(body, secret=SECRET):
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def call(app, method="POST", path="/webhook", body=b"", headers=None):
    async def run():
        messages = [{"type": "http.request", "body": body, "more_body": False}]
        sent = []

        async def receive():
            return messages.pop(0) if messages else {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        scope = {"type": "http", "method": method, "path": path,
                 "headers": [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]}
        await app(scope, receive, send)
        return sent[0]["status"], json.loads(sent[1]["body"])

    return asyncio.run(run())


def push(app, payload=None, event="push", secret=SECRET, content_type="application/json",
         path="/webhook", signed=True):
    payload = payload_for() if payload is None else payload
    if content_type.startswith("application/x-www-form-urlencoded"):
        body = urlencode({"payload": json.dumps(payload)}).encode()
    else:
        body = json.dumps(payload).encode()
    headers = {"X-GitHub-Event": event, "Content-Type": content_type, "X-GitHub-Delivery": "test"}
    if signed:
        headers["X-Hub-Signature-256"] = sign(body, secret)
    return call(app, path=path, body=body, headers=headers)


class RecordingQueue:
    """キューの代わり。積まれた依頼を記録するだけで、何も実行しない。"""

    def __init__(self):
        self.requests = []

    def request(self, *args):
        self.requests.append(args)
        return "queued"

    def status(self):
        return {}


class Runner:
    """1件の実行の代わり。release されるまで止まり、同時実行数と実行順を数える。"""

    def __init__(self, block=False, fail_first=None):
        self.gate = threading.Event()
        if not block:
            self.gate.set()
        self.started = threading.Event()
        self.lock = threading.Lock()
        self.calls = []
        self.active = 0
        self.max_active = 0
        self.fail_first = fail_first

    def __call__(self, key):
        with self.lock:
            self.calls.append(key)
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            run = len(self.calls)
        self.started.set()
        try:
            self.gate.wait(10)
            if self.fail_first is True and run == 1:
                raise RuntimeError("deploy failed")
            return 1 if run == 1 and self.fail_first is None else 0
        finally:
            with self.lock:
                self.active -= 1


class ProductionCompatibilityTests(unittest.TestCase):
    """それまでの本番（秘密なし・POST /webhook・3リポジトリ）のまま置き換えても壊れないこと。"""

    def setUp(self):
        self.queue = RecordingQueue()
        self.app = server.create_app(lambda: self.queue, secret="")

    def queued(self):
        return [args[0] if args else None for args in self.queue.requests]

    def test_unsigned_push_is_accepted_without_a_secret(self):
        for full_name in (BOT, LIKESBACK, LIKETRACER):
            with self.subTest(full_name=full_name):
                status, _ = push(self.app, payload_for(full_name), signed=False)
                self.assertEqual(status, 202)

    def test_each_repository_is_routed_to_its_own_job(self):
        for full_name in (BOT, LIKESBACK, LIKETRACER):
            push(self.app, payload_for(full_name), signed=False)
        self.assertEqual(self.queued(), ["bot-tan-core", "bsky_feed_LikesBack", "bsky_feed_LikeTracer"])

    def test_payload_with_only_name_is_routed_like_before(self):
        push(self.app, payload_for(None, name="bsky_feed_LikesBack"), signed=False)
        self.assertEqual(self.queued(), ["bsky_feed_LikesBack"])

    def test_unknown_repository_does_not_deploy(self):
        for payload in (payload_for("suibari/nagi_client"), payload_for(None, name="something"),
                        {"ref": "refs/heads/main"}):
            with self.subTest(payload=payload):
                status, body = push(self.app, payload, signed=False)
                self.assertEqual((status, body["status"]), (200, "ignored"))
        self.assertEqual(self.queue.requests, [])

    def test_signed_push_from_unknown_repository_or_owner_does_not_deploy(self):
        """署名が正しくても、知らないリポジトリやほかの owner の main push で bot-tan-core を回さない。"""
        app = server.create_app(lambda: self.queue, secret=SECRET)
        for full_name in ("suibari/nagi_client", "someone/bot-tan-core", "someone/else"):
            with self.subTest(full_name=full_name):
                status, body = push(app, payload_for(full_name))
                self.assertEqual((status, body.get("status")), (200, "ignored"))
        self.assertEqual(self.queue.requests, [])

    def test_other_owner_does_not_deploy(self):
        for full_name in ("someone/bot-tan-core", "someone/bsky_feed_LikesBack"):
            with self.subTest(full_name=full_name):
                status, body = push(self.app, payload_for(full_name), signed=False)
                self.assertEqual((status, body["status"]), (200, "ignored"))
        self.assertEqual(self.queue.requests, [])

    def test_non_main_branch_does_not_deploy(self):
        for full_name in (BOT, LIKESBACK, LIKETRACER):
            for ref in ("refs/heads/feature", "refs/tags/v1", "main"):
                status, body = push(self.app, payload_for(full_name, ref=ref), signed=False)
                self.assertEqual((status, body["status"]), (200, "ignored"))
        self.assertEqual(self.queue.requests, [])

    def test_only_webhook_path_is_served(self):
        for path in ("/", "/hooks/deploy", "/webhook/", "/health"):
            with self.subTest(path=path):
                self.assertEqual(push(self.app, path=path, signed=False)[0], 404)
        self.assertEqual(call(self.app, method="GET", path="/webhook")[0], 405)
        self.assertEqual(self.queue.requests, [])

    def test_json_body_with_form_content_type_is_read_as_json(self):
        body = json.dumps(payload_for(LIKETRACER)).encode()
        status, _ = call(self.app, body=body, headers={
            "X-GitHub-Event": "push", "Content-Type": "application/x-www-form-urlencoded"})
        self.assertEqual(status, 202)
        self.assertEqual(self.queued(), ["bsky_feed_LikeTracer"])

    def test_ping_and_other_events_do_not_deploy(self):
        self.assertEqual(push(self.app, event="ping", signed=False), (200, {"status": "pong"}))
        self.assertEqual(push(self.app, event="pull_request", signed=False)[1]["status"], "ignored")
        self.assertEqual(self.queue.requests, [])


class CommandTests(unittest.TestCase):
    def test_commands_match_production(self):
        targets = server.default_targets()
        self.assertEqual({name: [step.argv for step in target.steps] for name, target in targets.items()},
                         PRODUCTION_COMMANDS)

    def test_timeouts(self):
        targets = server.default_targets()
        self.assertEqual([s.timeout for s in targets["bot-tan-core"].steps], [1800])
        for name in ("bsky_feed_LikesBack", "bsky_feed_LikeTracer"):
            self.assertEqual([s.timeout for s in targets[name].steps], [300, 300])
        self.assertTrue(targets["bot-tan-core"].steps[0].notify_on_kill)
        self.assertFalse(any(s.notify_on_kill for s in targets["bsky_feed_LikesBack"].steps))

    def test_end_to_end_push_runs_the_production_commands(self):
        """秘密なしの既定アプリに3リポジトリの push を送り、実行されるコマンド列を確かめる。"""
        ran = []

        def runner(argv, timeout, grace, on_kill):
            ran.append(tuple(argv))
            return 0

        targets = server.default_targets()
        queue = server.DeployQueue(lambda key: server.run_target(targets[key], 1, lambda _: None, runner))
        app = server.create_app(lambda: queue, secret="", targets=targets)
        for full_name in (BOT, LIKESBACK, LIKETRACER):
            self.assertEqual(push(app, payload_for(full_name), signed=False)[0], 202)
            self.assertTrue(queue.wait_idle(5))
        expected = [argv for name in PRODUCTION_COMMANDS for argv in PRODUCTION_COMMANDS[name]]
        self.assertEqual(ran, expected)

    def test_feed_pull_failure_still_restarts(self):
        ran = []

        def runner(argv, timeout, grace, on_kill):
            ran.append(argv[0])
            self.assertIsNone(on_kill)  # フィードからは Discord へ知らせない
            return 1 if argv[0] == "git" else 0

        codes = server.run_target(server.default_targets()["bsky_feed_LikesBack"], 1, lambda _: None, runner)
        self.assertEqual(ran, ["git", "sudo"])
        self.assertEqual(codes, [1, 0])


class SignatureTests(unittest.TestCase):
    def setUp(self):
        self.queue = RecordingQueue()

    def test_correct_signature_is_accepted_when_secret_is_set(self):
        app = server.create_app(lambda: self.queue, secret=SECRET)
        self.assertEqual(push(app)[0], 202)
        self.assertEqual(push(app, content_type="application/x-www-form-urlencoded")[0], 202)
        self.assertEqual(len(self.queue.requests), 2)

    def test_bad_or_missing_signature_is_rejected_when_secret_is_set(self):
        app = server.create_app(lambda: self.queue, secret=SECRET)
        self.assertEqual(push(app, secret="wrong")[0], 401)
        self.assertEqual(push(app, signed=False)[0], 401)
        body = json.dumps(payload_for()).encode()
        self.assertEqual(call(app, body=body, headers={"X-GitHub-Event": "push",
                                                       "X-Hub-Signature-256": "sha1=abc"})[0], 401)
        self.assertEqual(push(app, event="ping", signed=False)[0], 401)
        self.assertEqual(self.queue.requests, [])

    def test_require_signature_without_secret_is_closed(self):
        app = server.create_app(lambda: self.queue, secret="", require_signature=True)
        self.assertEqual(push(app, signed=False)[0], 503)
        self.assertEqual(push(app)[0], 503)
        self.assertEqual(self.queue.requests, [])

    def test_require_signature_with_secret_verifies(self):
        app = server.create_app(lambda: self.queue, secret=SECRET, require_signature=True)
        self.assertEqual(push(app)[0], 202)
        self.assertEqual(push(app, signed=False)[0], 401)

    def test_env_is_read(self):
        env = {"GITHUB_WEBHOOK_SECRET": SECRET, "GITHUB_WEBHOOK_PATH": "/hooks/deploy"}
        os.environ.update(env)
        try:
            app = server.create_app(lambda: self.queue)
        finally:
            for name in env:
                os.environ.pop(name)
        self.assertEqual(push(app, path="/hooks/deploy", signed=False)[0], 401)
        self.assertEqual(push(app, path="/webhook")[0], 404)
        self.assertEqual(push(app, path="/hooks/deploy")[0], 202)
        os.environ["GITHUB_WEBHOOK_REQUIRE_SIGNATURE"] = "1"
        try:
            app = server.create_app(lambda: self.queue)
        finally:
            os.environ.pop("GITHUB_WEBHOOK_REQUIRE_SIGNATURE")
        self.assertEqual(push(app)[0], 503)

    def test_disabled_verification_is_warned_at_startup_and_on_each_request(self):
        server.log.setLevel("INFO")
        self.addCleanup(server.log.setLevel, "CRITICAL")
        with self.assertLogs(server.log, "WARNING") as startup:
            app = server.create_app(lambda: self.queue, secret="")
        self.assertIn("DISABLED", "\n".join(startup.output))
        self.assertIn("GITHUB_WEBHOOK_SECRET", "\n".join(startup.output))
        with self.assertLogs(server.log, "WARNING") as request:
            push(app, signed=False)
        self.assertIn("without signature verification", "\n".join(request.output))

    def test_secret_value_never_appears_in_logs(self):
        server.log.setLevel("DEBUG")
        self.addCleanup(server.log.setLevel, "CRITICAL")
        with self.assertLogs(server.log, "DEBUG") as logs:
            app = server.create_app(lambda: self.queue, secret=SECRET)
            push(app)
            push(app, secret="wrong")
            push(app, payload_for("someone/else"))
        self.assertNotIn(SECRET, "\n".join(logs.output))


class QueueingTests(unittest.TestCase):
    def make(self, runner, **kwargs):
        queue = server.DeployQueue(runner)
        return queue, server.create_app(lambda: queue, secret="", **kwargs)

    def test_push_returns_202_without_waiting_for_the_run(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        started = time.monotonic()
        status, body = push(app, signed=False)
        self.assertEqual((status, body["status"], body["repository"]), (202, "queued", "bot-tan-core"))
        self.assertLess(time.monotonic() - started, 1)
        self.assertTrue(runner.started.wait(5))
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertEqual(runner.calls, ["bot-tan-core"])

    def test_pushes_to_one_repository_during_a_run_are_merged_into_one_more_run(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        push(app, signed=False)
        self.assertTrue(runner.started.wait(5))
        statuses = [push(app, signed=False)[1]["status"] for _ in range(5)]
        self.assertEqual(statuses, ["queued", "merged", "merged", "merged", "merged"])
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertEqual(runner.calls, ["bot-tan-core", "bot-tan-core"])
        self.assertEqual(runner.max_active, 1)

    def test_feed_push_while_bot_is_waiting_is_not_swallowed(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        push(app, payload_for(BOT), signed=False)  # 実行中
        self.assertTrue(runner.started.wait(5))
        self.assertEqual(push(app, payload_for(BOT), signed=False)[1]["status"], "queued")  # 待ち
        self.assertEqual(push(app, payload_for(LIKESBACK), signed=False)[1]["status"], "queued")
        self.assertEqual(push(app, payload_for(BOT), signed=False)[1]["status"], "merged")
        self.assertEqual(push(app, payload_for(LIKESBACK), signed=False)[1]["status"], "merged")
        self.assertEqual(push(app, payload_for(LIKETRACER), signed=False)[1]["status"], "queued")
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertEqual(runner.calls, ["bot-tan-core", "bot-tan-core",
                                        "bsky_feed_LikesBack", "bsky_feed_LikeTracer"])
        self.assertEqual(runner.max_active, 1)

    def test_feed_push_never_deploys_bot(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        push(app, payload_for(LIKESBACK), signed=False)
        self.assertTrue(runner.started.wait(5))
        push(app, payload_for(LIKESBACK), signed=False)
        push(app, payload_for(LIKETRACER), signed=False)
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertNotIn("bot-tan-core", runner.calls)
        self.assertEqual(runner.calls, ["bsky_feed_LikesBack", "bsky_feed_LikesBack", "bsky_feed_LikeTracer"])

    def test_runs_never_overlap(self):
        runner = Runner()
        queue, app = self.make(runner)
        for i in range(30):
            push(app, payload_for((BOT, LIKESBACK, LIKETRACER)[i % 3]), signed=False)
            time.sleep(0.003)
        self.assertTrue(queue.wait_idle(10))
        self.assertEqual(runner.max_active, 1)

    def test_failed_run_does_not_block_the_next(self):
        for fail in (True, None):  # 例外と、非ゼロ終了
            with self.subTest(fail=fail):
                runner = Runner(fail_first=fail)
                queue, app = self.make(runner)
                push(app, payload_for(LIKESBACK), signed=False)
                self.assertTrue(queue.wait_idle(5))
                self.assertEqual(push(app, signed=False)[0], 202)
                self.assertTrue(queue.wait_idle(5))
                self.assertEqual(runner.calls, ["bsky_feed_LikesBack", "bot-tan-core"])

    def test_lifespan_is_supported(self):
        _, app = self.make(Runner())

        async def run():
            messages = [{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}]
            sent = []

            async def receive():
                return messages.pop(0)

            async def send(message):
                sent.append(message["type"])

            await app({"type": "lifespan"}, receive, send)
            return sent

        self.assertEqual(asyncio.run(run()),
                         ["lifespan.startup.complete", "lifespan.shutdown.complete"])


class RunCommandTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.notified = []

    def script(self, body, name="deploy.sh"):
        path = self.dir / name
        path.write_text("#!/usr/bin/env bash\n" + body)
        return str(path)

    def test_exit_code_is_returned_and_stdin_is_detached(self):
        out = self.dir / "stdin.txt"
        script = self.script(f'cat > "{out}"; echo "$GIT_TERMINAL_PROMPT" >> "{out}"; exit 3\n')
        self.assertEqual(server.run_command(("/bin/bash", script), 10, 1, self.notified.append), 3)
        self.assertEqual(out.read_text(), "0\n")
        self.assertEqual(self.notified, [])

    def test_missing_command_returns_127(self):
        self.assertEqual(server.run_command((str(self.dir / "missing"),), 10, 1), 127)

    def test_timeout_terms_the_whole_group_and_lets_deploy_report(self):
        pid_file = self.dir / "child.pid"
        marker = self.dir / "term.txt"
        script = self.script(
            f'trap \'echo term > "{marker}"; exit 143\' TERM\n'
            f'sleep 300 & echo $! > "{pid_file}"\nwait\n')
        started = time.monotonic()
        self.assertIsNone(server.run_command(("/bin/bash", script), 1, 5, self.notified.append))
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(marker.read_text().strip(), "term")
        self.assert_dead(int(pid_file.read_text()))
        self.assertEqual(self.notified, [])  # deploy.sh 側が通知する

    def test_deploy_ignoring_term_is_killed_and_reported_here(self):
        pid_file = self.dir / "child.pid"
        script = self.script(
            "trap '' TERM\n"
            f'sleep 300 & echo $! > "{pid_file}"\n'
            "while true; do sleep 0.1; done\n")
        self.assertIsNone(server.run_command(("/bin/bash", script), 1, 1, self.notified.append))
        self.assert_dead(int(pid_file.read_text()))
        self.assertEqual(len(self.notified), 1)
        self.assertIn("強制終了", self.notified[0])

    def test_feed_steps_with_real_processes(self):
        """pull が失敗しても restart が走り、pull が固まっても打ち切って restart へ進み、次の依頼も回る。"""
        log = self.dir / "steps.txt"
        pid_file = self.dir / "pull.pid"
        failing = self.script(f'echo pull >> "{log}"; exit 1\n', "pull-fail.sh")
        hanging = self.script(f'echo hang >> "{log}"; sleep 300 & echo $! > "{pid_file}"; wait\n', "pull-hang.sh")
        restart = self.script(f'echo restart >> "{log}"\n', "restart.sh")
        targets = {
            "fail": server.Target("fail", (server.Step(("/bin/bash", failing), 10),
                                           server.Step(("/bin/bash", restart), 10))),
            "hang": server.Target("hang", (server.Step(("/bin/bash", hanging), 1),
                                           server.Step(("/bin/bash", restart), 10))),
        }
        results = []
        queue = server.DeployQueue(lambda key: results.append(
            server.run_target(targets[key], 1, self.notified.append)))
        queue.request("fail")
        queue.request("hang")
        self.assertTrue(queue.wait_idle(20))
        queue.request("fail")
        self.assertTrue(queue.wait_idle(20))
        self.assertEqual(log.read_text().split(), ["pull", "restart", "hang", "restart", "pull", "restart"])
        self.assertEqual(results, [[1, 0], [None, 0], [1, 0]])
        self.assert_dead(int(pid_file.read_text()))
        self.assertEqual(self.notified, [])

    def test_notify_timeout_calls_the_notify_script_and_never_raises(self):
        log = self.dir / "args.txt"
        notify = self.dir / "notify.sh"
        notify.write_text(f'printf "%s\\n" "$@" > "{log}"; exit 1\n')
        server.notify_timeout(str(notify), "detail")
        args = log.read_text().splitlines()
        self.assertEqual(args[:4], ["--kind", "timeout", "--stage", "deploy.sh 全体"])
        server.notify_timeout(str(self.dir / "missing.sh"), "detail")

    def assert_dead(self, pid):
        for _ in range(50):
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                return
            stat = Path(f"/proc/{pid}/stat")
            if stat.exists() and stat.read_text().split(") ")[1].startswith("Z"):
                return
            time.sleep(0.1)
        self.fail(f"process {pid} is still running")


if __name__ == "__main__":
    unittest.main()
