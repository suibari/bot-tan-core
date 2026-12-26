#!/usr/bin/env bash
# ジョブ専用の Postgres サービスにテスト用 DB を作り、接続先を GITHUB_ENV に書く。
# Postgres はジョブごとに別のコンテナなので、ほかのジョブとは DB を共有しない。
#
# スキーマが要る DB は、1つの雛形 DB に drizzle:push してから TEMPLATE で複製する
# （以前は DB ごとに drizzle:push を6回回していた。中身は同じ）。
set -euo pipefail

: "${POSTGRES_CONTAINER:?}"
: "${POSTGRES_PORT:?}"
: "${GITHUB_ENV:?}"

# 一覧とテスト側の変数がずれていたら、DB を作る前に止める（漏れた変数のテストは黙って skip になる）。
"$(dirname "$0")/ci-test-database-vars.sh"

# -i を付けるのは標準入力を渡すときだけ。下の while ループの中で付けると、DB の一覧（heredoc）を
# docker exec が読み切ってしまい、最初の1件しか作られない（テストは黙って skip になる）。
psql_stdin() { docker exec -i "$POSTGRES_CONTAINER" "$@"; }
psql_exec() { docker exec "$POSTGRES_CONTAINER" "$@" </dev/null; }
url_for() { printf 'postgres://postgres:postgres@127.0.0.1:%s/%s' "$POSTGRES_PORT" "$1"; }

psql_stdin psql -U postgres -d template1 -v ON_ERROR_STOP=1 < packages/database/dev/init.sql

SCHEMA_TEMPLATE=ci_schema_template
psql_exec createdb -U postgres "$SCHEMA_TEMPLATE"
DATABASE_URL="$(url_for "$SCHEMA_TEMPLATE")" pnpm --filter @bsky-affirmative-bot/database drizzle:push

LIST=.github/scripts/ci-test-databases.txt
# 期待件数は一覧の行数から出す（以前は20と直書きしていて、一覧を増やすたびに直す必要があった）。
# ループとは別に数えるので、ループが途中で一覧を読み切られて止まっても（下の psql_stdin の注意）気づける。
expected="$(grep -cvE '^\s*(#|$)' "$LIST")"
written=0
# 一覧は ci-test-databases.txt（変数名 DB名 スキーマ）。
while read -r variable database kind; do
  [ -z "$variable" ] && continue
  if [ "$kind" = schema ]; then
    psql_exec createdb -U postgres -T "$SCHEMA_TEMPLATE" "$database"
  else
    psql_exec createdb -U postgres "$database"
  fi
  printf '%s=%s\n' "$variable" "$(url_for "$database")" >> "$GITHUB_ENV"
  written=$((written + 1))
done < <(grep -vE '^\s*(#|$)' "$LIST")

# 全部作れたかを確かめる。足りなくても、DB を使うテストは skip になるだけで失敗しない。
if [ "$expected" -eq 0 ] || [ "$written" -ne "$expected" ]; then
  echo "::error::テスト DB を ${written} 件しか作れなかった（一覧は ${expected} 件）"
  exit 1
fi
echo "テスト DB を ${written} 件作った"
