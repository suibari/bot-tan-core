#!/usr/bin/env bash
# scripts/deploy-notify.sh
# デプロイの完了・失敗・タイムアウトを運用アラートの Discord（OPS_DISCORD_WEBHOOK_URL）へ知らせる（#347）。
# scripts/deploy.sh と scripts/github-webhook/webhook_server.py から呼ばれる。
#
#   deploy-notify.sh --kind success|failure|partial|timeout [--from SHA] [--to SHA] [--stage 段階名]
#                    [--restarted "svc svc"] [--duration 秒] [--failed "searxng appview ..."]
#                    [--detail 本文] [--base-note 基準の説明] [--print]
#
# - 送るのは本番だけ。biorhythm_server の opsAlertsAllowed と同じく NODE_ENV=production か
#   ALLOW_DEV_OPS_ALERTS=true のとき。値は環境変数を優先し、無ければ .env から読む（dotenv と同じ優先順）。
#   .env は source しない（ほかの秘密を環境へ広げない・任意のコードを実行しない）。
# - Webhook URL は秘密情報。引数にもログにも出さず、curl へは標準入力の設定として渡す。
# - 通知の失敗でデプロイの結果を変えない。この script は常に 0 で終わる。
# - --print は送らずに本文だけを標準出力へ出す（確認用）。

set -uo pipefail

PROJECT_ROOT="${DEPLOY_PROJECT_ROOT:-$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)}"
ENV_FILE="${DEPLOY_ENV_FILE:-$PROJECT_ROOT/.env}"

KIND="" FROM="" TO="" STAGE="" RESTARTED="" DURATION="" FAILED="" DETAIL="" BASE_NOTE="" PRINT=false
while [ $# -gt 0 ]; do
    case "$1" in
        --kind) KIND="${2:-}"; shift 2 ;;
        --from) FROM="${2:-}"; shift 2 ;;
        --to) TO="${2:-}"; shift 2 ;;
        --stage) STAGE="${2:-}"; shift 2 ;;
        --restarted) RESTARTED="${2:-}"; shift 2 ;;
        --duration) DURATION="${2:-}"; shift 2 ;;
        --failed) FAILED="${2:-}"; shift 2 ;;
        --detail) DETAIL="${2:-}"; shift 2 ;;
        --base-note) BASE_NOTE="${2:-}"; shift 2 ;;
        --print) PRINT=true; shift ;;
        *) echo "[deploy-notify] unknown argument: $1" >&2; exit 0 ;;
    esac
done

# 環境変数があればそれを、無ければ .env の最後の定義を返す（dotenv と同じく既存の環境変数を上書きしない）。
env_value() {
    local name="$1" line value
    if [ -n "${!name+x}" ]; then
        printf '%s' "${!name}"
        return
    fi
    [ -r "$ENV_FILE" ] || return 0
    line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?${name}[[:space:]]*=" "$ENV_FILE" 2>/dev/null | tail -n 1)"
    [ -n "$line" ] || return 0
    value="${line#*=}"
    value="${value#"${value%%[![:space:]]*}"}"
    case "$value" in
        \"*) value="${value#\"}"; value="${value%%\"*}" ;;
        \'*) value="${value#\'}"; value="${value%%\'*}" ;;
        *) value="${value%%[[:space:]]#*}"; value="${value%"${value##*[![:space:]]}"}" ;;
    esac
    printf '%s' "$value"
}

short() { printf '%s' "${1:0:7}"; }

format_duration() {
    local s="${1:-}"
    case "$s" in ''|*[!0-9]*) return ;; esac
    if [ "$s" -ge 60 ]; then
        printf '%d分%02d秒' $((s / 60)) $((s % 60))
    else
        printf '%d秒' "$s"
    fi
}

range_line() {
    if [ -n "$FROM" ] && [ -n "$TO" ]; then
        printf '`%s` → `%s`' "$(short "$FROM")" "$(short "$TO")"
    elif [ -n "$TO" ]; then
        printf '→ `%s`（前回の成功 SHA なし）' "$(short "$TO")"
    fi
}

restarted_line() {
    if [ -n "$RESTARTED" ]; then
        printf '再起動: %s' "$(echo $RESTARTED | sed 's/ /, /g')"
    else
        printf '再起動: なし'
    fi
}

failed_item() {
    case "$1" in
        searxng) printf -- '- 検索 gateway（SearXNG）: `bash scripts/deploy-searxng.sh` で更新し直せます' ;;
        appview) printf -- '- Nagi AppView の API が再起動後に応答しません: `journalctl -u nagi-appview-api-*` を確認' ;;
        announcement) printf -- '- お知らせのレコード: 次のデプロイで拾います（手動なら `pnpm --filter nagi-appview announcement:record`）' ;;
        lexicon) printf -- '- Lexicon の公開: `pnpm --filter ./packages/nagi-lexicon lex:publish`' ;;
        *) printf -- '- %s' "$1" ;;
    esac
}

