#!/usr/bin/env bash
# scripts/deploy.sh
#
# main への push を受けた呼び出し側（本番ではリポジトリ外の webhook）が実行する。
# 呼び出し側に求めること（同時に1本だけ・stdin を閉じる・全体タイムアウトなど）は AGENTS.md の
# 「デプロイ（deploy.sh）」節を参照。TTY も stdin も無い前提で、どこでも入力を待たない。
#
# 差分の基準は「最後に成功したデプロイの SHA」（状態ファイル、#347）。pull の前後ではない。
# 失敗したデプロイを再実行したとき、pull の差分はゼロでも、成功 SHA からの差分で
# DB push と再起動をやり直す。状態ファイルが無い・壊れている・その SHA が使えないときは、
# 取りこぼすより全部やる（全アプリ再起動・DB push・Lexicon 公開・検索 gateway の再作成）。
#
# 完了・失敗・タイムアウトは scripts/deploy-notify.sh が Discord（OPS_DISCORD_WEBHOOK_URL）へ知らせる。
# 新しいコミットが無い（成功 SHA = HEAD）デプロイが成功したときは知らせない。

set -euo pipefail

PROJECT_ROOT="/home/suibari/work/bsky-affirmative-bot"

# 全体を関数にしてから呼ぶ。bash は script を読みながら実行するので、関数にしておけば
# 実行前に全体を読み終える（pull で自分自身が書き換わっても、途中から別の版を読まない）。
main() {
cd "$PROJECT_ROOT"
exec </dev/null
export GIT_TERMINAL_PROMPT=0

# 最後に成功したデプロイの SHA。.git の中に置く: git の管理外で pull でも消えず、
# リポジトリと同じ持ち主なので deploy.sh から書ける。clone し直せば消え、そのときは全部やる。
STATE_FILE="${DEPLOY_STATE_FILE:-$PROJECT_ROOT/.git/bot-tan-deploy/last-success-sha}"
DRIZZLE_PUSH_TIMEOUT_SEC="${DRIZZLE_PUSH_TIMEOUT_SEC:-120}"
ALL_APPS="bsky-bot-server nagi-bot-server biorhythm-server labeler-server @bsky-affirmative-bot/discord-bot nagi-appview fedi-bot-server"

STAGE="start"
STAGE_DETAIL=""
OLD_COMMIT=""
NEW_COMMIT=""
BASE=""
BASE_NOTE=""
FULL=false
NO_CHANGE=false
NOTIFIED=false
RESTARTED=()
trap on_exit EXIT
trap on_term TERM

STAGE="git-pull"
OLD_COMMIT="$(git rev-parse HEAD)"
git pull origin main
NEW_COMMIT="$(git rev-parse HEAD)"

STAGE="resolve-base"
if BASE="$(last_success_sha)"; then
    if [ "$BASE" = "$NEW_COMMIT" ]; then
        NO_CHANGE=true
    fi
else
    FULL=true
    BASE_NOTE="⚠️ 前回の成功 SHA が使えないため（${BASE}）、全体を反映した"
    BASE=""
    echo "$BASE_NOTE" >&2
fi
echo "Deploy base: ${BASE:-（なし・全体を反映）} -> $NEW_COMMIT (pulled $OLD_COMMIT -> $NEW_COMMIT)"

# 依存関係のインストールとビルド
STAGE="pnpm-install"
pnpm install --frozen-lockfile
STAGE="pnpm-build"
pnpm build

STAGE="detect-changes"
RESTART_BOT=false
RESTART_NAGI_BOT=false
RESTART_BIO=false
RESTART_LABELER=false
RESTART_DISCORD=false
RESTART_NAGI_APPVIEW=false
RESTART_FEDI=false
RESTART_SEARXNG=false
SEARXNG_FAILED=false
APPVIEW_FAILED=false
ANNOUNCEMENT_FAILED=false
LEXICON_FAILED=false
PUSH_DB=false
PUBLISH_LEXICON=false

if [ "$FULL" = true ]; then
    CHANGED_PACKAGES="$ALL_APPS"
    PUSH_DB=true
    PUBLISH_LEXICON=true
    RESTART_SEARXNG=true
    DIFF_FILES=""
else
    # 変更があった場所を特定（成功 SHA から HEAD まで）
    DIFF_FILES="$(git diff --name-only "$BASE" "$NEW_COMMIT")"

    # 変更のあったワークスペースと、それに依存するアプリだけを再起動する（pnpm の `...[<commit>]`）。
    # テスト・文書・手動スクリプトだけの変更では再起動しない。再起動のたびに Nagi AppView の
    # API が止まるので、無関係な変更で止めない（#274）。
    CHANGED_PACKAGES=""
    if CHANGED_JSON="$(pnpm --filter "...[$BASE]" \
        --changed-files-ignore-pattern "**/test/**" \
        --changed-files-ignore-pattern "**/scripts/**" \
        --changed-files-ignore-pattern "**/*.md" \
        ls --depth -1 --json 2>/dev/null)"; then
        CHANGED_PACKAGES="$(printf '%s' "$CHANGED_JSON" \
            | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{for(const p of JSON.parse(s||"[]"))console.log(p.name)})')"
        echo "Changed workspaces: $(echo $CHANGED_PACKAGES)"
    else
        # 判定に失敗したら、取りこぼすより全部再起動する。
        echo "⚠️  Failed to detect changed workspaces; restarting everything." >&2
        CHANGED_PACKAGES="$ALL_APPS"
    fi

    # 検索 gateway（searxng/）。唯一 systemd ではなく Docker で動かしている。
    if echo "$DIFF_FILES" | grep -Eq "^searxng/|^scripts/deploy-searxng\.sh$"; then
        RESTART_SEARXNG=true
    fi

    # DB 判定
    if echo "$DIFF_FILES" | grep -Eq \
        "^packages/database/(src/(schema|nagiSchema)\.ts|drizzle/|drizzle\.config\.cjs)"; then
        PUSH_DB=true
    fi

    # Lexicon 判定
    if echo "$DIFF_FILES" | grep -q "packages/nagi-lexicon/lexicons/"; then
        PUBLISH_LEXICON=true
    fi
fi

changed() {
    echo "$CHANGED_PACKAGES" | tr ' ' '\n' | grep -qxF "$1"
}

changed bsky-bot-server && RESTART_BOT=true
changed nagi-bot-server && RESTART_NAGI_BOT=true
changed biorhythm-server && RESTART_BIO=true
changed labeler-server && RESTART_LABELER=true
changed @bsky-affirmative-bot/discord-bot && RESTART_DISCORD=true
changed nagi-appview && RESTART_NAGI_APPVIEW=true
changed fedi-bot-server && RESTART_FEDI=true

if [ "$PUSH_DB" = true ]; then
    echo "♻️  Pushing DB..."
    STAGE="drizzle-push"
    STAGE_DETAIL="DB のスキーマ反映（drizzle:push）が失敗しました。サービスは再起動していません。本番機で \`pnpm --filter ./packages/database drizzle:push\` を手で実行して原因を確かめてください。"
    # drizzle-kit は確認プロンプト（データ消失の Y/n、rename/create の選択）を出すと、
    # 答える先が無いまま止まる。上限を超えたら子プロセスごと止める（timeout はプロセスグループへ送る）。
    # --force（自動承認）は使わない（オーナー決定）。
    if timeout --kill-after=10s "${DRIZZLE_PUSH_TIMEOUT_SEC}s" pnpm --filter ./packages/database drizzle:push; then
        push_rc=0
    else
        push_rc=$?
    fi
    if [ "$push_rc" -eq 124 ] || [ "$push_rc" -eq 137 ]; then
        echo "⏱️ drizzle:push が ${DRIZZLE_PUSH_TIMEOUT_SEC} 秒で終わらないので止めた。" >&2
        NOTIFIED=true
        notify --kind timeout --stage drizzle-push --from "${BASE:-$OLD_COMMIT}" --to "$NEW_COMMIT" \
            --restarted "" --duration "$SECONDS" --detail "$(drizzle_timeout_detail)"
        exit 1
    elif [ "$push_rc" -ne 0 ]; then
        exit "$push_rc"
    fi
    STAGE_DETAIL=""
fi

# 実際の再起動処理

# Git差分がなくても上流イメージを確認する。失敗しても他appsは更新するが、
# 最後に非ゼロで終了し、検索基盤の更新失敗を成功扱いしない。
STAGE="searxng"
SEARXNG_ARGS=()
if [ "$RESTART_SEARXNG" = true ]; then
    SEARXNG_ARGS=(--force-recreate)
fi
if bash scripts/deploy-searxng.sh "${SEARXNG_ARGS[@]}"; then
    [ "$RESTART_SEARXNG" = true ] && RESTARTED+=("search-gateway")
else
    SEARXNG_FAILED=true
    echo "⚠️ 検索 gateway の更新に失敗。他のサービスは続行する。" >&2
fi

if [ "$RESTART_BIO" = true ]; then
    echo "♻️  Restarting Biorhythm Server..."
    restart_unit biorhythm-server.service
fi

if [ "$RESTART_BOT" = true ]; then
    echo "♻️  Restarting Bot Server..."
    # 起動回数の上限（scripts/systemd/bot-login.conf）は手動の restart も数える。
    # 短時間のデプロイが重なっても拒否されないよう、先に数え直す。
    sudo systemctl reset-failed bsky-bot.service 2>/dev/null || true
    restart_unit bsky-bot.service
fi

if [ "$RESTART_NAGI_BOT" = true ]; then
    echo "♻️  Restarting Nagi Bot Server..."
    # 起動回数の上限（scripts/systemd/bot-login.conf）は手動の restart も数える。
    # 短時間のデプロイが重なっても拒否されないよう、先に数え直す。
    sudo systemctl reset-failed nagi-bot.service 2>/dev/null || true
    restart_unit nagi-bot.service
fi

if [ "$RESTART_LABELER" = true ]; then
    echo "♻️  Restarting Labeler Server..."
    restart_unit labeler-server.service
fi

if [ "$RESTART_DISCORD" = true ]; then
    echo "♻️  Restarting Discord Bot..."
    restart_unit discord-bot.service
fi

if [ "$RESTART_NAGI_APPVIEW" = true ]; then
    if systemctl is-enabled --quiet nagi-appview-api-1.service 2>/dev/null; then
        # 分離後（#274）。indexer の再起動中は取り込みが遅れるだけで、API は止まらない。
        # API は1本ずつ再起動し、戻ったのを確かめてから次へ進む。戻らなければ残りは
        # 再起動せず、動いているほうで応答を続ける。
        echo "♻️  Restarting Nagi AppView indexer..."
        restart_unit nagi-appview-indexer.service
        for i in 1 2; do
            instance="api-${i}"
            port=$((3211 + i))
            echo "♻️  Restarting Nagi AppView ${instance}..."
            restart_unit "nagi-appview-${instance}.service"
            if ! wait_appview_api "$instance" "$port"; then
                echo "❌ Nagi AppView ${instance} did not come back on :${port}; skipping the rest." >&2
                APPVIEW_FAILED=true
                break
            fi
        done
    else
        echo "♻️  Restarting Nagi AppView..."
        restart_unit nagi-appview.service
    fi
fi

if [ "$RESTART_FEDI" = true ]; then
    echo "♻️  Restarting Fedi Bot..."
    restart_unit fedi-bot.service
fi

# お知らせのリアクション対象のレコード。まだ無いものだけを置くので、失敗しても次のデプロイで拾う。
STAGE="announcement-record"
if ! pnpm --filter nagi-appview announcement:record; then
    ANNOUNCEMENT_FAILED=true
    echo "⚠️ お知らせのレコードを置けなかった。他の処理は続行する。" >&2
fi

if [ "$PUBLISH_LEXICON" = true ]; then
    echo "♻️  Publishing Lexicon..."
    STAGE="lexicon-publish"
    if ! pnpm --filter ./packages/nagi-lexicon lex:publish; then
        LEXICON_FAILED=true
        echo "⚠️ Lexicon を公開できなかった。" >&2
    fi
fi

# 成功 SHA を進めるかどうか。基準は「再実行で拾い直せるか」:
# - お知らせのレコードと検索 gateway のイメージ更新は差分に関係なく毎回走るので、失敗しても進める。
# - 差分で決まる処理（AppView の再起動、Lexicon の公開、bind mount 変更による検索 gateway の再作成）が
#   失敗したら進めない。進めると再実行の差分から消え、二度と行われない。
STAGE="record-success"
FAILED_ITEMS=()
ADVANCE=true
if [ "$SEARXNG_FAILED" = true ]; then
    FAILED_ITEMS+=(searxng)
    [ "$RESTART_SEARXNG" = true ] && ADVANCE=false
fi
if [ "$APPVIEW_FAILED" = true ]; then
    FAILED_ITEMS+=(appview)
    ADVANCE=false
fi
if [ "$ANNOUNCEMENT_FAILED" = true ]; then
    FAILED_ITEMS+=(announcement)
fi
if [ "$LEXICON_FAILED" = true ]; then
    FAILED_ITEMS+=(lexicon)
    ADVANCE=false
fi
if [ "$ADVANCE" = true ]; then
    record_success "$NEW_COMMIT"
fi

SUMMARY=()
[ "$PUSH_DB" = true ] && SUMMARY+=("DB push: 実施")
[ "$PUBLISH_LEXICON" = true ] && [ "$LEXICON_FAILED" = false ] && SUMMARY+=("Lexicon: 公開")

if [ "${#FAILED_ITEMS[@]}" -gt 0 ]; then
    if [ "$ADVANCE" = true ]; then
        SUMMARY+=("成功 SHA は進めた（失敗した処理は次のデプロイでも毎回走る）")
    else
        SUMMARY+=("成功 SHA は進めていない（再実行で再起動などをやり直す）")
    fi
    NOTIFIED=true
    notify --kind partial --from "${BASE:-$OLD_COMMIT}" --to "$NEW_COMMIT" --failed "${FAILED_ITEMS[*]}" \
        --restarted "${RESTARTED[*]:-}" --duration "$SECONDS" --detail "$(join_lines "${SUMMARY[@]}")"
fi

if [ "$APPVIEW_FAILED" = true ]; then
    echo "❌ Nagi AppView の API が再起動後に応答しませんでした。journalctl -u nagi-appview-api-* を確認してください。" >&2
    exit 1
fi

if [ "$LEXICON_FAILED" = true ]; then
    echo "❌ 他の更新は完了しましたが、Lexicon を公開できませんでした。pnpm --filter ./packages/nagi-lexicon lex:publish で公開し直せます。" >&2
    exit 1
fi

if [ "$ANNOUNCEMENT_FAILED" = true ]; then
    echo "❌ 他の更新は完了しましたが、お知らせのレコードを置けませんでした。pnpm --filter nagi-appview announcement:record で置き直せます。" >&2
    exit 1
fi

if [ "$SEARXNG_FAILED" = true ]; then
    echo "❌ 他appsの更新は完了しましたが、SearXNGの更新に失敗しました。" >&2
    exit 1
fi

STAGE="done"
NOTIFIED=true
if [ "$NO_CHANGE" = true ]; then
    echo "✅ Deployment completed: no new commits since $NEW_COMMIT (not notified)"
else
    notify --kind success --from "${BASE:-$OLD_COMMIT}" --to "$NEW_COMMIT" --base-note "$BASE_NOTE" \
        --restarted "${RESTARTED[*]:-}" --duration "$SECONDS" --detail "$(join_lines "${SUMMARY[@]:-}")"
fi
echo "✅ Deployment completed: ${BASE:-$OLD_COMMIT} -> $NEW_COMMIT"
}

