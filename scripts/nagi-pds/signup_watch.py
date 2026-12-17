#!/usr/bin/env python3
"""Nagi PDS（pds.nagi.nexus）の新規登録を見張る。

systemd timer（nagi-pds-signup-watch.timer）から10分ごとに root で呼ばれる。DB は読み取り専用の
トランザクションで集計だけを読む。しきい値を超えたら Discord へ知らせ、1日1回は集計を送る。
登録の停止はしない（scripts/nagi-pds/registration.sh close を手で実行する）。

通知とログには件数だけを出す。メールアドレス・ハンドル・DID は読まない。

  signup_watch.py            集計して、必要なら通知する
  signup_watch.py --print    集計を表示するだけ（通知も状態の保存もしない）
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import urllib.request

JST = timezone(timedelta(hours=9))
GIB = 1024**3

# 認証済みかどうかは PDS の has_verified_comms_channel と同じく、どれか1つの連絡先で見る。
SQL = """
begin read only;
set local statement_timeout = '30s';
with u as (
  select created_at,
         (email_verified or discord_verified or telegram_verified or signal_verified) as verified
  from users
), m as (
  select status::text as status, created_at, updated_at, scheduled_for from comms_queue
  where created_at > now() - interval '24 hours'
)
select json_build_object(
  'accounts', (select count(*) from u),
  'unverified', (select count(*) from u where not verified),
  'new_1h', (select count(*) from u where created_at > now() - interval '1 hour'),
  'new_24h', (select count(*) from u where created_at > now() - interval '24 hours'),
  'new_24h_unverified',
    (select count(*) from u where created_at > now() - interval '24 hours' and not verified),
  'mail_24h', (select count(*) from m where status = 'sent'),
  'mail_failed_24h', (select count(*) from m where status = 'failed'),
  'mail_stuck', (select count(*) from m where status in ('pending', 'processing')
     and scheduled_for < now() - interval '15 minutes'),
  'blob_bytes_24h', (select coalesce(sum(size_bytes), 0) from blobs
     where created_at > now() - interval '24 hours'),
  'blob_bytes', (select coalesce(sum(size_bytes), 0) from blobs)
);
commit;
"""

KEYS = (
    "accounts", "unverified", "new_1h", "new_24h", "new_24h_unverified",
    "mail_24h", "mail_failed_24h", "mail_stuck", "blob_bytes_24h", "blob_bytes",
)


@dataclass(frozen=True)
class Limits:
    new_1h: int = 10
    new_24h: int = 30
    mail_24h: int = 80  # Resend の無料枠は1日100通
    mail_failed_24h: int = 3
    blob_gib_24h: int = 5
    remind_hours: int = 6
    summary_hour: int = 9

    @classmethod
    def from_env(cls, env) -> "Limits":
        values = {}
        for name in cls.__dataclass_fields__:
            raw = env.get(f"NAGI_PDS_WATCH_{name.upper()}", "").strip()
            if not raw:
                continue
            value = int(raw)
            if name == "summary_hour":
                if not 0 <= value <= 23:
                    raise ValueError("NAGI_PDS_WATCH_SUMMARY_HOUR は 0〜23")
            elif value < 1:
                raise ValueError(f"NAGI_PDS_WATCH_{name.upper()} は1以上")
            values[name] = value
        return cls(**values)


def read_stats(container: str) -> dict:
    result = subprocess.run(
        ["docker", "exec", "-i", container, "psql", "-U", "tranquil", "-d", "pds",
         "-qAt", "-v", "ON_ERROR_STOP=1"],
        input=SQL, capture_output=True, text=True, timeout=60, check=True,
    )
    stats = json.loads(result.stdout.strip())
    return {key: int(stats[key]) for key in KEYS}


def read_invite_required(url: str) -> bool:
    with urllib.request.urlopen(f"{url}/xrpc/com.atproto.server.describeServer", timeout=10) as res:
        value = json.load(res)["inviteCodeRequired"]
    if not isinstance(value, bool):
        raise ValueError("inviteCodeRequired が真偽値ではありません")
    return value


def find_alerts(stats: dict, limits: Limits) -> dict[str, str]:
    """いま超えているしきい値。しきい値ちょうどで知らせる。"""
    alerts = {}
    if stats["new_1h"] >= limits.new_1h:
        alerts["new_1h"] = f"1時間の新規登録が {stats['new_1h']} 件（しきい値 {limits.new_1h}）"
    if stats["new_24h"] >= limits.new_24h:
        alerts["new_24h"] = f"24時間の新規登録が {stats['new_24h']} 件（しきい値 {limits.new_24h}）"
    if stats["mail_24h"] >= limits.mail_24h:
        alerts["mail_24h"] = f"24時間のメール送信が {stats['mail_24h']} 通（しきい値 {limits.mail_24h}）"
    if stats["mail_failed_24h"] >= limits.mail_failed_24h:
        alerts["mail_failed"] = (
            f"24時間のメール送信失敗が {stats['mail_failed_24h']} 通（しきい値 {limits.mail_failed_24h}）。"
            "確認コードが届いていない可能性があります"
        )
    if stats["mail_stuck"] > 0:
        alerts["mail_stuck"] = f"15分以上送られていないメールが {stats['mail_stuck']} 通"
    if stats["blob_bytes_24h"] >= limits.blob_gib_24h * GIB:
        alerts["blob"] = (
            f"24時間のファイル追加が {stats['blob_bytes_24h'] / GIB:.1f} GiB（しきい値 {limits.blob_gib_24h}）"
        )
    return alerts


def describe(stats: dict, invite_required: bool) -> str:
    return "\n".join([
        f"登録: {'招待制' if invite_required else '開放中'}",
        f"新規: 1時間 {stats['new_1h']} 件 / 24時間 {stats['new_24h']} 件"
        f"（うち未認証 {stats['new_24h_unverified']} 件）",
        f"アカウント: {stats['accounts']} 件（未認証 {stats['unverified']} 件）",
        f"メール: 24時間 {stats['mail_24h']} 通、失敗 {stats['mail_failed_24h']} 通",
        f"ファイル: {stats['blob_bytes'] / GIB:.1f} GiB（24時間 +{stats['blob_bytes_24h'] / GIB:.1f} GiB）",
    ])


def due_alerts(alerts: dict, state: dict, now: datetime, limits: Limits) -> dict[str, str]:
    """初めて超えたものと、前の通知から remind_hours たったものだけを残す。"""
    sent = state.get("alerted", {})
    remind = limits.remind_hours * 3600
    return {
        key: text for key, text in alerts.items()
        if key not in sent or now.timestamp() - sent[key] >= remind
    }


def summary_due(state: dict, now: datetime, limits: Limits) -> bool:
    local = now.astimezone(JST)
    return local.hour >= limits.summary_hour and state.get("summary_date") != local.date().isoformat()


def load_state(path: Path) -> dict:
    try:
        state = json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return state if isinstance(state, dict) else {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as file:
        json.dump(state, file)
    os.replace(file.name, path)


def notify(webhook: str, message: str) -> None:
    request = urllib.request.Request(
        webhook,
        data=json.dumps({"content": message[:1900], "allowed_mentions": {"parse": []}}).encode(),
        # 既定の Python-urllib は Cloudflare に弾かれることがある。
        headers={"Content-Type": "application/json", "User-Agent": "nagi-pds-watch/1.0"},
    )
    with urllib.request.urlopen(request, timeout=15):
        pass


def run(env, now: datetime, *, stats_reader=read_stats, invite_reader=read_invite_required,
        notifier=notify, print_only: bool = False) -> int:
    limits = Limits.from_env(env)
    container = env.get("NAGI_PDS_DB_CONTAINER", "nagi-pds-db-1")
    url = env.get("NAGI_PDS_URL", "http://127.0.0.1:3800")
    webhook = env.get("NAGI_PDS_DISCORD_WEBHOOK_URL", "").strip()
    state_path = Path(env.get("NAGI_PDS_WATCH_STATE", "/var/lib/nagi-pds-watch/state.json"))

    stats, invite_required, read_error = None, None, None
    try:
        stats = stats_reader(container)
        invite_required = invite_reader(url)
    except Exception as error:  # 読めないこと自体を知らせる
        # psql や docker の本文は出さない（接続情報やデータが混ざりうる）。
        read_error = type(error).__name__

    if print_only:
        if read_error:
            print(f"[ERROR][NAGI_PDS_WATCH] 集計を読めません: {read_error}", file=sys.stderr)
            return 1
        print(describe(stats, invite_required))
        for text in find_alerts(stats, limits).values():
            print(f"⚠️ {text}")
        return 0

    state = load_state(state_path)
    if read_error:
        # PDS の再起動に重なっただけの1回目は見送り、2回続いたら知らせる。
        state["failures"] = state.get("failures", 0) + 1
        alerts = {}
        if state["failures"] >= 2:
            alerts["read"] = "PDS の状態を読めません。新規登録の見張りが止まっています"
        # 読めない間は、ほかの超過が続いているか分からないので通知済みの記録を残す。
        keep = set(state.get("alerted", {}))
    else:
        state["failures"] = 0
        alerts = find_alerts(stats, limits)
        keep = set(alerts)
    state["alerted"] = {k: v for k, v in state.get("alerted", {}).items() if k in keep}

    due = due_alerts(alerts, state, now, limits)
    body = describe(stats, invite_required) if stats and not read_error else ""
    messages = []
    if due:
        lines = [f"⚠️ **Nagi PDS の見張り**", *(f"- {text}" for text in due.values())]
        if body:
            lines += ["", body]
        if invite_required is False:
            lines += ["", "いたずら登録なら、本番機で招待制へ戻す: "
                      "`sudo scripts/nagi-pds/registration.sh close`"]
        messages.append(("alert", "\n".join(lines)))
    if not read_error and summary_due(state, now, limits):
        messages.append(("summary", f"📊 **Nagi PDS の1日の集計**\n{body}"))

    print(f"[INFO][NAGI_PDS_WATCH] {json.dumps({'stats': stats, 'alerts': sorted(alerts)})}")
    exit_code = 0
    if messages and not webhook:
        print("[ERROR][NAGI_PDS_WATCH] NAGI_PDS_DISCORD_WEBHOOK_URL が未設定で通知できません", file=sys.stderr)
        exit_code = 1
    elif messages:
        for kind, message in messages:
            try:
                notifier(webhook, message)
            except Exception as error:
                # 例外の本文に webhook の URL が入りうるので型だけ出す。送れなければ次の回で送り直す。
                print(f"[ERROR][NAGI_PDS_WATCH] 通知に失敗: {type(error).__name__}", file=sys.stderr)
                exit_code = 1
                continue
            if kind == "alert":
                state["alerted"].update({key: now.timestamp() for key in due})
            else:
                state["summary_date"] = now.astimezone(JST).date().isoformat()
    save_state(state_path, state)
    return exit_code


def main() -> int:
    parser = argparse.ArgumentParser(description="Nagi PDS の新規登録を見張る")
    parser.add_argument("--print", action="store_true", dest="print_only",
                        help="集計を表示するだけ（通知しない）")
    args = parser.parse_args()
    return run(os.environ, datetime.now(timezone.utc), print_only=args.print_only)


if __name__ == "__main__":
    sys.exit(main())
