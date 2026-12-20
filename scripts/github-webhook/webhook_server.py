"""GitHub Webhook を受けて scripts/deploy.sh を回すサーバ（#347）。

本番（raspberrypi）では /opt/github-webhook/webhook_server.py に置き、github-webhook.service が
`uvicorn webhook_server:app` で動かす。正本はこのファイル。手順は同じディレクトリの README.md。

- main への push を受けたら、すぐ 202 を返す。デプロイは別スレッドの直列キューで1本ずつ回す。
  以前は subprocess.run で同期実行していたので、1回のハング（drizzle-kit の確認プロンプトなど）が
  後続のマージをすべて塞いでいた。
- 実行中に来た push は「もう1回」の1件にまとめる。deploy.sh は毎回 main の最新を pull し、
  前回の成功 SHA からの差分を反映するので、何件溜まっても最新で1回回せば足りる。
- 1回のデプロイは DEPLOY_TIMEOUT_SEC（既定1800秒）で打ち切る。プロセスグループへ SIGTERM を送り
  （deploy.sh が段階名つきでタイムアウトを通知する）、DEPLOY_TERM_GRACE_SEC 以内に終わらなければ
  SIGKILL して、ここから通知する。失敗しても次の依頼は処理する。
- 署名（X-Hub-Signature-256）を GITHUB_WEBHOOK_SECRET で必ず確かめる。秘密が未設定なら受け付けない。

依存は標準ライブラリだけ（ASGI アプリを直接書いている）。uvicorn から読み込める。
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import signal
import subprocess
import threading
import time
from typing import Callable
from urllib.parse import parse_qs

log = logging.getLogger("github-webhook")
if not log.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("[%(levelname)s][WEBHOOK] %(message)s"))
    log.addHandler(handler)
    log.setLevel(logging.INFO)

PROJECT_ROOT = os.environ.get("DEPLOY_PROJECT_ROOT", "/home/suibari/work/bsky-affirmative-bot")
MAX_BODY_BYTES = 25 * 1024 * 1024  # GitHub の上限（25MB）


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


class DeployQueue:
    """デプロイを1本ずつ回す。実行中に来た依頼は1件にまとめる。"""

    def __init__(self, run: Callable[[], object]):
        self._run = run
        self._cond = threading.Condition()
        self._pending = False
        self._running = False
        self.completed = 0
        self._thread = threading.Thread(target=self._loop, name="deploy-worker", daemon=True)
        self._thread.start()

    def request(self) -> str:
        """依頼を積む。戻り値は queued（新しく積んだ）か merged（すでに待ちがあり、まとめた）。"""
        with self._cond:
            if self._pending:
                return "merged"
            self._pending = True
            self._cond.notify_all()
            return "queued"

    def status(self) -> dict:
        with self._cond:
            return {"running": self._running, "pending": self._pending, "completed": self.completed}

    def wait_idle(self, timeout: float) -> bool:
        """テスト用。待ちも実行中も無くなるまで待つ。"""
        deadline = time.monotonic() + timeout
        with self._cond:
            while self._pending or self._running:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._cond.wait(remaining)
            return True

    def _loop(self) -> None:
        while True:
            with self._cond:
                while not self._pending:
                    self._cond.wait()
                self._pending = False
                self._running = True
            try:
                self._run()
            except Exception:  # 1回の失敗で worker を止めない
                log.exception("deploy run raised")
            finally:
                with self._cond:
                    self._running = False
                    self.completed += 1
                    self._cond.notify_all()


def notify_timeout(notify_script: str, detail: str) -> None:
    """deploy.sh が自分で知らせられなかった（SIGKILL した）ときの通知。失敗しても無視する。"""
    try:
        subprocess.run(
            ["bash", notify_script, "--kind", "timeout", "--stage", "deploy.sh 全体", "--detail", detail],
            stdin=subprocess.DEVNULL, timeout=30, check=False,
        )
    except Exception:
        log.exception("timeout notification failed")


def run_deploy_script(
    script: str,
    timeout: float,
    grace: float,
    notify: Callable[[str], None],
    cwd: str | None = None,
) -> int | None:
    """deploy.sh を1回走らせる。終了コードを返す。打ち切ったら None。"""
    started = time.monotonic()
    log.info("deploy started: %s", script)
    # 新しいセッションで起動し、打ち切るときはプロセスグループごと止める。stdin は渡さない。
    process = subprocess.Popen(["bash", script], stdin=subprocess.DEVNULL, cwd=cwd,
                               start_new_session=True)
    try:
        code = process.wait(timeout=timeout)
        log.info("deploy finished: exit=%s in %.0fs", code, time.monotonic() - started)
        return code
    except subprocess.TimeoutExpired:
        log.error("deploy exceeded %ss; sending SIGTERM", timeout)
        _killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=grace)
            # deploy.sh は SIGTERM を受けると段階名つきで通知してから終わる。
            return None
        except subprocess.TimeoutExpired:
            log.error("deploy did not stop in %ss; sending SIGKILL", grace)
            _killpg(process.pid, signal.SIGKILL)
            process.wait()
            notify(
                f"deploy.sh が上限 {int(timeout)} 秒を超え、停止の合図にも {int(grace)} 秒応じなかったので強制終了しました。"
                "どの段階で止まったかは `journalctl -u github-webhook` を確認してください。"
            )
            return None


def _killpg(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass


def verify_signature(secret: bytes, body: bytes, header: str | None) -> bool:
    if not header or not header.startswith("sha256="):
        return False
    expected = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header)


def parse_payload(body: bytes, content_type: str) -> dict:
    # GitHub の Webhook は application/json と application/x-www-form-urlencoded（payload=...）を選べる。
    if content_type.startswith("application/x-www-form-urlencoded"):
        values = parse_qs(body.decode("utf-8")).get("payload", ["{}"])
        return json.loads(values[0])
    return json.loads(body or b"{}")


def default_queue() -> DeployQueue:
    script = os.environ.get("DEPLOY_SCRIPT", f"{PROJECT_ROOT}/scripts/deploy.sh")
    notify_script = os.environ.get("DEPLOY_NOTIFY_SCRIPT", f"{PROJECT_ROOT}/scripts/deploy-notify.sh")
    timeout = _env_int("DEPLOY_TIMEOUT_SEC", 1800)
    grace = _env_int("DEPLOY_TERM_GRACE_SEC", 30)
    return DeployQueue(lambda: run_deploy_script(
        script, timeout, grace, lambda detail: notify_timeout(notify_script, detail), cwd=PROJECT_ROOT))


def create_app(
    queue_factory: Callable[[], DeployQueue] = default_queue,
    secret: str | None = None,
    path: str | None = None,
    branch_ref: str | None = None,
    repository: str | None = None,
):
    """ASGI アプリを作る。引数を省いたものは環境変数から読む。"""
    secret = os.environ.get("GITHUB_WEBHOOK_SECRET", "") if secret is None else secret
    path = os.environ.get("GITHUB_WEBHOOK_PATH", "") if path is None else path
    branch_ref = os.environ.get("DEPLOY_BRANCH_REF", "refs/heads/main") if branch_ref is None else branch_ref
    repository = os.environ.get("GITHUB_WEBHOOK_REPOSITORY", "") if repository is None else repository
    state: dict = {"queue": None}
    lock = threading.Lock()

    def queue() -> DeployQueue:
        with lock:
            if state["queue"] is None:
                state["queue"] = queue_factory()
            return state["queue"]

    if not secret:
        log.error("GITHUB_WEBHOOK_SECRET is not set; every webhook will be refused")

    async def respond(send, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(data)).encode())]})
        await send({"type": "http.response.body", "body": data})

    async def read_body(receive) -> bytes | None:
        chunks, size = [], 0
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return None
            chunk = message.get("body", b"")
            size += len(chunk)
            if size > MAX_BODY_BYTES:
                return None
            chunks.append(chunk)
            if not message.get("more_body"):
                return b"".join(chunks)

    async def app(scope, receive, send):
        if scope["type"] == "lifespan":
            while True:
                message = await receive()
                if message["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                elif message["type"] == "lifespan.shutdown":
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if scope["type"] != "http":
            return

        method, request_path = scope["method"], scope["path"]
        if method == "GET" and request_path == "/health":
            await respond(send, 200, {"status": "ok", **queue().status()})
            return
        if method != "POST":
            await respond(send, 405, {"error": "method not allowed"})
            return
        if path and request_path != path:
            await respond(send, 404, {"error": "not found"})
            return

        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        body = await read_body(receive)
        if body is None:
            await respond(send, 413, {"error": "body too large"})
            return
        if not secret:
            await respond(send, 503, {"error": "webhook secret is not configured"})
            return
        if not verify_signature(secret.encode(), body, headers.get("x-hub-signature-256")):
            log.warning("rejected a request with a bad signature")
            await respond(send, 401, {"error": "bad signature"})
            return

        event = headers.get("x-github-event", "")
        delivery = headers.get("x-github-delivery", "-")
        if event == "ping":
            await respond(send, 200, {"status": "pong"})
            return
        if event != "push":
            await respond(send, 200, {"status": "ignored", "reason": f"event {event}"})
            return
        try:
            payload = parse_payload(body, headers.get("content-type", ""))
        except (ValueError, UnicodeDecodeError):
            await respond(send, 400, {"error": "bad payload"})
            return
        if repository and (payload.get("repository") or {}).get("full_name") != repository:
            await respond(send, 200, {"status": "ignored", "reason": "repository"})
            return
        if payload.get("ref") != branch_ref:
            await respond(send, 200, {"status": "ignored", "reason": f"ref {payload.get('ref')}"})
            return

        result = queue().request()
        log.info("push %s (%s): deploy %s", (payload.get("after") or "")[:7], delivery, result)
        await respond(send, 202, {"status": result})

    return app


app = create_app()
