#!/usr/bin/env bash
# テスト DB を使うテストファイルを1本ずつ、作りたてのテスト DB で単独に実行する。
#
# ふだんの CI は同じパッケージのテストを1つの Postgres で名前順に流すので、前のファイルが
# 作って残した表に、後のファイルが知らずに頼っていても通ってしまう。シャードの割り振りが
# 変わった途端に落ちる（#401 の並列化後、emojiExplanations が emojiCard の残した nagi.profiles に
# 頼っていて main が落ち続けた）。ここではファイルごとに DB を消して作り直し、その依存を表に出す。
#
# 使い方: ci-postgres-isolation.sh <パッケージのディレクトリ>...
# 前提: ci-test-databases.sh を実行済み（雛形 DB ci_schema_template があり、接続先が環境変数にある）。
set -euo pipefail

: "${POSTGRES_CONTAINER:?}"
: "${POSTGRES_PORT:?}"
[ "$#" -gt 0 ] || { echo "usage: $0 <package dir>..." >&2; exit 2; }

psql_exec() { docker exec "$POSTGRES_CONTAINER" "$@" </dev/null; }
url_for() { printf 'postgres://postgres:postgres@127.0.0.1:%s/%s' "$POSTGRES_PORT" "$1"; }

LIST="$(cd "$(dirname "$0")" && pwd)/ci-test-databases.txt"
SCHEMA_TEMPLATE=ci_schema_template

# 一覧のうち、指定した変数名の DB だけを消して作り直し、接続先を環境変数に入れる。
# 一覧に無い変数を使うファイルは、CI では skip になる（ここでも同じ）。
reset_databases() {
  local wanted=" $* "
  while read -r variable database kind; do
    case "$wanted" in *" $variable "*) ;; *) continue ;; esac
    psql_exec dropdb -U postgres --if-exists --force "$database"
    if [ "$kind" = schema ]; then
      psql_exec createdb -U postgres -T "$SCHEMA_TEMPLATE" "$database"
    else
      psql_exec createdb -U postgres "$database"
    fi
    export "$variable=$(url_for "$database")"
  done < <(grep -vE '^\s*(#|$)' "$LIST")
}

# テスト DB を使うパッケージが増えたのに、ここの引数（ci.yml）へ足し忘れたら止める。
missing=()
for dir in apps/* packages/*; do
  [ -d "$dir/test" ] || continue
  grep -qlE '_TEST_DATABASE_URL' "$dir"/test/*.test.ts 2>/dev/null || continue
  case " $* " in *" $dir "*) ;; *) missing+=("$dir") ;; esac
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "::error::テスト DB を使うのに単独実行の対象に無いパッケージ: ${missing[*]}（ci.yml の test-db-isolation に足す）"
  exit 1
fi

# 同じテスト DB を2本以上のファイルが使うパッケージは、test スクリプトでファイルを直列にする（#415）。
# node --test は既定でファイルを並列に流すので、片方の beforeEach の truncate がもう片方のテストの途中に
# 入って落ちたり通ったりする。ここの単独実行は1本ずつなので、この食い合いはここでは再現しない。
shared=()
for package in "$@"; do
  # ファイルごとに変数名を1回だけ数え、2ファイル以上に出てくるものを拾う。
  duplicated="$(for f in "$package"/test/*.test.ts; do
      { [ -e "$f" ] && grep -oE '[A-Z0-9_]+_TEST_DATABASE_URL' "$f" || true; } | sort -u
    done | sort | uniq -d | tr '\n' ' ')"
  [ -n "$duplicated" ] || continue
  grep -qE '"test": *"[^"]*--test-concurrency=1' "$package/package.json" && continue
  shared+=("$package（${duplicated% }）")
done
if [ "${#shared[@]}" -gt 0 ]; then
  echo "::error::同じテスト DB を複数のファイルが使うのに、test スクリプトに --test-concurrency=1 が無い: ${shared[*]}"
  exit 1
fi

failed=()
ran=0
for package in "$@"; do
  # 名前に .postgres が付かなくても、テスト DB を使うファイルは対象にする。
  for file in "$package"/test/*.test.ts; do
    [ -e "$file" ] || continue
    variables="$(grep -oE '[A-Z0-9_]+_TEST_DATABASE_URL' "$file" | sort -u | tr '\n' ' ' || true)"
    [ -n "$variables" ] || continue
    # shellcheck disable=SC2086
    reset_databases $variables
    ran=$((ran + 1))
    log="$(mktemp)"
    # パッケージのテストと同じく、そのパッケージのディレクトリから tsx --test で流す。
    if (cd "$package" && pnpm exec tsx --test --test-concurrency=1 "test/$(basename "$file")") >"$log" 2>&1; then
      skipped="$(grep -E '^# skipped ' "$log" | awk '{print $3}')"
      echo "ok   $file（skipped ${skipped:-?}）"
    else
      echo "FAIL $file"
      grep -E '^not ok|PostgresError|does not exist' "$log" | sort -u | head -20 || true
      failed+=("$file")
    fi
    rm -f "$log"
  done
done

echo "単独で ${ran} 本を実行"
if [ "${#failed[@]}" -gt 0 ]; then
  echo "::error::ほかのテストが残した DB の状態に頼っているファイルがある: ${failed[*]}"
  exit 1
fi