# 通知の失敗でデプロイの結果を変えない。
notify() {
    bash "$PROJECT_ROOT/scripts/deploy-notify.sh" "$@" || true
}

join_lines() {
    local IFS=$'\n'
    printf '%s' "$*"
}

# 状態ファイルの SHA を返す。使えなければ理由を出して非ゼロ。
last_success_sha() {
    local sha
    if [ ! -f "$STATE_FILE" ]; then
        printf '状態ファイルが無い'
        return 1
    fi
    sha="$(head -c 200 "$STATE_FILE" | tr -d '[:space:]')"
    if ! [[ "$sha" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]]; then
        printf '状態ファイルが壊れている'
        return 1
    fi
    if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
        printf '成功 SHA %s がリポジトリに無い' "${sha:0:7}"
        return 1
    fi
    if ! git merge-base --is-ancestor "$sha" "$NEW_COMMIT" 2>/dev/null; then
        printf '成功 SHA %s が main の祖先ではない' "${sha:0:7}"
        return 1
    fi
    printf '%s' "$sha"
}

record_success() {
    local tmp
    mkdir -p "$(dirname "$STATE_FILE")"
    tmp="$STATE_FILE.tmp.$$"
    printf '%s\n' "$1" >"$tmp"
    mv -f "$tmp" "$STATE_FILE"
}

