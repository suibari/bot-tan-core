#!/usr/bin/env bash
# FFmpeg と Noto フォントの導入を、pnpm install やビルドの裏で走らせる。
#   start: バックグラウンドで apt を始めて、すぐ戻る
#   wait:  終わるまで待ち、apt の結果をそのまま終了コードにする
set -euo pipefail

STATUS_FILE="${RUNNER_TEMP:-/tmp}/ci-apt.status"
LOG_FILE="${RUNNER_TEMP:-/tmp}/ci-apt.log"
PACKAGES="ffmpeg fonts-noto-core"

case "${1:-}" in
  start)
    rm -f "$STATUS_FILE"
    nohup bash -c '
      set -o pipefail
      { sudo apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y '"$PACKAGES"'; } >"$1" 2>&1
      echo $? >"$2"
    ' _ "$LOG_FILE" "$STATUS_FILE" >/dev/null 2>&1 &
    ;;
  wait)
    for _ in $(seq 1 600); do
      [ -s "$STATUS_FILE" ] && break
      sleep 1
    done
    cat "$LOG_FILE" 2>/dev/null || true
    if [ ! -s "$STATUS_FILE" ]; then
      echo "::error::apt-get が600秒で終わらなかった"
      exit 1
    fi
    status="$(cat "$STATUS_FILE")"
    if [ "$status" != 0 ]; then
      echo "::error::apt-get が失敗した（終了コード $status）"
    fi
    exit "$status"
    ;;
  *)
    echo "usage: $0 start|wait" >&2
    exit 2
    ;;
esac
