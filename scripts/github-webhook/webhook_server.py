"""GitHub Webhook を受けて main への push を反映するサーバ（#347）。

本番（raspberrypi）では /opt/github-webhook/webhook_server.py に置き、github-webhook.service が
`/opt/github-webhook/venv/bin/uvicorn webhook_server:app --host 127.0.0.1 --port 9000` で動かす。
正本はこのファイル。手順は同じディレクトリの README.md。

**このファイル1枚を上書きして再起動するだけで、それまでの本番（FastAPI 版）と同じ動きをする**こと。
unit と /opt/github-webhook/deploy.env（GOAT_USERNAME / GOAT_PASSWORD だけ）は変えなくてよい。

受け付けるもの（それまでの本番と同じ）:
- `POST /webhook`（`GITHUB_WEBHOOK_PATH` で変えられる）。ほかのパスは 404。
- ref が refs/heads/main の push だけ。リポジトリごとに次を実行する（コマンドは本番と同一）。
  - bot-tan-core: `/bin/bash /home/suibari/work/bsky-affirmative-bot/scripts/deploy.sh`
  - bsky_feed_LikesBack: `git -C /home/suibari/work/bsky_feed_LikesBack pull origin main` →
    `sudo systemctl restart bsky-feed-likesback.service`
  - bsky_feed_LikeTracer: `git -C /home/suibari/work/bsky_feed_LikeTracer pull origin main` →
    `sudo systemctl restart bsky-feed-liketracer.service`
  フィードは pull が失敗しても restart まで進む（本番どおり）。終了コードはログに残す。
- リポジトリは `repository.full_name` があればそれで判定し、owner が suibari 以外なら無視する。
  full_name が無ければ `repository.name` で判定する。知らないリポジトリ・main 以外は何もしない。

それまでの本番から変えたところ:
- push を受けたらすぐ 202 を返す。実行は別スレッドの直列キューで1本ずつ（全リポジトリ通して）。
  以前は同期実行で、1回のハング（drizzle-kit の確認プロンプトなど）が後続をすべて塞いでいた。
- 実行待ちはリポジトリごとに1件へまとめる。同じリポジトリの push が何件溜まっても最新で1回だけ回す
  （deploy.sh も git pull も毎回 main の最新を取る）。別のリポジトリの push は別の1件として残る。
- 1回の実行に上限を設ける（bot-tan-core は DEPLOY_TIMEOUT_SEC＝既定1800秒、フィードは1コマンド
  FEED_TIMEOUT_SEC＝既定300秒）。プロセスグループへ SIGTERM → DEPLOY_TERM_GRACE_SEC で SIGKILL。
  deploy.sh は SIGTERM を受けると段階名つきで通知する。SIGKILL まで要ったときだけここから通知する。
- 署名（X-Hub-Signature-256）は段階的に入れる。
  - GITHUB_WEBHOOK_SECRET があれば必須（不一致・欠落は 401）。
  - 無ければそれまでどおり受け付け、起動時と受付ごとに「署名検証が無効」と警告を出す。
  - GITHUB_WEBHOOK_REQUIRE_SIGNATURE=1 のときだけ、秘密が無ければ 503 で閉じる。

依存は標準ライブラリだけ（ASGI アプリを直接書いている）。本番の venv の uvicorn でそのまま読み込める。
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import hmac
import json
import logging
import os
import signal
import subprocess
import threading
import time
from typing import Callable, Mapping
from urllib.parse import parse_qs

log = logging.getLogger("github-webhook")
if not log.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("[%(levelname)s][WEBHOOK] %(message)s"))
    log.addHandler(handler)
    log.setLevel(logging.INFO)

PROJECT_ROOT = os.environ.get("DEPLOY_PROJECT_ROOT", "/home/suibari/work/bsky-affirmative-bot")
WORK_ROOT = "/home/suibari/work"
MAX_BODY_BYTES = 25 * 1024 * 1024  # GitHub の上限（25MB）
SIGNATURE_HELP = ("GitHub の Webhook 設定に Secret を入れ、同じ値を /opt/github-webhook/deploy.env の "
                  "GITHUB_WEBHOOK_SECRET に足して再起動すると有効になる（scripts/github-webhook/README.md）")


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


@dataclass(frozen=True)
class Step:
    argv: tuple[str, ...]
    timeout: float
    # SIGKILL まで要ったらここから Discord へ知らせる（deploy.sh だけ。フィードはログのみ）。
    notify_on_kill: bool = False


@dataclass(frozen=True)
class Target:
    repo: str
    steps: tuple[Step, ...]


def default_targets() -> dict[str, Target]:
    """リポジトリ名 → 実行するコマンド。それまでの本番と同じパス・サービス名・順序。"""
    deploy_script = os.environ.get("DEPLOY_SCRIPT", f"{PROJECT_ROOT}/scripts/deploy.sh")
    deploy_timeout = _env_int("DEPLOY_TIMEOUT_SEC", 1800)
    feed_timeout = _env_int("FEED_TIMEOUT_SEC", 300)

    def feed(repo: str, unit: str) -> Target:
        return Target(repo, (
            Step(("git", "-C", f"{WORK_ROOT}/{repo}", "pull", "origin", "main"), feed_timeout),
            Step(("sudo", "systemctl", "restart", unit), feed_timeout),
        ))

    return {
        "bot-tan-core": Target("bot-tan-core", (
            Step(("/bin/bash", deploy_script), deploy_timeout, notify_on_kill=True),
        )),
        "bsky_feed_LikesBack": feed("bsky_feed_LikesBack", "bsky-feed-likesback.service"),
        "bsky_feed_LikeTracer": feed("bsky_feed_LikeTracer", "bsky-feed-liketracer.service"),
    }


def route(payload: dict, targets: Mapping[str, Target], owner: str, branch_ref: str) -> tuple[str | None, str]:
    """push の payload から実行するリポジトリ名を決める。(名前, 理由)。実行しないなら名前は None。"""
    if payload.get("ref") != branch_ref:
        return None, f"ref {payload.get('ref')}"
    repository = payload.get("repository")
    if not isinstance(repository, dict):
        return None, "no repository"
    full_name = repository.get("full_name")
    if full_name:
        repo_owner, _, name = str(full_name).partition("/")
        if not name:
            return None, f"repository {full_name}"
        if repo_owner.lower() != owner.lower():
            return None, f"owner {repo_owner}"
    else:
        name = repository.get("name")  # full_name を送らない送り手（それまでの本番の判定）
    if not isinstance(name, str) or name not in targets:
        return None, f"repository {full_name or name}"
    return name, "ok"


class DeployQueue:
    """実行を全体で1本ずつ回す。待ちはリポジトリごとに1件へまとめる。"""

    def __init__(self, run: Callable[[str], object]):
        self._run = run
        self._cond = threading.Condition()
        self._pending: OrderedDict[str, None] = OrderedDict()  # 先に積まれた順に回す
        self._running: str | None = None
        self.completed = 0
        self._thread = threading.Thread(target=self._loop, name="deploy-worker", daemon=True)
        self._thread.start()

    def request(self, key: str) -> str:
        """依頼を積む。戻り値は queued（新しく積んだ）か merged（同じリポジトリの待ちにまとめた）。"""
        with self._cond:
            if key in self._pending:
                return "merged"
            self._pending[key] = None
            self._cond.notify_all()
            return "queued"

    def status(self) -> dict:
        with self._cond:
            return {"running": self._running, "pending": list(self._pending), "completed": self.completed}

    def wait_idle(self, timeout: float) -> bool:
        """テスト用。待ちも実行中も無くなるまで待つ。"""
        deadline = time.monotonic() + timeout
        with self._cond:
            while self._pending or self._running is not None:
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
                key, _ = self._pending.popitem(last=False)
                self._running = key
            try:
                self._run(key)
            except Exception:  # 1回の失敗で worker を止めない
                log.exception("run for %s raised", key)
            finally:
                with self._cond:
                    self._running = None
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


def run_command(
    argv: tuple[str, ...] | list[str],
    timeout: float,
    grace: float,
    on_kill: Callable[[str], None] | None = None,
    cwd: str | None = None,
) -> int | None:
    """コマンドを1回走らせ、終了コードを返す。打ち切ったら None。起動できなければ 127。"""
    started = time.monotonic()
    log.info("run: %s", " ".join(argv))
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    try:
        # 新しいセッションで起動し、打ち切るときはプロセスグループごと止める。stdin は渡さない。
        process = subprocess.Popen(list(argv), stdin=subprocess.DEVNULL, cwd=cwd, env=env,
                                   start_new_session=True)
    except OSError as error:
        log.error("could not start %s: %s", argv[0], error)
        return 127
    try:
        code = process.wait(timeout=timeout)
        log.info("finished: exit=%s in %.0fs: %s", code, time.monotonic() - started, " ".join(argv))
        return code
    except subprocess.TimeoutExpired:
        log.error("exceeded %ss; sending SIGTERM: %s", timeout, " ".join(argv))
        _killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=grace)
            # deploy.sh は SIGTERM を受けると段階名つきで通知してから終わる。
            return None
        except subprocess.TimeoutExpired:
            log.error("did not stop in %ss; sending SIGKILL: %s", grace, " ".join(argv))
            _killpg(process.pid, signal.SIGKILL)
            process.wait()
            if on_kill:
                on_kill(
                    f"{os.path.basename(argv[-1])} が上限 {int(timeout)} 秒を超え、停止の合図にも {int(grace)} 秒"
                    "応じなかったので強制終了しました。どの段階で止まったかは `journalctl -u github-webhook` を確認してください。"
                )
            return None


def run_deploy_script(script: str, timeout: float, grace: float, notify: Callable[[str], None],
                      cwd: str | None = None) -> int | None:
    """deploy.sh を1回走らせる（run_command の薄い包み）。"""
    return run_command(("/bin/bash", script), timeout, grace, notify, cwd=cwd)


def _killpg(pid: int, sig: int) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass


def run_target(
    target: Target,
    grace: float,
    notify: Callable[[str], None],
    runner: Callable[..., int | None] = run_command,
) -> list[int | None]:
    """リポジトリの手順を順に回す。途中が失敗しても次の手順へ進む（それまでの本番どおり）。"""
    codes = []
    for step in target.steps:
        code = runner(step.argv, step.timeout, grace, notify if step.notify_on_kill else None)
        if code != 0:
            log.warning("%s: step failed (exit=%s): %s", target.repo,
                        "timeout" if code is None else code, " ".join(step.argv))
        codes.append(code)
    log.info("%s: done %s", target.repo, codes)
    return codes


def default_queue(targets: Mapping[str, Target]) -> DeployQueue:
    notify_script = os.environ.get("DEPLOY_NOTIFY_SCRIPT", f"{PROJECT_ROOT}/scripts/deploy-notify.sh")
    grace = _env_int("DEPLOY_TERM_GRACE_SEC", 30)
    return DeployQueue(lambda key: run_target(
        targets[key], grace, lambda detail: notify_timeout(notify_script, detail)))


def verify_signature(secret: bytes, body: bytes, header: str | None) -> bool:
    if not header or not header.startswith("sha256="):
        return False
    expected = "sha256=" + hmac.new(secret, body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, header)


def parse_payload(body: bytes, content_type: str) -> dict:
    # GitHub の Webhook は application/json と application/x-www-form-urlencoded（payload=...）を選べる。
    # Content-Type が form でも payload= が無ければ JSON として読む（FastAPI の request.json() と同じく寛容に）。
    values = parse_qs(body.decode("utf-8")).get("payload") if content_type.startswith(
        "application/x-www-form-urlencoded") else None
    payload = json.loads(values[0]) if values else json.loads(body or b"{}")
    if not isinstance(payload, dict):
        raise ValueError("payload is not an object")
    return payload


def create_app(
    queue_factory: Callable[[], DeployQueue] | None = None,
    secret: str | None = None,
    path: str | None = None,
    branch_ref: str | None = None,
    owner: str | None = None,
    require_signature: bool | None = None,
    targets: Mapping[str, Target] | None = None,
):
    """ASGI アプリを作る。引数を省いたものは環境変数から読む。"""
    secret = os.environ.get("GITHUB_WEBHOOK_SECRET", "") if secret is None else secret
    path = os.environ.get("GITHUB_WEBHOOK_PATH", "") if path is None else path
    path = path or "/webhook"
    branch_ref = os.environ.get("DEPLOY_BRANCH_REF", "refs/heads/main") if branch_ref is None else branch_ref
    owner = os.environ.get("GITHUB_WEBHOOK_OWNER", "suibari") if owner is None else owner
    if require_signature is None:
        require_signature = _env_flag("GITHUB_WEBHOOK_REQUIRE_SIGNATURE")
    targets = default_targets() if targets is None else targets
    if queue_factory is None:
        queue_factory = lambda: default_queue(targets)  # noqa: E731
    state: dict = {"queue": None}
    lock = threading.Lock()

    def queue() -> DeployQueue:
        with lock:
            if state["queue"] is None:
                state["queue"] = queue_factory()
            return state["queue"]

    # 秘密の値は出さない。有無だけを出す。
    if secret:
        log.info("signature verification enabled (GITHUB_WEBHOOK_SECRET is set); path=%s", path)
    elif require_signature:
        log.error("GITHUB_WEBHOOK_REQUIRE_SIGNATURE is on but GITHUB_WEBHOOK_SECRET is not set; "
                  "every webhook will be refused with 503")
    else:
        log.warning("signature verification is DISABLED (GITHUB_WEBHOOK_SECRET is not set); "
                    "accepting unsigned webhooks on %s. %s", path, SIGNATURE_HELP)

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

        if scope["path"] != path:
            await respond(send, 404, {"error": "not found"})
            return
        if scope["method"] != "POST":
            await respond(send, 405, {"error": "method not allowed"})
            return

        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers", [])}
        body = await read_body(receive)
        if body is None:
            await respond(send, 413, {"error": "body too large"})
            return
        delivery = headers.get("x-github-delivery", "-")
        if secret:
            if not verify_signature(secret.encode(), body, headers.get("x-hub-signature-256")):
                log.warning("rejected a request with a bad or missing signature (%s)", delivery)
                await respond(send, 401, {"error": "bad signature"})
                return
        elif require_signature:
            await respond(send, 503, {"error": "webhook secret is not configured"})
            return
        else:
            log.warning("accepting %s without signature verification. %s", delivery, SIGNATURE_HELP)

        event = headers.get("x-github-event", "")
        if event == "ping":
            await respond(send, 200, {"status": "pong"})
            return
        # GitHub は必ずイベント名を付ける。無いもの（手で叩いた等）は、それまでの本番どおり ref で判定する。
        if event and event != "push":
            await respond(send, 200, {"status": "ignored", "reason": f"event {event}"})
            return
        try:
            payload = parse_payload(body, headers.get("content-type", ""))
        except (ValueError, UnicodeDecodeError):
            await respond(send, 400, {"error": "bad payload"})
            return

        name, reason = route(payload, targets, owner, branch_ref)
        if name is None:
            log.info("ignored %s: %s", delivery, reason)
            await respond(send, 200, {"status": "ignored", "reason": reason})
            return
        result = queue().request(name)
        log.info("push %s to %s (%s): %s", str(payload.get("after") or "")[:7], name, delivery, result)
        await respond(send, 202, {"status": result, "repository": name})

    return app


app = create_app()