restart_unit() {
    STAGE="restart:$1"
    sudo systemctl restart "$1"
    RESTARTED+=("${1%.service}")
}

# API が待ち受けを再開したかを確かめる。次の API を止める前に、こちらが応答できる状態にする。
wait_appview_api() {
    local instance="$1" port="$2"
    for _ in $(seq 1 "${NAGI_APPVIEW_HEALTH_TRIES:-60}"); do
        if curl -sf --max-time 2 "http://127.0.0.1:${port}/health" | grep -q "\"instance\":\"${instance}\""; then
            return 0
        fi
        sleep 0.5
    done
    return 1
}

drizzle_timeout_detail() {
    cat <<EOF
drizzle:push が ${DRIZZLE_PUSH_TIMEOUT_SEC} 秒で終わらなかったので、子プロセスごと止めました。drizzle-kit が確認プロンプト（データ消失の Y/n、rename/create の選択）で待っていた可能性が高いです。プロンプト待ちは通常 DDL の適用前なので、スキーマはまだ変わっていないはずです。
サービスは再起動していません（ただし dist は新しいビルドに置き換わっています。落ちて再起動したサービスは新しいコードで動きます）。
復旧: 本番機で \`cd $PROJECT_ROOT && pnpm --filter ./packages/database drizzle:push\` を手で実行し、プロンプトに答えて差分を収束させてください（もう一度実行して変更なしと出れば収束）。そのあとデプロイを再実行してください。
EOF
}

on_exit() {
    local rc=$?
    trap - EXIT
    if [ "$rc" -ne 0 ] && [ "$NOTIFIED" = false ]; then
        NOTIFIED=true
        notify --kind failure --stage "$STAGE" --from "${BASE:-$OLD_COMMIT}" --to "$NEW_COMMIT" \
            --restarted "${RESTARTED[*]:-}" --duration "$SECONDS" --detail "$STAGE_DETAIL"
    fi
    exit "$rc"
}

# 呼び出し側が全体タイムアウトで打ち切ったとき（SIGTERM）。
on_term() {
    trap - TERM
    if [ "$NOTIFIED" = false ]; then
        NOTIFIED=true
        notify --kind timeout --stage "$STAGE" --from "${BASE:-$OLD_COMMIT}" --to "$NEW_COMMIT" \
            --restarted "${RESTARTED[*]:-}" --duration "$SECONDS" \
            --detail "deploy.sh が停止の合図（SIGTERM）を受けました。呼び出し側が全体タイムアウトで打ち切った可能性があります。"
    fi
    exit 143
}

main "$@"
exit
