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
  < packages/database/drizzle/0107_fedi_followers.sql
pnpm --filter fedi-bot-server build
cd apps/fedi_bot_server
FEDI_MISSKEY_ORIGIN=http://127.0.0.1:3390 FEDI_MISSKEY_TOKEN=<bottan token> \
  ALLOW_DEV_FEDI_WRITES=true FEDI_FOLLOWER_SYNC_INTERVAL_MS=30000 \
  node --env-file=../../.env dist/index.js
```

テスト用ユーザーで botたん をフォローすると、フォローが返り、そのユーザーのノートに定型文が返る
（1人10分に1回）。

## 片付け

```sh
docker compose -f scripts/fedi-dev/compose.yml down      # データを残す
docker compose -f scripts/fedi-dev/compose.yml down -v   # データも消す
```
