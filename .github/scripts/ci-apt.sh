#!/usr/bin/env bash
# FFmpeg と Noto フォントの導入を、pnpm install やビルドの裏で走らせる。
#   start: バックグラウンドで apt を始めて、すぐ戻る
#   wait:  終わるまで待ち、apt の結果をそのまま終了コードにする
#
# 取ってきた .deb は CI_APT_ARCHIVES に残し、actions/cache でジョブ間・実行間に持ち回る
# （setup-workspace が復元する）。ミラーが遅いと 83MB の取得に5分かかることがあり、
# ジョブを分けたぶん当たる確率も上がるため。キャッシュに無い版だけをミラーから取る。
set -euo pipefail

STATUS_FILE="${RUNNER_TEMP:-/tmp}/ci-apt.status"
LOG_FILE="${RUNNER_TEMP:-/tmp}/ci-apt.log"
PACKAGES="ffmpeg fonts-noto-core"
ARCHIVES="${CI_APT_ARCHIVES:-$HOME/.cache/ci-apt-archives}"

case "${1:-}" in
  start)
    rm -f "$STATUS_FILE"
    mkdir -p "$ARCHIVES/partial"
    nohup bash -c '
      log=$1 status=$2 archives=$3; shift 3
      apt_opts=(-o "Dir::Cache::Archives=$archives" -o APT::Sandbox::User=root -o APT::Keep-Downloaded-Packages=true)
      {
        sudo apt-get update &&
          sudo DEBIAN_FRONTEND=noninteractive apt-get "${apt_opts[@]}" install -y "$@" &&
          sudo apt-get "${apt_opts[@]}" autoclean
      } >"$log" 2>&1
      code=$?
      # actions/cache が読めるように、root で作られたファイルを runner に戻す。
      sudo chown -R "$(id -u):$(id -g)" "$archives" >>"$log" 2>&1 || true
      echo "$code" >"$status"
    ' _ "$LOG_FILE" "$STATUS_FILE" "$ARCHIVES" $PACKAGES >/dev/null 2>&1 &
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
