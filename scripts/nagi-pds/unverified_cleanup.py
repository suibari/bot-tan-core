#!/usr/bin/env python3
"""Nagi PDS（pds.nagi.nexus）の未認証アカウントを、作成から24時間を過ぎたら消す（#339）。

systemd（nagi-pds-unverified-cleanup.service）から、見張りの timer に続けて10分ごとに root で呼ばれる。
**既定は「消す予定」を Discord へ知らせるだけで、何も消さない。** 実際に消すのは
/etc/nagi-pds-watch/env で NAGI_PDS_CLEANUP_DELETE=true にしたときだけ。

  unverified_cleanup.py             設定どおりに動く（既定は通知だけ）
  unverified_cleanup.py --dry-run   設定にかかわらず「消す予定」を知らせるだけ
  unverified_cleanup.py --print     対象を表示するだけ（通知も削除も状態の保存もしない）

消すのは、次のすべてに当てはまるアカウント。
  - 作成から NAGI_PDS_CLEANUP_GRACE_HOURS（既定24）時間を超えている
  - メール・Discord・Telegram・Signal のどれも認証していない
  - is_admin でない。NAGI_PDS_CLEANUP_KEEP_DIDS と botたんの DID に入っていない
  - 停止（deactivated）・テイクダウン・移行（migrated_to_pds）・委任（account_delegations）のどれでもない
1回に消すのは NAGI_PDS_CLEANUP_MAX_PER_RUN（既定5）件まで。残りは次の回に回す。
消す直前に1件ずつ DB を読み直し、上の条件から外れていれば消さない。

削除は Tranquil の管理API（com.atproto.admin.deleteAccount）で行う。DB へは書き込まない。
SQL はメールアドレスの列を読まない。
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

JST = timezone(timedelta(hours=9))
TAG = "[NAGI_PDS_CLEANUP]"
# botたん。除外リストの書き忘れがあっても消さない。
BUILTIN_KEEP = frozenset({"did:plc:qcwhrvzx6wmi5hz775uyi6fh"})
DID_PATTERN = re.compile(r"^did:(plc:[a-z2-7]{24}|web:[A-Za-z0-9.%:-]+)$")
MAX_PER_RUN_LIMIT = 20
REMIND_HOURS = 6
KEEP_DELETED_DAYS = 90
# Discord は1通2000字まで。ハンドルが長くても収まるよう、1通に並べる件数を絞る。
ITEMS_PER_MESSAGE = 5

# 認証済みかどうかは、Tranquil の has_any_verified（ログインの認証ゲート）と同じ4列で見る。
# メールアドレス（users.email）は読まない。
COLUMNS = """
    u.did, u.handle, extract(epoch from u.created_at)::float8 as created,
    u.email_verified, u.discord_verified, u.telegram_verified, u.signal_verified,
    u.is_admin,
    u.deactivated_at is not null as deactivated,
    u.takedown_ref is not null as takendown,
    u.migrated_to_pds is not null as migrated,
    exists (select 1 from account_delegations d
            where d.delegated_did = u.did and d.revoked_at is null) as delegated
