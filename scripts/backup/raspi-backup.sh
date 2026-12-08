#!/usr/bin/env bash
# /usr/local/bin/raspi-backup.sh
# 正本はリポジトリの scripts/backup/raspi-backup.sh。install.sh で配置する。
#
# Postgres と SQLite を整合した状態で書き出し、設定ファイル類と一緒に restic で
# 暗号化して NAS（正本）へ送り、そのスナップショットを Google Drive（副）へ写す。
# 世代管理は restic 側（forget/prune）で行う。

set -euo pipefail
umask 077

CONF=/etc/raspi-backup/env
# shellcheck source=/dev/null
source "$CONF"
: "${RESTIC_REPOSITORY:?RESTIC_REPOSITORY is not set in $CONF}"
: "${RESTIC_PASSWORD_FILE:?RESTIC_PASSWORD_FILE is not set in $CONF}"
export RESTIC_REPOSITORY RESTIC_PASSWORD_FILE
# 副（Google Drive）。未設定なら正本だけに送る。
SECONDARY="${RESTIC_SECONDARY_REPOSITORY:-}"
STATE_DIR=/var/lib/raspi-backup
# 副の成功がこの日数より古くなったら、警告ではなく失敗として知らせる。
SECONDARY_STALE_DAYS="${RESTIC_SECONDARY_STALE_DAYS:-3}"
# Drive は小さいファイルを大量に書くと rateLimitExceeded を返すので、pack を大きくし、
# rclone の呼び出し頻度も絞る（rclone のリポジトリにしか効かない）。
export RESTIC_PACK_SIZE=64
# systemd からは HOME が無く、既定のキャッシュ（~/.cache/restic）が作れない。キャッシュが無いと
# 毎回リポジトリから目次を読み直すので、Drive への呼び出しも増える。リポジトリごとに分けて置かれる。
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-/var/cache/raspi-backup}"
RESTIC_OPTS=(-o "rclone.args=serve restic --stdio --tpslimit 4 --tpslimit-burst 4")

WORK_ROOT=/home/suibari/work
APP="$WORK_ROOT/bsky-affirmative-bot"
STAGE=/backup/staging
PG_CONTAINER=postgres-db
PG_USER=suibari_user
PG_DB=suibari_db
# Nagi PDS（pds.nagi.nexus、Tranquil）。~/nagi-pds の compose で動く。
NAGI_PDS_DIR=/home/suibari/nagi-pds
NAGI_PDS_DB_CONTAINER=nagi-pds-db-1
NAGI_PDS_BLOBS_VOLUME=nagi-pds_blobs

log() { echo "[raspi-backup] $*"; }

# 副の失敗はジョブを落とさず、Discord へ警告だけ送る。
warn() {
  log "WARN: $*"
  /usr/local/bin/raspi-backup-notify.sh raspi-backup.service warn "$*" || true
}

# 副への処理は Drive のレート制限で落ちることがあるので、間をあけて数回試す。
retry_secondary() {
  local attempt
  for attempt in 1 2 3; do
    restic "${RESTIC_OPTS[@]}" -r "$SECONDARY" "$@" && return 0
    log "secondary attempt $attempt failed: $*"
    [ "$attempt" -lt 3 ] && sleep "${RESTIC_SECONDARY_RETRY_WAIT:-600}"
  done
  return 1
}

mark_success() { date +%s >"$STATE_DIR/last-success-$1"; }

mkdir -p "$STATE_DIR"

rm -rf "$STAGE"
mkdir -p "$STAGE/sqlite"

# ---- 1. Postgres ---------------------------------------------------------
# ロールなどのグローバル定義は pg_dump に含まれないので別に取る。
log "dumping postgres globals"
docker exec "$PG_CONTAINER" pg_dumpall -U "$PG_USER" --globals-only >"$STAGE/globals.sql"

# 圧縮は restic に任せる（-Z 0）。pg_dump 側で圧縮すると、変わっていない表まで毎日
# 別のバイト列になり、restic の重複排除が効かず全量を送り直すことになる。
log "dumping $PG_DB (custom format)"
docker exec "$PG_CONTAINER" pg_dump -U "$PG_USER" -Fc -Z 0 "$PG_DB" >"$STAGE/$PG_DB.dump"

# 途中で切れたダンプを「今日の分」として送らないよう、目次が読めることを確かめる。
docker exec -i "$PG_CONTAINER" pg_restore --list <"$STAGE/$PG_DB.dump" >"$STAGE/$PG_DB.toc"
grep -q "TABLE DATA" "$STAGE/$PG_DB.toc"

# 復元練習で突き合わせるための行数（統計値なので概数）。
docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d "$PG_DB" -AtF $'\t' -c \
  "select schemaname || '.' || relname, n_live_tup from pg_stat_user_tables order by 1" \
  >"$STAGE/$PG_DB.rowcounts.tsv"

# ---- 1b. Nagi PDS --------------------------------------------------------
# botたん（did:plc:qcwhrvzx6wmi5hz775uyi6fh）のリポジトリが入っている。これを失うと botたんの
# 投稿・フォロー・Nagi の記録がすべて消える（2026-12-04 に bsky.social から移した）。
# blob は DB を書き出した後で restic が volume を直接読む。blob は参照するレコードより先に
# 書かれるので、この順なら「DB にあるのに blob が無い」状態は保存されない。
NAGI_PDS_BLOBS=""
if docker ps --format '{{.Names}}' | grep -qx "$NAGI_PDS_DB_CONTAINER"; then
  log "dumping nagi pds"
  docker exec "$NAGI_PDS_DB_CONTAINER" pg_dump -U tranquil -Fc -Z 0 pds >"$STAGE/nagi_pds.dump"
  docker exec -i "$NAGI_PDS_DB_CONTAINER" pg_restore --list <"$STAGE/nagi_pds.dump" >"$STAGE/nagi_pds.toc"
  grep -q "TABLE DATA" "$STAGE/nagi_pds.toc"
  docker exec "$NAGI_PDS_DB_CONTAINER" psql -U tranquil -d pds -AtF $'\t' -c \
    "select schemaname || '.' || relname, n_live_tup from pg_stat_user_tables order by 1" \
    >"$STAGE/nagi_pds.rowcounts.tsv"
  NAGI_PDS_BLOBS="$(docker volume inspect "$NAGI_PDS_BLOBS_VOLUME" --format '{{.Mountpoint}}')"
