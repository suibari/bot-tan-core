#!/usr/bin/env bash
# 復元練習: Pi 以外のマシンで、パスワードマネージャに控えた鍵だけを使って戻せるかを確かめる。
#
#   RESTIC_REPOSITORY=rclone:<remote>:restic-raspi5 \
#   RESTIC_PASSWORD_FILE=~/.config/restic/raspi5.pass \
#   scripts/backup/restore-drill.sh [snapshot]
#
# 必要なもの: restic, rclone（Drive の remote 設定済み）, docker, sqlite3
# Nagi PDS の起動確認は、手元に Tranquil のイメージ（TRANQUIL_IMAGE、既定 tranquil-pds:1271f0a2）が
# あるときだけ行う。無ければ DB・blob・設定の確認までで止める。
# 復元したファイルには .env などの秘密情報が含まれるので、終了時に必ず消す。
# KEEP=1 を付けると、確認用に Postgres コンテナと作業ディレクトリを残す。

set -euo pipefail

: "${RESTIC_REPOSITORY:?set RESTIC_REPOSITORY (e.g. rclone:gdrive:restic-raspi5)}"
: "${RESTIC_PASSWORD_FILE:?set RESTIC_PASSWORD_FILE}"
export RESTIC_REPOSITORY RESTIC_PASSWORD_FILE

SNAPSHOT="${1:-latest}"
CONTAINER=nagi-restore-drill
PG_IMAGE=pgvector/pgvector:pg16
PG_USER=suibari_user
PG_DB=suibari_db
# Nagi PDS（pds.nagi.nexus）。本番と同じ postgres:18 に戻す。
PDS_CONTAINER=nagi-restore-drill-pds
PDS_APP_CONTAINER=nagi-restore-drill-pds-app
PDS_NETWORK=nagi-restore-drill
PDS_PG_IMAGE=postgres:18-alpine
TRANQUIL_IMAGE="${TRANQUIL_IMAGE:-tranquil-pds:1271f0a2}"
BOT_DID=did:plc:qcwhrvzx6wmi5hz775uyi6fh
WORK="$(mktemp -d -t restore-drill.XXXXXX)"
chmod 700 "$WORK"

