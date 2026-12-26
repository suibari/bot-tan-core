#!/usr/bin/env bash
# Nagi AppView を indexer と API 2本に分けるユニット・nginx 設定を配置する（#274）。
# サービスの起動・停止・切り替えはしない。順序は docs/nagi-appview-split.md。
#
#   sudo scripts/systemd/install-nagi-appview-split.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
for unit in nagi-appview-indexer nagi-appview-api-1 nagi-appview-api-2; do
  install -m 644 "$root/scripts/systemd/${unit}.service" "/etc/systemd/system/${unit}.service"
done
install -m 644 "$root/scripts/nginx/nagi-appview.conf" /etc/nginx/sites-available/nagi-appview
systemctl daemon-reload
echo "Installed units. nginx site is in sites-available only; enable it when switching over."