else
  # 動いているはずのものが無いのは異常なので、黙って飛ばさず失敗させて通知する。
  log "nagi pds db container is not running: $NAGI_PDS_DB_CONTAINER"
  exit 1
fi

# ---- 2. SQLite -----------------------------------------------------------
# 稼働中のファイルをそのままコピーすると壊れた状態で保存されうるので .backup を使う。
backup_sqlite() {
  local src="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  sqlite3 "$src" ".backup '$dest'"
  [ "$(sqlite3 "$dest" 'PRAGMA integrity_check')" = "ok" ]
  log "sqlite ok: $src"
}

backup_sqlite "$APP/apps/labeler_server/label.db" "$STAGE/sqlite/label.db"

# 自前 PDS を立てたら、ここで /pds 配下の *.sqlite も拾う（blob は下の restic で直接送る）。
if [ -d /pds ]; then
  while IFS= read -r -d '' db; do
    backup_sqlite "$db" "$STAGE/sqlite/pds/${db#/pds/}"
  done < <(find /pds -name '*.sqlite' -print0)
fi

# ---- 3. 復旧に必要な設定 -------------------------------------------------
for u in root suibari; do
  crontab -l -u "$u" >"$STAGE/crontab.$u" 2>/dev/null || true
done
date --iso-8601=seconds >"$STAGE/created_at"

PATHS=(
  "$STAGE"
  /etc/systemd/system
  /etc/cloudflared
  /home/suibari/.cloudflared
  /home/suibari/work/docker-db/docker-compose.yml
  /home/suibari/work/docker-db/init-sql
  /etc/raspi-backup/env
  "$NAGI_PDS_BLOBS"
  # MASTER_KEY（DB 内のリポジトリ署名鍵を暗号化している）を含む。失うと DB があっても戻せない。
  "$NAGI_PDS_DIR/.env"
  "$NAGI_PDS_DIR/compose.yml"
  "$NAGI_PDS_DIR/config.toml"
)
# 稼働中のサービスの .env（署名鍵や API キーを含む。restic で暗号化される）。
# bot は URL_JETSTREAM で JetstreamProxy を使うので、そちらも復旧に要る。
for f in \
  "$APP/.env" \
  "$APP/searxng/.env" \
  "$WORK_ROOT/JetstreamProxy/.env"; do
  [ -f "$f" ] && PATHS+=("$f")
done
# 自作スクリプト（/usr/local/bin の node などのバイナリは含めない）
while IFS= read -r -d '' f; do PATHS+=("$f"); done \
  < <(find /usr/local/bin -maxdepth 1 -name '*.sh' -print0)
[ -d /pds/blocks ] && PATHS+=(/pds/blocks)

# ---- 4. restic（正本: NAS）---------------------------------------------
log "restic backup -> $RESTIC_REPOSITORY"
restic "${RESTIC_OPTS[@]}" backup --host raspi5 --tag nightly "${PATHS[@]}"

# 日曜だけ世代整理と整合性チェックを行う。
SUNDAY=false
[ "$(date +%u)" = 7 ] && SUNDAY=true
FORGET_ARGS=(forget --host raspi5 --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune)
if $SUNDAY; then
  log "restic forget/prune (primary)"
  restic "${RESTIC_OPTS[@]}" "${FORGET_ARGS[@]}"
  restic "${RESTIC_OPTS[@]}" check
fi
mark_success primary

# ---- 5. restic（副: Google Drive）-----------------------------------------
# 正本のスナップショットを写す（元データを読み直さないので、両方が同じ中身になる）。
# 写し済みのスナップショットは飛ばされるので、前夜に落ちた分もここで追いつく。
# 副の失敗ではジョブを落とさない。正本が取れていれば、その夜のデータは守られている。
if [ -n "$SECONDARY" ]; then
  # 副を足した最初の夜は、ここから日数を数え始める。
  [ -f "$STATE_DIR/last-success-secondary" ] || mark_success secondary
  log "restic copy -> $SECONDARY"
  if retry_secondary copy --from-repo "$RESTIC_REPOSITORY" \
    --from-password-file "$RESTIC_PASSWORD_FILE" --host raspi5; then
    mark_success secondary
    if $SUNDAY; then
      log "restic forget/prune (secondary)"
      if ! { retry_secondary "${FORGET_ARGS[@]}" && retry_secondary check; }; then
        warn "副（$SECONDARY）の forget/prune か check が失敗しました"
      fi
    fi
  else
    warn "副（$SECONDARY）への copy が3回とも失敗しました。正本は取れています"
  fi

  # 副が何日も黙って失敗し続けるのを見逃さないよう、古くなったらジョブごと失敗させる。
  last="$(cat "$STATE_DIR/last-success-secondary" 2>/dev/null || echo 0)"
  age_days=$(( ($(date +%s) - last) / 86400 ))
  if [ "$age_days" -ge "$SECONDARY_STALE_DAYS" ]; then
    log "secondary has not succeeded for $age_days days"
    exit 1
  fi
fi

log "done"
