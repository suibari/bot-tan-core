#!/usr/bin/env bash
# Nagi のトップレベル返信の速さを、期間を指定して測る。開発機から本番へ ssh して読む。
#
#   scripts/nagi-reply-latency/run.sh "2026-12-04 12:00" "2026-12-08 15:00"
#
# 時刻は JST。変更の前後を比べるときは、デプロイ時刻を境に2回呼ぶ。
# 出力は DB（投稿 → 返信の取り込み）と journal（段階別）の2表。
set -euo pipefail

since="${1:?since (JST) を指定してください}"
until="${2:?until (JST) を指定してください}"
host="${NAGI_PROD_HOST:-192.168.1.200}"
repo="${NAGI_PROD_REPO:-/home/suibari/work/bsky-affirmative-bot}"
here="$(cd "$(dirname "$0")" && pwd)"

echo "== DB: 投稿 → 返信の取り込み（秒）  $since 〜 $until JST"
ssh "$host" "cd '$repo' && set -a && . ./.env && psql \"\$DATABASE_URL\" -q \
  -v since='$since+09' -v until='$until+09' -f -" < "$here/latency.sql"

echo "== journal: 段階別（秒）"
ssh "$host" "journalctl -u nagi-bot --no-pager -o short-unix \
  --since '$since' --until '$until'" | python3 "$here/stages.py"
