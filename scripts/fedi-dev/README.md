# 開発用 Misskey

Fediverse 版botたん（`apps/fedi_bot_server`）を手元で動かすための Misskey。misskey.io の元になっている
2025.4.1 を使う。連合はしない。

## 起動

```sh
docker compose -f scripts/fedi-dev/compose.yml up -d
```

`http://127.0.0.1:3390` で開く（ポートは `FEDI_DEV_MISSKEY_PORT` で変えられる。3000 と 3300 は
ほかの開発サーバが使っていることが多い）。

## アカウントを作る

最初の1人は管理者になり、そのトークンでほかのアカウントを作れる。返ってくる JSON の `token` が
そのアカウントのアクセストークン。

```sh
M=http://127.0.0.1:3390/api
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"devpass-admin"}' $M/admin/accounts/create
# 管理者トークンで botたん とテスト用ユーザーを作る
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"i":"<admin token>","username":"bottan","password":"devpass-bottan"}' $M/admin/accounts/create
# botたんには Bot フラグを立てる
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"i":"<bottan token>","isBot":true}' $M/i/update
```

`#nobot` の扱いを試すなら、テスト用ユーザーの `description` に `#nobot` を入れる。

## botたんを動かす

開発用DB（`compose.dev.yml`）に `fedi_followers` を作ってから起動する。

```sh
docker exec -i bsky-affirmative-bot-postgres-1 psql -U postgres -d nagi_dev \
  < packages/database/drizzle/legacy/0107_fedi_followers.sql
pnpm --filter fedi-bot-server build
cd apps/fedi_bot_server
FEDI_MISSKEY_ORIGIN=http://127.0.0.1:3390 FEDI_MISSKEY_TOKEN=<bottan token> \
  ALLOW_DEV_FEDI_WRITES=true FEDI_FOLLOWER_SYNC_INTERVAL_MS=30000 \
  node --env-file=../../.env dist/index.js
```

テスト用ユーザーで botたん をフォローすると、フォローが返り、そのユーザーのノートに定型文が返る
（1人10分に1回）。

## 定期ポストと返答を試す

botたんを起動すると `127.0.0.1:3005` で定期ポストを受ける。biorhythm_server を動かさずに試すなら、
受け口へ直接送り、返ってきたノート ID を biorhythm_server と同じ形で記録する。

```sh
curl -s -X POST -H 'Content-Type: application/json' \
  -d '{"kind":"morning","text":"犬派？猫派？\n\n#全肯定質問コーナー"}' http://127.0.0.1:3005/posts/scheduled
# => {"uri":"<note id>","cid":"<note id>"}
cd apps/fedi_bot_server
node --env-file=../../.env --input-type=module -e '
import { setFediQuestionState, client } from "@bsky-affirmative-bot/database";
await setFediQuestionState({ noteId: "<note id>", theme: "犬派？猫派？" });
await client.end();'
```

テスト用ユーザーでそのノートに返信すると、botたんが1回だけ答える。気まぐれは `kind: "whimsical"` で送り、
`setFediScheduledPostContext({ noteId, text })` で記録する。

## 占い・性格分析を試す

テスト用ユーザーで botたん にメンションして「占って」「性格分析して」と頼む。性格分析は、使えるノート
（公開範囲 public / home、CW 無し）が20件無いと「もう少し溜まってから」と返す。

ドライブの置き場所（`/misskey/files`）は `files-permissions` が起動前に Misskey の uid（991）へ合わせる。
これが無いとアップロードが EACCES（API は 500）になる。

## 片付け

```sh
docker compose -f scripts/fedi-dev/compose.yml down      # データを残す
docker compose -f scripts/fedi-dev/compose.yml down -v   # データも消す
```
