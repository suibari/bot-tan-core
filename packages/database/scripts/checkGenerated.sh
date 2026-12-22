#!/usr/bin/env bash
# スキーマ定義（src/schema.ts・src/nagiSchema.ts）に対応するマイグレーションが drizzle/ に
# 揃っているかを確かめる（#348）。drizzle-kit generate を回して、drizzle/ に何か増えたり
# 変わったりしたら失敗する。CI と手元の確認で使う。DB には接続しない。
#
# generate は rename かどうかを対話で聞くことがある。stdin を閉じると、drizzle-kit 0.31 は
# 質問を出したまま「終了コード0・何も生成せず」に抜ける（偽の成功）。そのため成功の条件は
# 「No schema changes」の出力があり、かつ drizzle/ が変わっていないこと、にしている。
# 念のため時間でも打ち切る。質問が出たら、手元で `pnpm --filter @bsky-affirmative-bot/database drizzle:generate` を
# 実行して質問に答え、生成物を PR に含めること。
set -euo pipefail

cd "$(dirname "$0")/.."
TIMEOUT_SEC="${DRIZZLE_GENERATE_TIMEOUT_SEC:-120}"

if [ -n "$(git status --porcelain -- drizzle)" ]; then
    echo "drizzle/ に未コミットの変更がある。コミットしてから確かめること。" >&2
    git status --porcelain -- drizzle >&2
    exit 2
fi

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
set +e
timeout --kill-after=10s "${TIMEOUT_SEC}s" \
    ./node_modules/.bin/drizzle-kit generate --config=./drizzle.config.cjs </dev/null 2>&1 | tee "$log"
rc=${PIPESTATUS[0]}
set -e

changes="$(git status --porcelain --untracked-files=all -- drizzle)"

restore() {
    # 生成されたファイルを消し、journal・snapshot を元に戻す（手元で実行したときのため）。
    git checkout -- drizzle >/dev/null 2>&1 || true
    git clean -fdq -- drizzle >/dev/null 2>&1 || true
}

if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    restore
    echo "::error::drizzle-kit generate が ${TIMEOUT_SEC} 秒で終わらない。rename などの質問で止まっている可能性がある。手元で drizzle:generate を実行して答え、生成物をコミットすること。" >&2
    exit 1
fi
if [ "$rc" -ne 0 ]; then
    restore
    echo "::error::drizzle-kit generate が失敗した（終了コード $rc）。" >&2
    exit "$rc"
fi
if [ -n "$changes" ] || ! grep -q "No schema changes" "$log"; then
    echo "::error::スキーマ定義の変更に対応するマイグレーションがコミットされていない。pnpm --filter @bsky-affirmative-bot/database drizzle:generate を実行し、生成された SQL・snapshot・journal を PR に含めること。" >&2
    if grep -q "created or renamed" "$log"; then
        echo "（rename か新規かの質問が出ている。手元で対話的に実行して答えること）" >&2
    fi
    [ -n "$changes" ] && echo "$changes" >&2
    git --no-pager diff --stat -- drizzle >&2 || true
    restore
    exit 1
fi
echo "drizzle/ はスキーマ定義と一致している（生成漏れなし）"
