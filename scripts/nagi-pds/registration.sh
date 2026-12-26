#!/usr/bin/env bash
# Nagi PDS（pds.nagi.nexus）の新規登録を、招待制と開放のあいだで切り替える。本番機で root で実行する。
#
#   sudo scripts/nagi-pds/registration.sh status        いまの状態（変更しない）
#   sudo scripts/nagi-pds/registration.sh close         招待制へ戻す（いたずら登録が来たとき）
#   sudo scripts/nagi-pds/registration.sh open          開放の前提を確かめるだけ（変更しない）
#   sudo scripts/nagi-pds/registration.sh open --apply  前提がそろっていれば開放する
#
# PDS は設定を起動時にしか読まないので、app コンテナを再起動する。その間は botたんの書き込みも止まる。
# 既存の利用者には影響しない。招待制へ戻しても、すでに作られたアカウントは残る。

set -euo pipefail

DIR="${NAGI_PDS_DIR:-/home/suibari/nagi-pds}"
URL="${NAGI_PDS_URL:-http://127.0.0.1:3800}"
WAIT_SECONDS="${NAGI_PDS_WAIT_SECONDS:-180}"
WATCH_TIMER=nagi-pds-signup-watch.timer
CONFIG="$DIR/config.toml"
# この版より前は、利用者が自宅内のアドレスへ中継させられる（SSRF、v0.10.0 で修正）。
MIN_VERSION=0.10.0

die() { echo "NG: $*" >&2; exit 1; }
compose() { docker compose --project-directory "$DIR" "$@"; }
describe() { curl -fsS -m 10 "$URL/xrpc/com.atproto.server.describeServer"; }
field() { jq -r "$1" <<<"$2"; }

configured() {
  # 環境変数は config.toml より優先される。両方にあると close が効かないので許さない。
  if grep -qE '^[[:space:]]*(export[[:space:]]+)?INVITE_CODE_REQUIRED=' "$DIR/.env" 2>/dev/null ||
    grep -qE '^[^#]*INVITE_CODE_REQUIRED' "$DIR/compose.yml"; then
    die ".env か compose.yml の INVITE_CODE_REQUIRED が config.toml を上書きしています。消してください"
  fi
  local lines
  lines="$(grep -cE '^invite_code_required = (true|false)$' "$CONFIG" || true)"
  [ "$lines" = 1 ] || die "$CONFIG の invite_code_required が1行ではありません（$lines 行）"
  sed -nE 's/^invite_code_required = (true|false)$/\1/p' "$CONFIG"
}

# config.toml はファイル単体で bind mount しているので、置き換えず中身だけ書く（inode を保つ）。
write_config() {
  local value="$1" next
  next="$(sed -E "s/^invite_code_required = (true|false)$/invite_code_required = $value/" "$CONFIG")"
  printf '%s\n' "$next" >"$CONFIG"
}

# 起動し直し、describeServer が期待した値を返すまで待つ。
# up ではなく restart を使う。up だと、書きかけの .env や新しいイメージまで一緒に反映される。
restart_and_check() {
  local want="$1" deadline info
  compose restart app || return 1
  deadline=$((SECONDS + WAIT_SECONDS))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if info="$(describe 2>/dev/null)" && [ "$(field .inviteCodeRequired "$info")" = "$want" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

switch_to() {
  local value="$1" before started
  before="$(configured)"
  started="$SECONDS"
  write_config "$value"
  if restart_and_check "$value"; then
    echo "invite_code_required: $before -> $value（$((SECONDS - started)) 秒）"
    return 0
  fi
  if [ "$value" = true ]; then
    # 閉じる側で失敗したら、開いた設定へは戻さない。
    die "招待制の設定は書きましたが、PDS の応答で確かめられません。docker compose logs app を見てください"
  fi
  echo "PDS が期待した状態で起動しないため、元の設定へ戻します" >&2
  write_config "$before"
  restart_and_check "$before" || die "元の設定でも PDS の応答を確かめられません。docker compose logs app を見てください"
  die "開放できませんでした（元の設定に戻しました）"
}

status() {
  local info
  info="$(describe)" || die "PDS が応答しません（$URL）"
  echo "設定ファイル: invite_code_required = $(configured)"
  echo "動作中の PDS: inviteCodeRequired = $(field .inviteCodeRequired "$info")"
  echo "連絡先の認証: channelVerificationRequired = $(field .channelVerificationRequired "$info")"
  echo "Tranquil: $(field .version "$info")"
}

# 開放の前提。足りないものをすべて出す。
preflight() {
  local info version ok=0 env_names
  ng() { echo "NG: $*" >&2; ok=1; }
  info="$(describe)" || die "PDS が応答しません（$URL）"
  version="$(field .version "$info")"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] &&
    [ "$(printf '%s\n%s\n' "$MIN_VERSION" "${BASH_REMATCH[0]}" | sort -V | head -n1)" = "$MIN_VERSION" ] ||
    ng "Tranquil $version には SSRF の修正が入っていません（$MIN_VERSION 以降が必要）"
  [ "$(field .channelVerificationRequired "$info")" = true ] || ng "連絡先の認証ゲートが無効です"
  [ -n "$(field '.links.privacyPolicy // ""' "$info")" ] || ng "プライバシーポリシーの URL が未設定です"
  [ -n "$(field '.links.termsOfService // ""' "$info")" ] || ng "利用規約の URL が未設定です"
  [ -n "$(field '.contact.email // ""' "$info")" ] || ng "問い合わせ先が未設定です"
  # .env に書いただけでは効かないので、動いているコンテナの環境変数を見る（値は出さない）。
  env_names="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \
    "$(compose ps -q app)" | sed -nE 's/^([A-Z_]+)=.+/\1/p')"
  for name in MAIL_FROM_ADDRESS MAIL_SMARTHOST_HOST MAIL_SMARTHOST_USERNAME MAIL_SMARTHOST_PASSWORD; do
    grep -qx "$name" <<<"$env_names" || ng "メール送信の $name が動作中の PDS にありません（確認コードが届きません）"
  done
  systemctl is-active --quiet "$WATCH_TIMER" || ng "見張り（$WATCH_TIMER）が動いていません"
  return "$ok"
}

case "${1:-}" in
status) [ $# = 1 ] || die "引数が多すぎます"; status ;;
close) [ $# = 1 ] || die "引数が多すぎます"; switch_to true ;;
open)
  [ $# -le 2 ] || die "引数が多すぎます"
  [ $# = 1 ] || [ "$2" = --apply ] || die "不明な引数: $2"
  configured >/dev/null
  preflight || die "開放の前提がそろっていません（何も変えていません）"
  if [ "${2:-}" = --apply ]; then
    switch_to false
  else
    echo "前提はそろっています。開放するには --apply を付けてください（何も変えていません）"
  fi
  ;;
*) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
