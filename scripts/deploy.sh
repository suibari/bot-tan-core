#!/usr/bin/env bash
# scripts/deploy.sh

set -euo pipefail

PROJECT_ROOT="/home/suibari/work/bsky-affirmative-bot"
cd "$PROJECT_ROOT"

# pull前の最新コミットIDを記録
OLD_COMMIT="$(git rev-parse HEAD)"
git pull origin main
NEW_COMMIT="$(git rev-parse HEAD)"

# 依存関係のインストールとビルド
pnpm install --frozen-lockfile
pnpm build

# 変更があった場所を特定
DIFF_FILES="$(git diff --name-only "$OLD_COMMIT" "$NEW_COMMIT")"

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
PUSH_DB=false
PUBLISH_LEXICON=false

# 判定ロジック
# 変更のあったワークスペースと、それに依存するアプリだけを再起動する（pnpm の `...[<commit>]`）。
# テスト・文書・手動スクリプトだけの変更では再起動しない。再起動のたびに Nagi AppView の
# API が止まるので、無関係な変更で止めない（#274）。
CHANGED_PACKAGES=""
if CHANGED_JSON="$(pnpm --filter "...[$OLD_COMMIT]" \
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
    CHANGED_PACKAGES="bsky-bot-server nagi-bot-server biorhythm-server labeler-server @bsky-affirmative-bot/discord-bot nagi-appview fedi-bot-server"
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

# 検索 gateway（searxng/）。唯一 systemd ではなく Docker で動かしている。
if echo "$DIFF_FILES" | grep -Eq "^searxng/|^scripts/deploy-searxng\.sh$"; then
    RESTART_SEARXNG=true
fi

# DB 判定/push
if echo "$DIFF_FILES" | grep -Eq \
    "^packages/database/(src/(schema|nagiSchema)\.ts|drizzle/|drizzle\.config\.cjs)"; then
    PUSH_DB=true
fi

# Lexicon 判定
if echo "$DIFF_FILES" | grep -q "packages/nagi-lexicon/lexicons/"; then
    PUBLISH_LEXICON=true
fi

if [ "$PUSH_DB" = true ]; then
    echo "♻️  Pushing DB..."
    pnpm --filter ./packages/database drizzle:push
fi

# 実際の再起動処理

# Git差分がなくても上流イメージを確認する。失敗しても他appsは更新するが、
# 最後に非ゼロで終了し、検索基盤の更新失敗を成功扱いしない。
SEARXNG_ARGS=()
if [ "$RESTART_SEARXNG" = true ]; then
    SEARXNG_ARGS=(--force-recreate)
fi
if ! bash scripts/deploy-searxng.sh "${SEARXNG_ARGS[@]}"; then
    SEARXNG_FAILED=true
    echo "⚠️ 検索 gateway の更新に失敗。他のサービスは続行する。" >&2
fi

if [ "$RESTART_BIO" = true ]; then
    echo "♻️  Restarting Biorhythm Server..."
    sudo systemctl restart biorhythm-server.service
fi

if [ "$RESTART_BOT" = true ]; then
    echo "♻️  Restarting Bot Server..."
    # 起動回数の上限（scripts/systemd/bot-login.conf）は手動の restart も数える。
    # 短時間のデプロイが重なっても拒否されないよう、先に数え直す。
    sudo systemctl reset-failed bsky-bot.service 2>/dev/null || true
    sudo systemctl restart bsky-bot.service
fi

if [ "$RESTART_NAGI_BOT" = true ]; then
    echo "♻️  Restarting Nagi Bot Server..."
    # 起動回数の上限（scripts/systemd/bot-login.conf）は手動の restart も数える。
    # 短時間のデプロイが重なっても拒否されないよう、先に数え直す。
    sudo systemctl reset-failed nagi-bot.service 2>/dev/null || true
    sudo systemctl restart nagi-bot.service
fi

if [ "$RESTART_LABELER" = true ]; then
    echo "♻️  Restarting Labeler Server..."
    sudo systemctl restart labeler-server.service
fi

if [ "$RESTART_DISCORD" = true ]; then
    echo "♻️  Restarting Discord Bot..."
    sudo systemctl restart discord-bot.service
fi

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

if [ "$RESTART_NAGI_APPVIEW" = true ]; then
    if systemctl is-enabled --quiet nagi-appview-api-1.service 2>/dev/null; then
        # 分離後（#274）。indexer の再起動中は取り込みが遅れるだけで、API は止まらない。
        # API は1本ずつ再起動し、戻ったのを確かめてから次へ進む。戻らなければ残りは
        # 再起動せず、動いているほうで応答を続ける。
        echo "♻️  Restarting Nagi AppView indexer..."
        sudo systemctl restart nagi-appview-indexer.service
        for i in 1 2; do
            instance="api-${i}"
            port=$((3211 + i))
            echo "♻️  Restarting Nagi AppView ${instance}..."
            sudo systemctl restart "nagi-appview-${instance}.service"
            if ! wait_appview_api "$instance" "$port"; then
                echo "❌ Nagi AppView ${instance} did not come back on :${port}; skipping the rest." >&2
                APPVIEW_FAILED=true
                break
            fi
        done
    else
        echo "♻️  Restarting Nagi AppView..."
        sudo systemctl restart nagi-appview.service
    fi
fi

if [ "$RESTART_FEDI" = true ]; then
    echo "♻️  Restarting Fedi Bot..."
    sudo systemctl restart fedi-bot.service
fi

# お知らせのリアクション対象のレコード。まだ無いものだけを置くので、失敗しても次のデプロイで拾う。
if ! pnpm --filter nagi-appview announcement:record; then
    ANNOUNCEMENT_FAILED=true
    echo "⚠️ お知らせのレコードを置けなかった。他の処理は続行する。" >&2
fi

if [ "$PUBLISH_LEXICON" = true ]; then
    echo "♻️  Publishing Lexicon..."
    pnpm --filter ./packages/nagi-lexicon lex:publish
fi

if [ "$APPVIEW_FAILED" = true ]; then
    echo "❌ Nagi AppView の API が再起動後に応答しませんでした。journalctl -u nagi-appview-api-* を確認してください。" >&2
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
echo "✅ Deployment completed: $OLD_COMMIT -> $NEW_COMMIT"
