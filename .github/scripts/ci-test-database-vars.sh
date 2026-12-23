#!/usr/bin/env bash
# テストが参照する *_TEST_DATABASE_URL と、CI の一覧（ci-test-databases.txt）を突き合わせる。
#
# 一覧に無い変数を使うテストは、CI では接続先が渡らず黙って skip になる。2026-12-23 には
# 10変数・11ファイルが一覧から漏れたまま、CI で一度も実行されていなかった（#413）。
# 逆に、どのテストも使わない変数が一覧に残っていると、DB を無駄に作り続け、一覧の件数が
# 実態を表さなくなる。どちらのずれも CI を落として知らせる。
#
# ci-test-databases.sh が最初に呼ぶ。手元でもリポジトリのどこからでも単独で実行できる。
set -euo pipefail

ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
LIST="$ROOT/.github/scripts/ci-test-databases.txt"

# テスト側の変数。対象は各ワークスペースの test/ 配下（ci-postgres-isolation.sh が流す範囲と同じ）。
used="$(git -C "$ROOT" grep -hoE '[A-Z0-9_]+_TEST_DATABASE_URL' -- 'apps/*/test/*' 'packages/*/test/*' | sort -u || true)"
listed="$(grep -vE '^\s*(#|$)' "$LIST" | awk '{print $1}' | sort)"

status=0

duplicated="$(printf '%s\n' "$listed" | uniq -d)"
if [ -n "$duplicated" ]; then
  echo "::error::ci-test-databases.txt に同じ変数が2回ある: $(echo $duplicated)"
  status=1
fi

unlisted="$(comm -23 <(printf '%s\n' "$used") <(printf '%s\n' "$listed" | sort -u) | sed '/^$/d')"
if [ -n "$unlisted" ]; then
  for variable in $unlisted; do
    files="$(git -C "$ROOT" grep -lF "$variable" -- 'apps/*/test/*' 'packages/*/test/*' | tr '\n' ' ')"
    echo "::error::テストが使う ${variable} が ci-test-databases.txt に無い（CI では skip になる）: ${files}"
  done
  status=1
fi

unused="$(comm -13 <(printf '%s\n' "$used") <(printf '%s\n' "$listed" | sort -u) | sed '/^$/d')"
if [ -n "$unused" ]; then
  echo "::error::ci-test-databases.txt にあるのに、どのテストも使わない変数: $(echo $unused)（一覧から消す）"
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "テスト DB の変数 $(printf '%s\n' "$used" | sed '/^$/d' | wc -l) 件は、すべて一覧と一致"
fi
exit "$status"