HOST="$(hostname 2>/dev/null || echo unknown)"
RANGE="$(range_line)"
TOOK="$(format_duration "$DURATION")"
RETRY='再実行すると、最後に成功した SHA からの差分で DB push・再起動をやり直します（webhook の再送か `bash scripts/deploy.sh`）。'

case "$KIND" in
    success)
        MESSAGE="✅ **デプロイ完了** ($HOST)"
        [ -n "$RANGE" ] && MESSAGE+=$'\n'"$RANGE"
        [ -n "$BASE_NOTE" ] && MESSAGE+=$'\n'"$BASE_NOTE"
        MESSAGE+=$'\n'"$(restarted_line)"
        [ -n "$DETAIL" ] && MESSAGE+=$'\n'"$DETAIL"
        [ -n "$TOOK" ] && MESSAGE+=$'\n'"所要時間: $TOOK"
        ;;
    partial)
        MESSAGE="⚠️ **デプロイ一部失敗**（ほかの更新は完了） ($HOST)"
        [ -n "$RANGE" ] && MESSAGE+=$'\n'"$RANGE"
        MESSAGE+=$'\n'"失敗した処理:"
        for item in $FAILED; do
            MESSAGE+=$'\n'"$(failed_item "$item")"
        done
        MESSAGE+=$'\n'"$(restarted_line)"
        [ -n "$TOOK" ] && MESSAGE+=$'\n'"所要時間: $TOOK"
        [ -n "$DETAIL" ] && MESSAGE+=$'\n'"$DETAIL"
        ;;
    failure)
        MESSAGE="❌ **デプロイ失敗**: 段階 \`${STAGE:-不明}\` ($HOST)"
        [ -n "$RANGE" ] && MESSAGE+=$'\n'"$RANGE"
        MESSAGE+=$'\n'"$(restarted_line)"
        [ -n "$TOOK" ] && MESSAGE+=$'\n'"所要時間: $TOOK"
        [ -n "$DETAIL" ] && MESSAGE+=$'\n'"$DETAIL"
        MESSAGE+=$'\n'"ログ: \`journalctl -u github-webhook\`"
        MESSAGE+=$'\n'"$RETRY"
        ;;
    timeout)
        MESSAGE="⏱️ **デプロイ中断（タイムアウト）**: 段階 \`${STAGE:-不明}\` ($HOST)"
        [ -n "$RANGE" ] && MESSAGE+=$'\n'"$RANGE"
        MESSAGE+=$'\n'"$(restarted_line)"
        [ -n "$TOOK" ] && MESSAGE+=$'\n'"所要時間: $TOOK"
        [ -n "$DETAIL" ] && MESSAGE+=$'\n'"$DETAIL"
        MESSAGE+=$'\n'"$RETRY"
        ;;
    *)
        echo "[deploy-notify] unknown kind: ${KIND:-（なし）}" >&2
        exit 0
        ;;
esac
MESSAGE="$(printf '%s' "$MESSAGE" | head -c 1900)"

if [ "$PRINT" = true ]; then
    printf '%s\n' "$MESSAGE"
    exit 0
fi

if [ "$(env_value NODE_ENV)" != production ] && [ "$(env_value ALLOW_DEV_OPS_ALERTS)" != true ]; then
    echo "[deploy-notify] $KIND: 本番ではないので送らない（NODE_ENV=production か ALLOW_DEV_OPS_ALERTS=true で送る）" >&2
    exit 0
fi
WEBHOOK="$(env_value OPS_DISCORD_WEBHOOK_URL)"
WEBHOOK="${WEBHOOK//[[:space:]]/}"
if [ -z "$WEBHOOK" ]; then
    echo "[deploy-notify] $KIND: OPS_DISCORD_WEBHOOK_URL が未設定なので送らない" >&2
    exit 0
fi

PAYLOAD_FILE="$(mktemp)"
trap 'rm -f "$PAYLOAD_FILE"' EXIT
if ! node -e 'process.stdout.write(JSON.stringify({content: process.argv[1], allowed_mentions: {parse: []}}))' \
    "$MESSAGE" >"$PAYLOAD_FILE"; then
    echo "[deploy-notify] $KIND: 本文を JSON にできなかった" >&2
    exit 0
fi

# URL は引数に載せない（ps やエラーメッセージに出さない）。curl の設定として標準入力から渡す。
if printf 'url = "%s"\n' "$WEBHOOK" | curl -fsS -m "${DEPLOY_NOTIFY_TIMEOUT_SEC:-10}" -K - \
    -H 'Content-Type: application/json' --data-binary "@$PAYLOAD_FILE" -o /dev/null 2>/dev/null; then
    echo "[deploy-notify] $KIND を通知した"
else
    echo "[deploy-notify] $KIND の通知に失敗した（デプロイの結果には影響しない）" >&2
fi
exit 0
