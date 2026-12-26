#!/usr/bin/env bash
# /usr/local/bin/raspi-backup-notify.sh
# raspi-backup.service が失敗したときに OnFailure から呼ばれ、Discord へ知らせる。
# raspi-backup.sh からは `raspi-backup-notify.sh <unit> warn <本文>` の形で、
# ジョブは成功したが副（Google Drive）が失敗したことの警告にも使う。

set -uo pipefail

CONF=/etc/raspi-backup/env
# shellcheck source=/dev/null
[ -r "$CONF" ] && source "$CONF"

UNIT="${1:-raspi-backup.service}"
LEVEL="${2:-fail}"
DETAIL="${3:-}"
TAIL="$(journalctl -u "$UNIT" -n 15 --no-pager -o cat 2>/dev/null | cut -c1-180)"

if [ -z "${BACKUP_DISCORD_WEBHOOK_URL:-}" ]; then
  echo "[raspi-backup-notify] $UNIT $LEVEL (BACKUP_DISCORD_WEBHOOK_URL is not set) $DETAIL" >&2
  exit 0
fi

if [ "$LEVEL" = warn ]; then
  MESSAGE="$(printf '**%s の警告** (%s)\n%s\n```\n%s\n```' "$UNIT" "$(hostname)" "$DETAIL" "$TAIL" | head -c 1900)"
else
  MESSAGE="$(printf '**%s が失敗しました** (%s)\n```\n%s\n```' "$UNIT" "$(hostname)" "$TAIL" | head -c 1900)"
fi
PAYLOAD="$(jq -n --arg content "$MESSAGE" '{content: $content}')"

curl -fsS -m 15 -H 'Content-Type: application/json' -d "$PAYLOAD" "$BACKUP_DISCORD_WEBHOOK_URL" >/dev/null
