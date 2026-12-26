#!/usr/bin/env python3
"""Tranquil の更新を、バックアップから戻した Nagi PDS で試す（開発機専用）。

  run.py <復元したディレクトリ> --old tranquil-pds:1271f0a2 --new registry.cove.town/tranquil.farm/tranquil-pds:v0.10.0

復元したディレクトリは restic restore の --target（取り出し方は ../README.md）。
本番には触らない。PLC への書き込みは偽の PLC が受け取り、botたんの公開情報がどう変わるかを出す。
終わるとコンテナ・volume・作業ディレクトリを消す（--keep で残す。署名鍵を含むので後で必ず消す）。
"""

import argparse
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
BOT = "did:plc:qcwhrvzx6wmi5hz775uyi6fh"
FAILED = []


def step(text):
    print(f"\n== {text}", flush=True)


def check(ok, text):
    print(f"{'ok' if ok else 'NG'}: {text}", flush=True)
    if not ok:
        FAILED.append(text)


class Rehearsal:
    def __init__(self, restored: Path, work: Path, old: str, new: str):
        self.work, self.old, self.new = work, old, new
        self.stage = restored / "backup/staging"
        prod = restored / "home/suibari/nagi-pds"
        for name in ("dump", "seed", "out"):
            (work / name).mkdir()
        os.link(self.stage / "nagi_pds.dump", work / "dump/pds.dump")
        os.chmod(work / "dump", 0o755)
        os.chmod(work / "seed", 0o755)
        for name in ("compose.yml", "stub.py"):
            shutil.copy(HERE / name, work)
        config = (prod / "config.toml").read_text()
        config, n = re.subn(r"^crawlers = .*$", "crawlers = []", config, flags=re.M)
        if n != 1:
            sys.exit("config.toml の crawlers を空にできません")
        (work / "config.toml").write_text(config)
        os.chmod(work / "config.toml", 0o644)
        self.env = (prod / ".env").read_text().rstrip("\n")
        self.set_image(old)
        self.set_app_env()

    def set_image(self, image):
        self.image = image
        (self.work / ".env").write_text(f"{self.env}\nIMAGE={image}\nHOST_UID={os.getuid()}\n")

    def set_app_env(self, **extra):
        values = {
            "PLC_DIRECTORY_URL": "http://stub:2582",
            "ALLOW_PRIVATE_FETCH": "true",  # 偽の PLC がプライベート IP にいるため。本番では付けない
            "MAIL_FROM_ADDRESS": "noreply@nagi.nexus",
            "MAIL_SMARTHOST_HOST": "stub",
            "MAIL_SMARTHOST_PORT": "2525",
            "MAIL_SMARTHOST_TLS": "none",
            "PRIVACY_POLICY_URL": "https://nagi.suibari.com/privacy",
            "TERMS_OF_SERVICE_URL": "https://nagi.suibari.com/terms",
            "CONTACT_EMAIL": "contact@example.com",
            **extra,
        }
        (self.work / "rehearsal.env").write_text("".join(f"{k}={v}\n" for k, v in values.items()))

    def compose(self, *args, check_=True, **kwargs):
        return subprocess.run(["docker", "compose", "--project-directory", str(self.work), *args],
                              text=True, capture_output=True, check=check_, **kwargs)

    def sql(self, query):
        return self.compose("exec", "-T", "db", "psql", "-U", "tranquil", "-d", "pds", "-qAt",
                            "-v", "ON_ERROR_STOP=1", "-c", query).stdout.strip()

    def url(self):
        container = self.compose("ps", "-q", "app").stdout.strip()
        ip = subprocess.run(["docker", "inspect", "-f",
                             "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", container],
                            text=True, capture_output=True, check=True).stdout.strip()
        return f"http://{ip}:3000"

    def call(self, nsid, body=None, token=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(f"{self.url()}/xrpc/{nsid}", headers=headers,
                                         data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(request, timeout=60) as res:
                return res.status, json.loads(res.read() or b"{}")
        except urllib.error.HTTPError as error:
            raw = error.read()
            try:
                return error.code, json.loads(raw)
            except ValueError:
                return error.code, {}

    def start_app(self, wait=3600):
        """app を作り直し、応答するまでの秒数を返す。落ちたら None。"""
        started = time.monotonic()
        self.compose("up", "-d", "--no-deps", "--force-recreate", "app")
        while time.monotonic() - started < wait:
            # 落ちたコンテナには IP が無いので、応答より先に見る。
            if not self.compose("ps", "-q", "--status", "running", "app").stdout.strip():
                return None
            try:
                if self.call("_health")[0] == 200:
                    return time.monotonic() - started
            except (OSError, ValueError, http.client.HTTPException, subprocess.CalledProcessError):
                pass  # 起動の途中、または確認中に落ちた
            time.sleep(0.5)
        return None

    def lines(self, name):
        path = self.work / "out" / name
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def logs(self):
        result = self.compose("logs", "--no-color", "--no-log-prefix", "app")
        return re.sub(r"\x1b\[[0-9;]*m", "", result.stdout + result.stderr)

    def wait_log(self, text, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if text in self.logs():
                return True
            time.sleep(2)
        return False

    def counts(self):
        return self.sql(
            "select (select count(*) from users), (select count(*) from blobs), "
            f"(select count(*) from records r join users u on u.id = r.repo_id where u.did = '{BOT}'), "
            f"(select repo_root_cid from repos r join users u on u.id = r.user_id where u.did = '{BOT}')")

    # ---- 手順 ----

    def prepare(self):
        step("隔離ネットワークで DB と偽の PLC を起動する")
        self.compose("up", "-d", "--wait", "db")
        started = time.monotonic()
        self.compose("exec", "-T", "db", "pg_restore", "-U", "tranquil", "-d", "pds", "-j", "4",
                     "--no-owner", "/dump/pds.dump")
        self.sql("analyze")
        # 復元した未送信メールを試験の SMTP へ流さない。
        self.sql("delete from comms_queue")
        print(f"DB の復元: {time.monotonic() - started:.0f} 秒、{self.sql('select pg_size_pretty(pg_database_size(current_database()))')}")
        self.dids = self.sql("select did from users where did like 'did:plc:%'").splitlines()
        for did in self.dids:
            request = urllib.request.Request(f"https://plc.directory/{did}/log/audit",
                                             headers={"User-Agent": "pds-upgrade-rehearsal"})
            with urllib.request.urlopen(request, timeout=30) as res:
                (self.work / "seed" / f"{did}.json").write_bytes(res.read())
        self.compose("up", "-d", "stub")
        # 外へ出られないことを確かめられなければ、署名鍵の入った PDS を起動しない。
        probe = ("import socket\n"
                 "for target in (('plc.directory', 443), ('1.1.1.1', 443)):\n"
                 "    try: socket.create_connection(target, 5)\n"
                 "    except OSError: continue\n"
                 "    raise SystemExit('reachable')\n"
                 "print('isolated')")
        result = self.compose("exec", "-T", "stub", "python", "-c", probe, check_=False)
        if result.returncode != 0 or result.stdout.strip() != "isolated":
            raise SystemExit("NG: 試験ネットワークから外へ出られます。中止します")
        print("ok: 試験ネットワークから外へは出られない")

    def upgrade(self):
        step(f"更新前の版で起動する（{self.old}）")
        seconds = self.start_app()
        check(seconds is not None, f"起動（{seconds or 0:.1f} 秒）")
        before = self.counts()
        check(self.call(f"com.atproto.sync.getLatestCommit?did={BOT}")[0] == 200, "botたんの getLatestCommit")
        check(not self.lines("plc-ops.jsonl"), "PLC への書き込みは無い")
        self.compose("stop", "app")

        step(f"更新する（{self.new}）")
        self.set_image(self.new)
        seconds = self.start_app()
        check(seconds is not None, f"起動（コンテナの作り直しから応答まで {seconds or 0:.1f} 秒）")
        if seconds is None:
            print(self.logs()[-3000:])
            raise SystemExit(1)
        print(f"版: {self.call('com.atproto.server.describeServer')[1].get('version')}")
        check(self.wait_log("Completed kem keys backfill", 120), "Spaces 用の鍵の追加が完了")
        after = self.counts()
        check(before == after, "アカウント・blob・botたんのレコード数とコミットが変わっていない")
        check(self.call(f"com.atproto.sync.getLatestCommit?did={BOT}")[0] == 200, "botたんの getLatestCommit")

        step("PLC へ送ろうとした書き込み")
        ops = self.lines("plc-ops.jsonl")
        check(sorted(o["did"] for o in ops) == sorted(self.dids), f"1アカウントに1件ずつ（{len(ops)} 件）")
        for did in self.dids:
            seeded = json.loads((self.work / "seed" / f"{did}.json").read_text())[-1]
            for op in (o["operation"] for o in ops if o["did"] == did):
                old = seeded["operation"]
                added = {k: v for k, v in op["verificationMethods"].items()
                         if old["verificationMethods"].get(k) != v}
                same = all(op[k] == old[k] for k in ("rotationKeys", "alsoKnownAs", "services"))
                kept = all(op["verificationMethods"].get(k) == v for k, v in old["verificationMethods"].items())
                check(same and kept and list(added) == ["atproto_kem"] and op["prev"] == seeded["cid"],
                      f"{'botたん' if did == BOT else '管理用アカウント'}: 変わるのは atproto_kem の追加だけ")

        step("再起動しても書き込みが増えない")
        seconds = self.start_app()
        check(seconds is not None, f"起動（{seconds or 0:.1f} 秒）")
        time.sleep(15)
        check(len(self.lines("plc-ops.jsonl")) == len(ops), "PLC への書き込みは増えていない")

    def verification_code(self, count):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            mails = self.lines("mail.jsonl")
            if len(mails) > count:
                return mails[-1]
            time.sleep(1)
        return None

    def signup(self):
        import email
        import email.policy
        password = secrets.token_urlsafe(18)

        step("招待制: コードなしの登録は拒否される")
        body = {"handle": "rehearsal-a.nagi.nexus", "email": "a@example.com", "password": password}
        status, res = self.call("com.atproto.server.createAccount", body)
        check(status == 400 and res.get("error") == "InviteCodeRequired", f"{status} {res.get('error')}")

        step("registration.sh で開放する")
        self.registration_script()

        step("開放中: 登録・認証ゲート・確認コード")
        count = len(self.lines("mail.jsonl"))
        status, account = self.call("com.atproto.server.createAccount", body)
        check(status == 200, f"コードなしで登録できる（{status} {account.get('error', '')}）")
        if status != 200:
            return
        login = {"identifier": body["handle"], "password": password}
        record = {"repo": account["did"], "collection": "app.bsky.feed.post",
                  "record": {"$type": "app.bsky.feed.post", "text": "rehearsal", "createdAt": "2026-12-17T00:00:00Z"}}
        check(self.call("com.atproto.server.createSession", login)[0] >= 400, "認証前はログインできない")
        status, res = self.call("com.atproto.repo.createRecord", record, account["accessJwt"])
        check(status >= 400, f"認証前は投稿できない（{status} {res.get('error')}）")
        raw = self.verification_code(count)
        check(raw is not None, "確認メールが届く")
        if raw is None:
            return
        part = email.message_from_string(raw, policy=email.policy.default).get_body(("plain", "html"))
        text = part.get_content()
        codes = [c for c in re.findall(r"[A-Za-z0-9_-]{8,}(?:-[A-Za-z0-9_-]+)*", text) if any(ch.isdigit() for ch in c)]
        confirmed = False
        for code in sorted(set(codes), key=len, reverse=True):
            if self.call("com.atproto.server.confirmSignup",
                         {"did": account["did"], "verificationCode": code})[0] == 200:
                confirmed = True
                break
        check(confirmed, "メールのコードで認証できる")
        status, session = self.call("com.atproto.server.createSession", login)
        check(status == 200, "認証後はログインできる")
        if status == 200:
            check(self.call("com.atproto.repo.createRecord", record, session["accessJwt"])[0] == 200, "認証後は投稿できる")

        step("botたんの書き込み（試験 DB だけ、パスワードを試験用に差し替える）")
        self.sql("update users set password_hash = (select password_hash from users where did = "
                 f"'{account['did']}') where did = '{BOT}'")
        status, session = self.call("com.atproto.server.createSession", {"identifier": BOT, "password": password})
        check(status == 200, f"ログイン（{status} {session.get('error', '')}）")
        if status == 200:
            times = []
            for _ in range(3):
                started = time.monotonic()
                status, _res = self.call("com.atproto.repo.createRecord", {**record, "repo": BOT}, session["accessJwt"])
                times.append(time.monotonic() - started)
                check(status == 200, f"投稿（{times[-1]:.2f} 秒）")

        step("見張りの集計を、本物の DB で読む")
        sys.path.insert(0, str(HERE.parent))
        sys.dont_write_bytecode = True
        import signup_watch
        stats = signup_watch.read_stats(self.compose("ps", "-q", "db").stdout.strip())
        print(signup_watch.describe(stats, signup_watch.read_invite_required(self.url())))
        check(stats["new_1h"] == 1 and stats["unverified"] == 0 and stats["mail_24h"] >= 1, "登録1件を数えている")

        step("registration.sh で招待制へ戻す")
        self.script("close", expect=0)
        status, res = self.call("com.atproto.server.createAccount",
                                {**body, "handle": "rehearsal-b.nagi.nexus", "email": "b@example.com"})
        check(status == 400 and res.get("error") == "InviteCodeRequired", f"コードなしの登録は拒否される（{status}）")
        check(self.call("com.atproto.server.createSession", login)[0] == 200, "既存の利用者はログインできる")

    def script(self, *args, expect):
        bin_ = self.work / "bin"
        bin_.mkdir(exist_ok=True)
        (bin_ / "systemctl").write_text("#!/bin/sh\nexit 0\n")
        os.chmod(bin_ / "systemctl", 0o755)
        result = subprocess.run([str(HERE.parent / "registration.sh"), *args], text=True, capture_output=True,
                                env={**os.environ, "PATH": f"{bin_}:{os.environ['PATH']}",
                                     "NAGI_PDS_DIR": str(self.work), "NAGI_PDS_URL": self.url()})
        print("\n".join(line for line in (result.stdout + result.stderr).splitlines() if "Container" not in line))
        check(result.returncode == expect, f"registration.sh {' '.join(args)} の終了コード {result.returncode}")

    def registration_script(self):
        # ユーザー名とパスワードが無いので、前提の確認で止まる。
        self.script("open", "--apply", expect=1)
        self.script("status", expect=0)
        # 前提をそろえて開放し、その後メールを受け取れる設定に戻す（招待制の設定は config.toml に残る）。
        self.set_app_env(MAIL_SMARTHOST_TLS="implicit", MAIL_SMARTHOST_USERNAME="resend",
                         MAIL_SMARTHOST_PASSWORD="rehearsal")
        self.start_app()
        self.script("open", expect=0)
        self.script("open", "--apply", expect=0)
        self.set_app_env()
        self.start_app()

    def rollback(self):
        step(f"DB を戻さずに前の版へ戻すとどうなるか（{self.old}）")
        self.set_image(self.old)
        seconds = self.start_app(wait=60)
        print("前の版は起動する（動作は保証されない）" if seconds is not None
              else "前の版は起動しない。戻すには更新直前の DB が要る")
        for line in self.logs().splitlines():
            if re.search(r"Fatal error|was previously applied", line, re.I):
                print(f"  {line[:200]}")
                break

    def close(self):
        self.compose("down", "-v", "--timeout", "5", check_=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("restored", type=Path)
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", required=True)
    parser.add_argument("--keep", action="store_true")
    args = parser.parse_args()
    # dump をハードリンクするので、復元先と同じディスクに作る。
    work = Path(tempfile.mkdtemp(prefix="rehearsal-work.", dir=args.restored))
    rehearsal = None
    try:
        rehearsal = Rehearsal(args.restored.resolve(), work.resolve(), args.old, args.new)
        rehearsal.close()  # 前回の残りがあれば消す
        rehearsal.prepare()
        rehearsal.upgrade()
        rehearsal.signup()
        rehearsal.rollback()
    except subprocess.CalledProcessError as error:
        check(False, f"コマンドが失敗: {error.cmd[-3:]}\n{(error.stderr or '')[-1500:]}")
    finally:
        if args.keep:
            print(f"\n--keep: {work} とコンテナを残しました（署名鍵を含む。確認後に消すこと）")
        else:
            if rehearsal:
                rehearsal.close()
            shutil.rmtree(work, ignore_errors=True)
    step("結果")
    print("更新試験: 成功" if not FAILED else "更新試験: 問題あり\n" + "\n".join(f"- {t}" for t in FAILED))
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