"""

# Tranquil の更新で連絡先の種類が増えると、その手段で認証した人を未認証と取り違える。
# users の *_verified 列が知っている4つと違えば、何もせずに止める（VERIFIED_COLUMNS）。
VERIFIED_COLUMNS = ("discord_verified", "email_verified", "signal_verified", "telegram_verified")

CANDIDATES_SQL = f"""
begin read only;
set local statement_timeout = '30s';
select json_build_object(
  'verified_columns', (select coalesce(json_agg(column_name::text order by column_name::text), '[]'::json)
     from information_schema.columns
     where table_schema = current_schema() and table_name = 'users' and column_name like '%\\_verified'),
  'accounts', (select coalesce(json_agg(a order by a.created, a.did), '[]'::json) from (
     select {COLUMNS}
     from users u
     where not (u.email_verified or u.discord_verified or u.telegram_verified or u.signal_verified)
  ) a)
);
commit;
"""

# :'did' は psql が文字列リテラルとして埋め込む（-v did=...）。
ACCOUNT_SQL = f"""
begin read only;
set local statement_timeout = '30s';
select coalesce((select row_to_json(a) from (
  select {COLUMNS}
  from users u
  where u.did = :'did'
) a), 'null'::json);
commit;
"""

BOOL_FIELDS = (
    "email_verified", "discord_verified", "telegram_verified", "signal_verified",
    "is_admin", "deactivated", "takendown", "migrated", "delegated",
)


class ConfigError(ValueError):
    pass


class SchemaChanged(RuntimeError):
    """Tranquil の認証の列が、このスクリプトの知っている形と違う。"""


class AdminError(RuntimeError):
    """管理APIが拒否した（削除されていないことが確か）。"""


@dataclass(frozen=True)
class Account:
    did: str
    handle: str
    created_at: datetime
    email_verified: bool = False
    discord_verified: bool = False
    telegram_verified: bool = False
    signal_verified: bool = False
    is_admin: bool = False
    deactivated: bool = False
    takendown: bool = False
    migrated: bool = False
    delegated: bool = False

    @classmethod
    def from_row(cls, row: dict) -> "Account":
        values = {}
        for name in BOOL_FIELDS:
            value = row[name]
            if not isinstance(value, bool):
                raise ValueError(f"{name} が真偽値ではありません")
            values[name] = value
        if not isinstance(row["did"], str) or not isinstance(row["handle"], str):
            raise ValueError("did・handle が文字列ではありません")
        created = datetime.fromtimestamp(float(row["created"]), timezone.utc)
        return cls(did=row["did"], handle=row["handle"], created_at=created, **values)

    @property
    def verified(self) -> bool:
        return self.email_verified or self.discord_verified or self.telegram_verified or self.signal_verified


@dataclass(frozen=True)
class Config:
    delete: bool
    grace: timedelta
    max_per_run: int
    keep_dids: frozenset[str]
    admin_identifier: str
    admin_password: str
    webhook: str
    container: str
    url: str
    state_path: Path

    @classmethod
    def from_env(cls, env) -> "Config":
        def get(name: str) -> str:
            return env.get(name, "").strip()

        raw_delete = get("NAGI_PDS_CLEANUP_DELETE").lower()
        if raw_delete not in ("", "false", "true"):
            # 「yes」「1」などの書き間違いは、消す側にも消さない側にも倒さず止める。
            raise ConfigError("NAGI_PDS_CLEANUP_DELETE は true か false（空なら false）")

        def positive(name: str, default: int, upper: int | None = None) -> int:
            raw = get(name)
            if not raw:
                return default
            try:
                value = int(raw)
            except ValueError:
                raise ConfigError(f"{name} は整数") from None
            if value < 1 or (upper is not None and value > upper):
                raise ConfigError(f"{name} は1以上{f'{upper}以下' if upper else ''}")
            return value

        keep = set()
        for token in re.split(r"[\s,]+", get("NAGI_PDS_CLEANUP_KEEP_DIDS")):
            if not token:
                continue
            if not DID_PATTERN.match(token):
                # ハンドルを書いてしまったときなど。読めない除外リストのまま消さない。
                raise ConfigError(f"NAGI_PDS_CLEANUP_KEEP_DIDS に DID でない値があります: {token[:40]}")
            keep.add(token)

        return cls(
            delete=raw_delete == "true",
            grace=timedelta(hours=positive("NAGI_PDS_CLEANUP_GRACE_HOURS", 24)),
            max_per_run=positive("NAGI_PDS_CLEANUP_MAX_PER_RUN", 5, MAX_PER_RUN_LIMIT),
            keep_dids=frozenset(keep),
            admin_identifier=get("NAGI_PDS_CLEANUP_ADMIN_IDENTIFIER"),
            admin_password=env.get("NAGI_PDS_CLEANUP_ADMIN_PASSWORD", ""),
            webhook=get("NAGI_PDS_DISCORD_WEBHOOK_URL"),
            container=env.get("NAGI_PDS_DB_CONTAINER", "nagi-pds-db-1"),
            url=env.get("NAGI_PDS_URL", "http://127.0.0.1:3800").rstrip("/"),
            state_path=Path(env.get("NAGI_PDS_CLEANUP_STATE", "/var/lib/nagi-pds-watch/cleanup.json")),
        )

    def delete_blockers(self) -> list[str]:
        """実削除を有効にしたのに足りないもの。1つでもあれば何も消さない。"""
        missing = []
        if not self.keep_dids:
            missing.append("NAGI_PDS_CLEANUP_KEEP_DIDS（botたん・管理用・テスト用の DID）")
        if not self.admin_identifier:
            missing.append("NAGI_PDS_CLEANUP_ADMIN_IDENTIFIER")
        if not self.admin_password:
            missing.append("NAGI_PDS_CLEANUP_ADMIN_PASSWORD")
        if not self.webhook:
            missing.append("NAGI_PDS_DISCORD_WEBHOOK_URL（消したことを知らせる先）")
        return missing


def skip_reason(account: Account, config: Config, now: datetime) -> str | None:
    """消さない理由。None なら消してよい。"""
    if account.verified:
        return "認証済み"
    if account.is_admin:
        return "is_admin"
    if account.did in config.keep_dids or account.did in BUILTIN_KEEP:
        return "除外リスト"
    if account.deactivated:
        return "停止中（移行の途中を含む）"
    if account.takendown:
        return "テイクダウン済み"
    if account.migrated:
        return "移行済み"
    if account.delegated:
        return "委任アカウント"
    if now - account.created_at <= config.grace:
        return "猶予の時間内"
    return None


# ---- 読み取り（DB は読むだけ） ----

def psql(container: str, sql: str, variables: dict[str, str] | None = None):
    args = ["docker", "exec", "-i", container, "psql", "-U", "tranquil", "-d", "pds",
            "-qAt", "-v", "ON_ERROR_STOP=1"]
    for name, value in (variables or {}).items():
        args += ["-v", f"{name}={value}"]
    result = subprocess.run(args, input=sql, capture_output=True, text=True, timeout=60, check=True)
    return json.loads(result.stdout.strip())


def check_verified_columns(columns) -> None:
    if sorted(columns) != sorted(VERIFIED_COLUMNS):
        raise SchemaChanged("users の認証の列が想定と違います（" + "、".join(map(str, columns)) +
                            "）。Tranquil の更新を確かめ、unverified_cleanup.py を直すまで止めます")


def read_candidates(container: str) -> list[Account]:
    result = psql(container, CANDIDATES_SQL)
    check_verified_columns(result["verified_columns"])
    return [Account.from_row(row) for row in result["accounts"]]


def read_account(container: str, did: str) -> Account | None:
    if not DID_PATTERN.match(did):
        raise ValueError("DID の形ではありません")
    row = psql(container, ACCOUNT_SQL, {"did": did})
    return None if row is None else Account.from_row(row)


# ---- 管理API ----

def xrpc(url: str, nsid: str, body: dict, token: str | None = None) -> dict:
    headers = {"Content-Type": "application/json", "User-Agent": "nagi-pds-cleanup/1.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(f"{url}/xrpc/{nsid}", data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as res:
            raw = res.read()
    except urllib.error.HTTPError as error:
        # PDS が答えを返した＝処理されなかったことが確か。本文からはエラー名だけを出す。
        try:
            name = json.loads(error.read()).get("error", "")
        except (ValueError, AttributeError, OSError):
            name = ""
        raise AdminError(f"{nsid}: HTTP {error.code} {str(name)[:60]}".rstrip()) from None
    return json.loads(raw) if raw else {}


class AdminClient:
    """管理用アカウントのパスワードでセッションを作り、管理APIを呼ぶ。"""

    def __init__(self, url: str, identifier: str, password: str):
        self.url = url
        session = xrpc(url, "com.atproto.server.createSession",
                       {"identifier": identifier, "password": password})
        self.access = session.get("accessJwt")
        self.did = session.get("did")
        if not self.access or not self.did:
            raise AdminError("createSession の応答にトークンがありません")

    def delete(self, did: str) -> None:
        xrpc(self.url, "com.atproto.admin.deleteAccount", {"did": did}, self.access)

    def close(self) -> None:
        # Tranquil（v0.10.0）の deleteSession はアクセストークンで呼び、そのセッションを消す。
        try:
            xrpc(self.url, "com.atproto.server.deleteSession", {}, self.access)
        except Exception:
            pass  # 残ってもアクセストークンは2時間で切れる


# ---- 状態と通知 ----

def load_state(path: Path) -> dict:
    try:
        state = json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return state if isinstance(state, dict) else {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as file:
        json.dump(state, file, ensure_ascii=False, indent=1)
        file.flush()
        os.fsync(file.fileno())
    os.replace(file.name, path)


def notify(webhook: str, message: str) -> None:
    request = urllib.request.Request(
        webhook,
        data=json.dumps({"content": message[:1900], "allowed_mentions": {"parse": []}}).encode(),
        headers={"Content-Type": "application/json", "User-Agent": "nagi-pds-watch/1.0"},
    )
    with urllib.request.urlopen(request, timeout=15):
        pass


def jst(value: datetime) -> str:
    return value.astimezone(JST).strftime("%Y-%m-%d %H:%M")


def line_for(handle: str, did: str, created: datetime) -> str:
    return f"- `{handle}`（作成 {jst(created)} JST）`{did}`"


def log(text: str, *, error: bool = False) -> None:
    print(f"[{'ERROR' if error else 'INFO'}]{TAG} {text}", file=sys.stderr if error else sys.stdout)


class Run:
    def __init__(self, config: Config, now: datetime, notifier):
        self.config, self.now, self.notifier = config, now, notifier
        self.state = load_state(config.state_path)
        for key in ("planned", "deleted", "errors"):
            if not isinstance(self.state.get(key), dict):
                self.state[key] = {}
        self.exit_code = 0

    def save(self) -> None:
        save_state(self.config.state_path, self.state)

    def send(self, message: str) -> bool:
        if not self.config.webhook:
            log("NAGI_PDS_DISCORD_WEBHOOK_URL が未設定で通知できません", error=True)
            self.exit_code = 1
            return False
        try:
            self.notifier(self.config.webhook, message)
        except Exception as error:
            # 例外の本文に webhook の URL が入りうるので型だけ出す。次の回で送り直す。
            log(f"通知に失敗: {type(error).__name__}", error=True)
            self.exit_code = 1
            return False
        return True

    def report_errors(self, errors: dict[str, str]) -> None:
        """失敗を知らせる。同じ失敗は6時間ごと。直ったものは記録から外す。"""
        sent = {k: v for k, v in self.state["errors"].items() if k in errors}
        self.state["errors"] = sent
        due = {k: text for k, text in errors.items()
               if k not in sent or self.now.timestamp() - sent[k] >= REMIND_HOURS * 3600}
        for text in errors.values():
            log(text, error=True)
        if errors:
            self.exit_code = 1
        if due and self.send("\n".join(["⚠️ **Nagi PDS の未認証アカウント掃除**",
                                        *(f"- {t}" for t in due.values()),
                                        "失敗した時点で止め、残りは消していません"])):
            self.state["errors"].update({k: self.now.timestamp() for k in due})

    def notify_deleted(self) -> None:
        pending = {did: v for did, v in self.state["deleted"].items() if not v.get("notified")}
        if not pending:
            return
        items = list(pending.items())
        for start in range(0, len(items), ITEMS_PER_MESSAGE):
            group = items[start:start + ITEMS_PER_MESSAGE]
            lines = ["🧹 **Nagi PDS: 未認証アカウントを削除しました**"]
            for did, item in group:
                created = datetime.fromtimestamp(item["created"], timezone.utc)
                note = "（応答が無かったが、消えていることを確認）" if item.get("uncertain") else ""
                lines.append(line_for(item["handle"], did, created) + note)
            lines.append("誤りなら README の「誤って消したとき」を見てください")
            if not self.send("\n".join(lines)):
                return
            for _did, item in group:
                item["notified"] = True

    def prune(self, eligible_dids: set[str]) -> None:
        # 予定の通知済み：もう対象でない（認証した・消えた）ものは忘れる。また対象になれば知らせ直す。
        self.state["planned"] = {k: v for k, v in self.state["planned"].items() if k in eligible_dids}
        limit = self.now.timestamp() - KEEP_DELETED_DAYS * 86400
        self.state["deleted"] = {k: v for k, v in self.state["deleted"].items()
                                 if not v.get("notified") or v.get("deleted_at", 0) >= limit}


def describe_config(config: Config, delete: bool) -> str:
    return (f"動作: {'実削除' if delete else '通知のみ（何も消さない）'}、猶予 "
            f"{int(config.grace.total_seconds() // 3600)} 時間、1回 {config.max_per_run} 件まで、"
            f"除外リスト {len(config.keep_dids)} 件、管理用資格情報 "
            f"{'あり' if config.admin_identifier and config.admin_password else 'なし'}")


def print_only(config: Config, accounts: list[Account], now: datetime) -> int:
    print(describe_config(config, config.delete))
    eligible = [a for a in accounts if skip_reason(a, config, now) is None]
    print(f"未認証 {len(accounts)} 件のうち、消す対象 {len(eligible)} 件")
    for index, account in enumerate(eligible):
        mark = "次の回" if index < config.max_per_run else "その後"
        print(f"  [{mark}] {account.handle}  {account.did}  作成 {jst(account.created_at)} JST")
    for account in accounts:
        reason = skip_reason(account, config, now)
        if reason:
            print(f"  [対象外: {reason}] {account.handle}  {account.did}  作成 {jst(account.created_at)} JST")
    if config.delete and config.delete_blockers():
        print("⚠️ 実削除が有効だが、次が足りないので消さない: " + "、".join(config.delete_blockers()))
    return 0


def run(env, now: datetime, *, reader=read_candidates, rechecker=read_account,
        admin_factory=AdminClient, notifier=notify, mode: str = "auto") -> int:
    """mode: auto（設定どおり）/ dry-run（通知だけ）/ print（表示だけ）"""
    try:
        config = Config.from_env(env)
    except ConfigError as error:
        log(f"設定の誤り: {error}。何もしません", error=True)
        return 1

    schema_error = None
    try:
        accounts = reader(config.container)
    except SchemaChanged as error:
        schema_error, accounts = str(error), []
    except Exception as error:
        # psql や docker の本文は出さない（接続情報やデータが混ざりうる）。
        log(f"DB を読めません: {type(error).__name__}。何もしません", error=True)
        return 1

    if mode == "print":
        if schema_error:
            log(schema_error, error=True)
            return 1
        return print_only(config, accounts, now)

    config.state_path.parent.mkdir(parents=True, exist_ok=True)
    with open(config.state_path.with_name(config.state_path.name + ".lock"), "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log("別の掃除が動いているので、この回は見送ります")
            return 0
        current = Run(config, now, notifier)
        if schema_error:
            current.report_errors({"schema": schema_error})
        else:
            delete = config.delete and mode == "auto"
            _run_locked(current, accounts, delete, rechecker, admin_factory)
        current.save()
        return current.exit_code


def _run_locked(current: Run, accounts: list[Account], delete: bool, rechecker, admin_factory) -> None:
    config, now, state = current.config, current.now, current.state
    eligible = [a for a in accounts if skip_reason(a, config, now) is None]
    current.prune({a.did for a in eligible})
    log(json.dumps({"mode": "delete" if delete else "dry-run", "unverified": len(accounts),
                    "eligible": len(eligible)}))

    if not delete:
        if not config.keep_dids:
            log("NAGI_PDS_CLEANUP_KEEP_DIDS が空です。実削除を有効にする前に設定してください")
        current.report_errors({})
        fresh = [a for a in eligible if a.did not in state["planned"]][:config.max_per_run]
        if not fresh:
            return
        later = len(eligible) - len(fresh) - sum(a.did in state["planned"] for a in eligible)
        for start in range(0, len(fresh), ITEMS_PER_MESSAGE):
            group = fresh[start:start + ITEMS_PER_MESSAGE]
            lines = ["🔎 **Nagi PDS: 未認証アカウントの削除予定（通知のみ・まだ消していません）**",
                     *(line_for(a.handle, a.did, a.created_at) for a in group)]
            if start + ITEMS_PER_MESSAGE >= len(fresh):
                if later > 0:
                    lines.append(f"ほか {later} 件は次の回以降に知らせます")
                lines.append(f"実削除を有効にすると1回に {config.max_per_run} 件まで消します。"
                             "残すべきアカウントがあれば NAGI_PDS_CLEANUP_KEEP_DIDS に DID を足してください")
            if not current.send("\n".join(lines)):
                return
            state["planned"].update({a.did: now.timestamp() for a in group})
        return

    # ---- 実削除 ----
    blockers = config.delete_blockers()
    if blockers:
        current.report_errors({"config": "実削除が有効だが、次が未設定: " + "、".join(blockers)})
        return
    # 前の回で消したが通知できなかった分を先に知らせる。
    current.notify_deleted()
    current.save()
    targets = eligible[:config.max_per_run]
    if not targets:
        current.report_errors({})
        return

    errors: dict[str, str] = {}
    failed_at = state.get("session_failed_at")
    if isinstance(failed_at, (int, float)) and now.timestamp() - failed_at < REMIND_HOURS * 3600:
        # メールの 2FA があると、ログインを試すたびに確認コードのメールが出る（Resend の枠を食う）。
        # 失敗したら6時間は試さない。直したらすぐ試したいときは状態ファイルの session_failed_at を消す。
        current.report_errors({"session": state.get("session_error", "管理用アカウントでログインできません")})
        return
    try:
        admin = admin_factory(config.url, config.admin_identifier, config.admin_password)
    except Exception as error:
        detail = str(error) if isinstance(error, AdminError) else type(error).__name__
        state["session_failed_at"] = now.timestamp()
        state["session_error"] = (f"管理用アカウントでログインできません（{detail}）。2FA が有効だと止まります。"
                                  f"{REMIND_HOURS}時間は試し直しません")
        current.report_errors({"session": state["session_error"]})
        return
    state.pop("session_failed_at", None)
    state.pop("session_error", None)

    try:
        for account in targets:
            try:
                latest = rechecker(config.container, account.did)
            except Exception as error:
                errors["recheck"] = f"消す前の再確認で DB を読めません（{type(error).__name__}）"
                break
            if latest is None:
                log(f"{account.did} はもう無いので飛ばします")
                continue
            reason = skip_reason(latest, config, now)
            if reason:
                log(f"{account.did} は再確認で対象外になったので消しません（{reason}）")
                continue
            uncertain = False
            try:
                admin.delete(latest.did)
            except AdminError as error:
                errors["delete"] = f"削除を拒否されました（{error}）"
                break
            except Exception as error:
                # 応答が届かなかった。消えたかどうかを読み直して決める。
                try:
                    gone = rechecker(config.container, latest.did) is None
                except Exception:
                    gone = False
                if not gone:
                    errors["delete"] = f"削除の応答がありません（{type(error).__name__}）"
                    break
                uncertain = True
            state["deleted"][latest.did] = {
                "handle": latest.handle, "created": latest.created_at.timestamp(),
                "deleted_at": now.timestamp(), "notified": False, "uncertain": uncertain,
            }
            # 通知より先に保存する。通知に失敗しても、消した記録は残る。
            current.save()
            log(f"削除: {latest.handle} {latest.did}")
    finally:
        close = getattr(admin, "close", None)
        if close:
            close()

    current.notify_deleted()
    current.save()
    current.report_errors(errors)


def main() -> int:
    parser = argparse.ArgumentParser(description="Nagi PDS の未認証アカウントを掃除する")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--print", action="store_const", const="print", dest="mode",
                       help="対象を表示するだけ（通知・削除・状態の保存をしない）")
    group.add_argument("--dry-run", action="store_const", const="dry-run", dest="mode",
                       help="「消す予定」を知らせるだけ（設定にかかわらず消さない）")
    args = parser.parse_args()
    return run(os.environ, datetime.now(timezone.utc), mode=args.mode or "auto")


if __name__ == "__main__":
    sys.exit(main())
