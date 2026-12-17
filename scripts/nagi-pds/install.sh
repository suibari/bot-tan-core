#!/usr/bin/env bash
# 見張りを本番機へ配置する。root で実行する: sudo scripts/nagi-pds/install.sh
# PDS には触らない。1回目は通知先（/etc/nagi-pds-watch/env）を書いてから、もう一度実行する。
set -euo pipefail
cd "$(dirname "$0")"

install -m 755 signup_watch.py /usr/local/bin/nagi-pds-signup-watch.py
install -m 644 nagi-pds-signup-watch.service nagi-pds-signup-watch.timer /etc/systemd/system/
install -d -m 700 /etc/nagi-pds-watch
[ -f /etc/nagi-pds-watch/env ] || install -m 600 env.example /etc/nagi-pds-watch/env
systemctl daemon-reload

if ! grep -q '^NAGI_PDS_DISCORD_WEBHOOK_URL=.' /etc/nagi-pds-watch/env; then
  echo "/etc/nagi-pds-watch/env に NAGI_PDS_DISCORD_WEBHOOK_URL を書いてから、もう一度実行してください"
  exit 1
fi
/usr/local/bin/nagi-pds-signup-watch.py --print
systemctl enable --now nagi-pds-signup-watch.timer
systemctl list-timers nagi-pds-signup-watch.timer --no-pager
