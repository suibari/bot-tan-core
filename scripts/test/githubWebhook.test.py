"""scripts/github-webhook/webhook_server.py（#347）。

ASGI アプリを直接呼ぶので uvicorn は要らない。デプロイはスタブか一時ディレクトリの script で、
本番の deploy.sh も Discord も呼ばない。
"""

import asyncio
import hashlib
import hmac
import importlib.util
import json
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
spec = importlib.util.spec_from_file_location(
    "webhook_server", ROOT / "scripts/github-webhook/webhook_server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)
server.log.setLevel("CRITICAL")

SECRET = "test-secret"
MAIN_PUSH = {"ref": "refs/heads/main", "after": "a" * 40, "repository": {"full_name": "suibari/bot-tan-core"}}


def sign(body, secret=SECRET):
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


def call(app, method="POST", path="/", body=b"", headers=None):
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


def push(app, payload=None, event="push", secret=SECRET, content_type="application/json"):
    payload = MAIN_PUSH if payload is None else payload
    if content_type.startswith("application/x-www-form-urlencoded"):
        body = urlencode({"payload": json.dumps(payload)}).encode()
    else:
        body = json.dumps(payload).encode()
    return call(app, body=body, headers={
        "X-GitHub-Event": event, "X-Hub-Signature-256": sign(body, secret),
        "Content-Type": content_type, "X-GitHub-Delivery": "test"})


class Runner:
    """deploy.sh の代わり。release() されるまで止まり、同時実行数と回数を数える。"""

    def __init__(self, block=False, fail_first=False):
        self.gate = threading.Event()
        if not block:
            self.gate.set()
        self.started = threading.Event()
        self.lock = threading.Lock()
        self.runs = 0
        self.active = 0
        self.max_active = 0
        self.fail_first = fail_first

    def __call__(self):
        with self.lock:
            self.runs += 1
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            run = self.runs
        self.started.set()
        try:
            self.gate.wait(10)
            if self.fail_first and run == 1:
                raise RuntimeError("deploy failed")
            return 1 if run == 1 and self.fail_first is None else 0
        finally:
            with self.lock:
                self.active -= 1


class QueueingTests(unittest.TestCase):
    def make(self, runner, **kwargs):
        queue = server.DeployQueue(runner)
        return queue, server.create_app(lambda: queue, secret=SECRET, **kwargs)

    def test_push_returns_202_without_waiting_for_deploy(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        started = time.monotonic()
        status, body = push(app)
        self.assertEqual(status, 202)
        self.assertEqual(body["status"], "queued")
        self.assertLess(time.monotonic() - started, 1)
        self.assertTrue(runner.started.wait(5))
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertEqual(runner.runs, 1)

    def test_pushes_during_a_deploy_are_merged_into_one_more_run(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        push(app)
        self.assertTrue(runner.started.wait(5))
        statuses = [push(app)[1]["status"] for _ in range(5)]
        self.assertEqual(statuses, ["queued", "merged", "merged", "merged", "merged"])
        runner.gate.set()
        self.assertTrue(queue.wait_idle(5))
        self.assertEqual(runner.runs, 2)
        self.assertEqual(runner.max_active, 1)

    def test_deploys_never_overlap(self):
        runner = Runner()
        queue, app = self.make(runner)
        for _ in range(20):
            push(app)
            time.sleep(0.005)
        self.assertTrue(queue.wait_idle(10))
        self.assertEqual(runner.max_active, 1)
        self.assertGreaterEqual(runner.runs, 1)

    def test_failed_deploy_does_not_block_the_next(self):
        for fail in (True, None):  # 例外と、非ゼロ終了
            with self.subTest(fail=fail):
                runner = Runner(fail_first=fail)
                queue, app = self.make(runner)
                push(app)
                self.assertTrue(queue.wait_idle(5))
                self.assertEqual(push(app)[0], 202)
                self.assertTrue(queue.wait_idle(5))
                self.assertEqual(runner.runs, 2)

    def test_health_reports_queue_state(self):
        runner = Runner(block=True)
        queue, app = self.make(runner)
        push(app)
        runner.started.wait(5)
        push(app)
        status, body = call(app, method="GET", path="/health")
        self.assertEqual(status, 200)
        self.assertEqual((body["running"], body["pending"]), (True, True))
        runner.gate.set()
        queue.wait_idle(5)


class RequestFilterTests(unittest.TestCase):
    def setUp(self):
        self.runner = Runner()
        self.queue = server.DeployQueue(self.runner)
        self.app = server.create_app(lambda: self.queue, secret=SECRET)

    def assert_not_deployed(self):
        time.sleep(0.1)
        self.assertEqual(self.runner.runs, 0)

    def test_bad_or_missing_signature_is_rejected(self):
        self.assertEqual(push(self.app, secret="wrong")[0], 401)
        body = json.dumps(MAIN_PUSH).encode()
        self.assertEqual(call(self.app, body=body, headers={"X-GitHub-Event": "push"})[0], 401)
        self.assert_not_deployed()

    def test_missing_secret_refuses_everything(self):
        app = server.create_app(lambda: self.queue, secret="")
        self.assertEqual(push(app)[0], 503)
        self.assert_not_deployed()

    def test_ping_and_other_events_do_not_deploy(self):
        self.assertEqual(push(self.app, event="ping"), (200, {"status": "pong"}))
        self.assertEqual(push(self.app, event="pull_request")[1]["status"], "ignored")
        self.assert_not_deployed()

    def test_other_branches_do_not_deploy(self):
        status, body = push(self.app, {**MAIN_PUSH, "ref": "refs/heads/feature"})
        self.assertEqual((status, body["status"]), (200, "ignored"))
        self.assert_not_deployed()

    def test_form_encoded_payload_is_accepted(self):
        status, _ = push(self.app, content_type="application/x-www-form-urlencoded")
        self.assertEqual(status, 202)
        self.assertTrue(self.queue.wait_idle(5))
        self.assertEqual(self.runner.runs, 1)

    def test_optional_path_and_repository_filters(self):
        app = server.create_app(lambda: self.queue, secret=SECRET, path="/hooks/deploy",
                                repository="suibari/bot-tan-core")
        body = json.dumps(MAIN_PUSH).encode()
        headers = {"X-GitHub-Event": "push", "X-Hub-Signature-256": sign(body)}
        self.assertEqual(call(app, path="/other", body=body, headers=headers)[0], 404)
        other = json.dumps({**MAIN_PUSH, "repository": {"full_name": "someone/else"}}).encode()
        status, result = call(app, path="/hooks/deploy", body=other,
                              headers={"X-GitHub-Event": "push", "X-Hub-Signature-256": sign(other)})
        self.assertEqual((status, result["status"]), (200, "ignored"))
        self.assert_not_deployed()
        self.assertEqual(call(app, path="/hooks/deploy", body=body, headers=headers)[0], 202)

    def test_lifespan_is_supported(self):
        async def run():
            messages = [{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}]
            sent = []

            async def receive():
                return messages.pop(0)

            async def send(message):
                sent.append(message["type"])

            await self.app({"type": "lifespan"}, receive, send)
            return sent

        self.assertEqual(asyncio.run(run()),
                         ["lifespan.startup.complete", "lifespan.shutdown.complete"])


class RunDeployScriptTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        self.notified = []

    def script(self, body):
        path = self.dir / "deploy.sh"
        path.write_text("#!/usr/bin/env bash\n" + body)
        return str(path)

    def test_exit_code_is_returned_and_stdin_is_detached(self):
        out = self.dir / "stdin.txt"
        script = self.script(f'cat > "{out}"; exit 3\n')
        self.assertEqual(server.run_deploy_script(script, 10, 1, self.notified.append), 3)
        self.assertEqual(out.read_text(), "")
        self.assertEqual(self.notified, [])

    def test_timeout_terms_the_whole_group_and_lets_deploy_report(self):
        pid_file = self.dir / "child.pid"
        marker = self.dir / "term.txt"
        script = self.script(
            f'trap \'echo term > "{marker}"; exit 143\' TERM\n'
            f'sleep 300 & echo $! > "{pid_file}"\nwait\n')
        started = time.monotonic()
        self.assertIsNone(server.run_deploy_script(script, 1, 5, self.notified.append))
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
        self.assertIsNone(server.run_deploy_script(script, 1, 1, self.notified.append))
        self.assert_dead(int(pid_file.read_text()))
        self.assertEqual(len(self.notified), 1)
        self.assertIn("強制終了", self.notified[0])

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
