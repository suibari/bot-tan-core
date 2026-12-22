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

# -i を付けるのは標準入力を渡すときだけ。下の while ループの中で付けると、DB の一覧（heredoc）を
# docker exec が読み切ってしまい、最初の1件しか作られない（テストは黙って skip になる）。
psql_stdin() { docker exec -i "$POSTGRES_CONTAINER" "$@"; }
psql_exec() { docker exec "$POSTGRES_CONTAINER" "$@" </dev/null; }
url_for() { printf 'postgres://postgres:postgres@127.0.0.1:%s/%s' "$POSTGRES_PORT" "$1"; }

psql_stdin psql -U postgres -d template1 -v ON_ERROR_STOP=1 < packages/database/dev/init.sql

SCHEMA_TEMPLATE=ci_schema_template
psql_exec createdb -U postgres "$SCHEMA_TEMPLATE"
DATABASE_URL="$(url_for "$SCHEMA_TEMPLATE")" pnpm --filter @bsky-affirmative-bot/database drizzle:push

expected=0
written=0
# 変数名 DB名 スキーマ（schema=drizzle:push 済み / empty=拡張だけ）
while read -r variable database kind; do
  [ -z "$variable" ] && continue
  expected=$((expected + 1))
  if [ "$kind" = schema ]; then
    psql_exec createdb -U postgres -T "$SCHEMA_TEMPLATE" "$database"
  else
    psql_exec createdb -U postgres "$database"
  fi
  printf '%s=%s\n' "$variable" "$(url_for "$database")" >> "$GITHUB_ENV"
  written=$((written + 1))
done <<'DATABASES'
BOT_MEMORY_TEST_DATABASE_URL bot_memory_phase1_test schema
CHRONICLE_TEST_DATABASE_URL chronicle_sync_test empty
NAGI_ACTOR_APPS_TEST_DATABASE_URL nagi_actor_apps_test empty
NAGI_ADVENT_TEST_DATABASE_URL nagi_advent_test empty
NAGI_ANNOUNCEMENT_TEST_DATABASE_URL nagi_announcement_test empty
NAGI_CARD_NEWS_TEST_DATABASE_URL nagi_card_news_test empty
NAGI_DRAFT_TEST_DATABASE_URL nagi_draft_test empty
NAGI_EMOJI_TEST_DATABASE_URL nagi_emoji_test empty
NAGI_EMOJI_COMMENT_TEST_DATABASE_URL nagi_emoji_comment_test schema
NAGI_EMOJI_RECORD_TEST_DATABASE_URL nagi_emoji_record_test schema
NAGI_MOOD_TEST_DATABASE_URL nagi_mood_test empty
NAGI_NOTICE_TEST_DATABASE_URL nagi_notice_test empty
NAGI_PROFILE_TEST_DATABASE_URL nagi_profile_test empty
NAGI_PUSH_TEST_DATABASE_URL nagi_push_test empty
NAGI_RECOMMENDED_TEST_DATABASE_URL nagi_recommended_test schema
NAGI_REGISTRATION_TEST_DATABASE_URL nagi_registration_test schema
NAGI_REPLY_GATE_TEST_DATABASE_URL nagi_reply_gate_test schema
NAGI_REPORT_TEST_DATABASE_URL nagi_report_test empty
NAGI_SEASONAL_TEST_DATABASE_URL nagi_seasonal_test empty
ZENKATSU_TEST_DATABASE_URL zenkatsu_test empty
DATABASES

# 全部作れたかを確かめる。足りなくても、DB を使うテストは skip になるだけで失敗しない。
if [ "$written" -ne "$expected" ] || [ "$written" -ne 20 ]; then
  echo "::error::テスト DB を ${written} 件しか作れなかった（一覧は ${expected} 件、期待は20件）"
  exit 1
fi
echo "テスト DB を ${written} 件作った"
