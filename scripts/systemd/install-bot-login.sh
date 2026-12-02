#!/usr/bin/env bash
# bot-login.conf を bsky-bot / nagi-bot の drop-in として配置する。サービスの起動・停止はしない。
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)/bot-login.conf"
for unit in bsky-bot nagi-bot; do
  install -D -m 644 "$src" "/etc/systemd/system/${unit}.service.d/bot-login.conf"
done
systemctl daemon-reload
for unit in bsky-bot nagi-bot; do
  systemctl show "$unit" -p RestartUSec -p StartLimitIntervalUSec -p StartLimitBurst
done