cleanup() {
  if [ "${KEEP:-0}" = 1 ]; then
    echo "KEEP=1: $WORK とコンテナ $CONTAINER を残しました。確認後に消してください:"
    echo "  docker rm -fv $CONTAINER $PDS_CONTAINER $PDS_APP_CONTAINER; docker network rm $PDS_NETWORK; rm -rf $WORK"
    return
  fi
  docker rm -fv "$CONTAINER" "$PDS_CONTAINER" "$PDS_APP_CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$PDS_NETWORK" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
FAILED=0
fail() { echo "NG: $*"; FAILED=1; }

step "スナップショット一覧"
restic snapshots --host raspi5

step "復元: $SNAPSHOT -> $WORK"
started=$(date +%s)
restic restore "$SNAPSHOT" --target "$WORK"
STAGE="$WORK/backup/staging"
echo "作成日時: $(cat "$STAGE/created_at")"
echo "復元にかかった時間: $(($(date +%s) - started)) 秒"

step "Postgres を一時コンテナへ戻す"
docker rm -fv "$CONTAINER" >/dev/null 2>&1 || true
docker run -d --name "$CONTAINER" \
  -e POSTGRES_USER="$PG_USER" -e POSTGRES_DB="$PG_DB" \
  -e POSTGRES_PASSWORD="$(head -c 24 /dev/urandom | base64)" \
  "$PG_IMAGE" >/dev/null
for _ in $(seq 60); do
  docker exec "$CONTAINER" pg_isready -U "$PG_USER" -d "$PG_DB" >/dev/null 2>&1 && break
  sleep 1
done
# initdb 直後の再起動を待つ
sleep 3
docker exec "$CONTAINER" pg_isready -U "$PG_USER" -d "$PG_DB" >/dev/null

# 作成済みの suibari_user などは「既にある」エラーになるが、ほかのロールが作られればよい。
docker exec -i "$CONTAINER" psql -q -U "$PG_USER" -d postgres <"$STAGE/globals.sql" >/dev/null 2>&1 || true

started=$(date +%s)
docker cp "$STAGE/$PG_DB.dump" "$CONTAINER:/tmp/$PG_DB.dump"
if docker exec "$CONTAINER" pg_restore -U "$PG_USER" -d "$PG_DB" -j 4 "/tmp/$PG_DB.dump" 2>"$WORK/pg_restore.err"; then
  echo "pg_restore: エラーなし"
else
  echo "pg_restore のエラー（先頭10行）:"
  head -n 10 "$WORK/pg_restore.err"
  fail "pg_restore がエラーを返しました"
fi
echo "Postgres の復元にかかった時間: $(($(date +%s) - started)) 秒"

step "行数の突き合わせ（バックアップ時の統計値と比べ、20%以上ずれた表を出す）"
# compare_rowcounts <コンテナ> <ユーザー> <DB> <バックアップ時の行数ファイル>
compare_rowcounts() {
  local container="$1" user="$2" db="$3" expected="$4" restored="$WORK/$3.restored.rowcounts.tsv"
  docker exec "$container" psql -U "$user" -d "$db" -AtF $'\t' -c "analyze" >/dev/null
  docker exec "$container" psql -U "$user" -d "$db" -AtF $'\t' -c \
    "select schemaname || '.' || relname, n_live_tup from pg_stat_user_tables order by 1" >"$restored"
  awk -F'\t' '
    NR == FNR { expected[$1] = $2; next }
    { restored[$1] = $2 }
    END {
      bad = 0; tables = 0; rows = 0
      for (t in expected) {
        tables++; rows += restored[t]
        e = expected[t] + 0; r = restored[t] + 0
        if (!(t in restored)) { printf "  無い: %s\n", t; bad++; continue }
        if (e >= 100 && (r < e * 0.8 || r > e * 1.2)) { printf "  ずれ: %s 期待 %d / 復元 %d\n", t, e, r; bad++ }
      }
      printf "表 %d 個、行 %d（統計値）\n", tables, rows
      exit bad > 0
    }' "$expected" "$restored"
}
if ! compare_rowcounts "$CONTAINER" "$PG_USER" "$PG_DB" "$STAGE/$PG_DB.rowcounts.tsv"; then
  fail "行数が大きくずれた表があります"
fi

step "SQLite"
while IFS= read -r -d '' db; do
  rel="${db#"$STAGE"/sqlite/}"
  if [ "$(sqlite3 "$db" 'PRAGMA integrity_check')" = ok ]; then
    tables=$(sqlite3 "$db" "select group_concat(name, ', ') from sqlite_master where type = 'table'")
    echo "ok: $rel ($tables)"
  else
    fail "$rel の integrity_check が通りません"
  fi
done < <(find "$STAGE/sqlite" \( -name '*.db' -o -name '*.sqlite' \) -print0 2>/dev/null | sort -z)
[ -f "$STAGE/sqlite/label.db" ] && echo "label.db のラベル数: $(sqlite3 "$STAGE/sqlite/label.db" 'select count(*) from labels' 2>/dev/null || echo '?')"

step "Nagi PDS: DB を一時コンテナへ戻す"
PDS_DIR="$WORK/home/suibari/nagi-pds"
PDS_BLOBS="$WORK/var/lib/docker/volumes/nagi-pds_blobs/_data"
if [ ! -f "$STAGE/nagi_pds.dump" ]; then
  fail "nagi_pds.dump がありません（2026-12-04 より前のスナップショット？）"
else
  docker network create "$PDS_NETWORK" >/dev/null 2>&1 || true
  docker rm -fv "$PDS_CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$PDS_CONTAINER" --network "$PDS_NETWORK" --network-alias db \
    -e POSTGRES_USER=tranquil -e POSTGRES_DB=pds -e POSTGRES_PASSWORD=drill \
    "$PDS_PG_IMAGE" >/dev/null
  for _ in $(seq 60); do
    docker exec "$PDS_CONTAINER" pg_isready -U tranquil -d pds >/dev/null 2>&1 && break
    sleep 1
  done
  sleep 3
  docker exec "$PDS_CONTAINER" pg_isready -U tranquil -d pds >/dev/null

  started=$(date +%s)
  docker cp "$STAGE/nagi_pds.dump" "$PDS_CONTAINER:/tmp/nagi_pds.dump"
  if docker exec "$PDS_CONTAINER" pg_restore -U tranquil -d pds -j 4 --no-owner /tmp/nagi_pds.dump 2>"$WORK/pds_restore.err"; then
    echo "pg_restore: エラーなし"
  else
    head -n 10 "$WORK/pds_restore.err"
    fail "Nagi PDS の pg_restore がエラーを返しました"
  fi
  echo "Nagi PDS の復元にかかった時間: $(($(date +%s) - started)) 秒"

  step "Nagi PDS: 行数の突き合わせ"
  if ! compare_rowcounts "$PDS_CONTAINER" tranquil pds "$STAGE/nagi_pds.rowcounts.tsv"; then
    fail "Nagi PDS で行数が大きくずれた表があります"
  fi

  step "Nagi PDS: botたんのアカウントとレコード"
  pds_q() { docker exec "$PDS_CONTAINER" psql -U tranquil -d pds -Atc "$1"; }
  bot_handle=$(pds_q "select handle from users where did = '$BOT_DID'")
  bot_records=$(pds_q "select count(*) from records r join users u on u.id = r.repo_id where u.did = '$BOT_DID'")
  echo "botたん: ${bot_handle:-（無い）}、レコード $bot_records 件"
  [ -n "$bot_handle" ] || fail "botたん（$BOT_DID）のアカウントがありません"
  # 2026-12-04 の移行時点で約296万件。桁が落ちていたら壊れている。
  [ "${bot_records:-0}" -ge 2000000 ] || fail "botたんのレコードが少なすぎます（$bot_records 件）"

  step "Nagi PDS: blob が全件ファイルとして戻っているか"
  # 置き場所は <CID の先頭9文字>/<残り>（2026-12-04 の Tranquil main 1271f0a2、例 bafkreia2/5pft…）。
  pds_q "select storage_key from blobs" >"$WORK/pds_blob_keys.txt"
  total=$(wc -l <"$WORK/pds_blob_keys.txt")
  missing=0
  while IFS= read -r key; do
    [ -f "$PDS_BLOBS/${key:0:9}/${key:9}" ] || missing=$((missing + 1))
  done <"$WORK/pds_blob_keys.txt"
  echo "DB の blob $total 件、ファイルが無いもの $missing 件"
  [ "$total" -gt 0 ] || fail "DB に blob が1件もありません"
  [ "$missing" = 0 ] || fail "ファイルが無い blob が $missing 件あります"

  step "Nagi PDS: 設定"
  for f in .env compose.yml config.toml; do
    if [ -s "$PDS_DIR/$f" ]; then echo "ok: /home/suibari/nagi-pds/$f"; else fail "/home/suibari/nagi-pds/$f がありません"; fi
  done
  # MASTER_KEY は DB 内のリポジトリ署名鍵を暗号化している。失うと DB があっても戻せない。
  for k in MASTER_KEY JWT_SECRET DPOP_SECRET DB_PASSWORD; do
    grep -q "^$k=." "$PDS_DIR/.env" 2>/dev/null || fail "nagi-pds/.env に $k がありません"
  done

  step "Nagi PDS: 戻したデータで起動できるか（$TRANQUIL_IMAGE）"
  if ! docker image inspect "$TRANQUIL_IMAGE" >/dev/null 2>&1; then
    echo "スキップ: イメージ $TRANQUIL_IMAGE が手元にありません"
  else
    # 外へは何も知らせない設定で起動する（crawlers を空、ポートは localhost の空きポートだけ）。
    sed -e 's/^crawlers = .*/crawlers = []/' "$PDS_DIR/config.toml" >"$WORK/pds-drill.toml"
    grep -q '^crawlers = \[\]' "$WORK/pds-drill.toml" || printf '\n[firehose]\ncrawlers = []\n' >>"$WORK/pds-drill.toml"
    docker rm -fv "$PDS_APP_CONTAINER" >/dev/null 2>&1 || true
    docker run -d --name "$PDS_APP_CONTAINER" --network "$PDS_NETWORK" \
      --env-file "$PDS_DIR/.env" \
      -e DATABASE_URL=postgres://tranquil:drill@db:5432/pds \
      -v "$WORK/pds-drill.toml:/etc/tranquil-pds/config.toml:ro" \
      -v "$PDS_BLOBS:/var/lib/tranquil-pds/blobs:ro" \
      -p 127.0.0.1::3000 \
      "$TRANQUIL_IMAGE" --config /etc/tranquil-pds/config.toml >/dev/null
    port=$(docker port "$PDS_APP_CONTAINER" 3000/tcp | head -n1 | sed 's/.*://')
    for _ in $(seq 60); do
      curl -fs "http://127.0.0.1:$port/xrpc/_health" >/dev/null 2>&1 && break
      sleep 1
    done
    commit=$(curl -fs "http://127.0.0.1:$port/xrpc/com.atproto.sync.getLatestCommit?did=$BOT_DID" || true)
    if [ -n "$commit" ]; then echo "getLatestCommit: $commit"; else fail "戻した PDS が botたんのコミットを返しません"; fi
    key=$(head -n1 "$WORK/pds_blob_keys.txt")
    code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/xrpc/com.atproto.sync.getBlob?did=$BOT_DID&cid=$key" || true)
    if [ "$code" = 200 ]; then echo "getBlob: 200"; else fail "戻した PDS が blob を返しません（HTTP $code）"; fi
  fi
fi

step "設定ファイル"
for f in \
  home/suibari/work/bsky-affirmative-bot/.env \
  home/suibari/work/docker-db/docker-compose.yml \
  etc/cloudflared/config.yml \
  etc/systemd/system/nagi-appview.service \
  etc/raspi-backup/env; do
  if [ -s "$WORK/$f" ]; then echo "ok: /$f"; else fail "/$f がありません"; fi
done
for f in \
  home/suibari/work/bsky-affirmative-bot/searxng/.env \
  home/suibari/work/JetstreamProxy/.env; do
  if [ -s "$WORK/$f" ]; then echo "ok: /$f"; else fail "/$f がありません"; fi
done

step "結果"
if [ "$FAILED" = 0 ]; then
  echo "復元練習: 成功"
else
  echo "復元練習: 問題あり（上の NG を確認）"
  exit 1
fi
