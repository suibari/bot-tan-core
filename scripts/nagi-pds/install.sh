#!/usr/bin/env bash
# 見張りと未認証アカウントの掃除を本番機へ配置する。root で実行する: sudo scripts/nagi-pds/install.sh
# PDS には触らない。1回目は通知先（/etc/nagi-pds-watch/env）を書いてから、もう一度実行する。
# 掃除は NAGI_PDS_CLEANUP_DELETE=true にしない限り「消す予定」を知らせるだけ（README の「未認証アカウントの掃除」）。
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=/etc/nagi-pds-watch/env

install -m 755 signup_watch.py /usr/local/bin/nagi-pds-signup-watch.py
install -m 755 unverified_cleanup.py /usr/local/bin/nagi-pds-unverified-cleanup.py
install -m 644 nagi-pds-signup-watch.service nagi-pds-signup-watch.timer \
  nagi-pds-unverified-cleanup.service /etc/systemd/system/
install -d -m 700 /etc/nagi-pds-watch
[ -f "$ENV_FILE" ] || install -m 600 env.example "$ENV_FILE"
# 管理用アカウントのパスワードを置くので、既存のファイルも root だけが読めるようにする。
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# 状態ファイルの置き場所。既定は systemd の StateDirectory（/var/lib/nagi-pds-watch）。
state=$(sed -n 's/^NAGI_PDS_CLEANUP_STATE=//p' "$ENV_FILE" | tail -n 1)
state=${state:-/var/lib/nagi-pds-watch/cleanup.json}
install -d -m 700 "$(dirname "$state")"
systemctl daemon-reload

if ! grep -q '^NAGI_PDS_DISCORD_WEBHOOK_URL=.' "$ENV_FILE"; then
  echo "$ENV_FILE に NAGI_PDS_DISCORD_WEBHOOK_URL を書いてから、もう一度実行してください"
  exit 1
fi
if ! grep -q '^NAGI_PDS_CLEANUP_' "$ENV_FILE"; then
  echo "注意: $ENV_FILE に掃除の設定（NAGI_PDS_CLEANUP_*）がありません。既定（通知のみ）で動きます。"
  echo "      env.example の「未認証アカウントの掃除」を写してください。"
fi

/usr/local/bin/nagi-pds-signup-watch.py --print
# env は systemd と同じ読み方で渡す（bash で source するとパスワードの記号が解釈される）。
systemd-run --quiet --wait --pipe --collect -p EnvironmentFile="$ENV_FILE" \
  /usr/bin/python3 /usr/local/bin/nagi-pds-unverified-cleanup.py --print
systemctl enable --now nagi-pds-signup-watch.timer
systemctl list-timers nagi-pds-signup-watch.timer --no-pager
