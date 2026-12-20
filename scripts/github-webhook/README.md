# GitHub Webhook（自動デプロイ）

main への push を GitHub Webhook で受けて、リポジトリごとの反映を回す。本番機（raspberrypi）では
`github-webhook.service` が `/opt/github-webhook/webhook_server.py` を uvicorn で動かしている。

**このディレクトリの `webhook_server.py` が正本**（#347 で取り込んだ）。それまで正本はリポジトリに無く、
本番機の `/opt/github-webhook/` にだけあった。

## それまでの本番（2026-12 に実物を確認済み）

置き換え後もこのまま動くことを前提にしている。

- FastAPI で `POST /webhook` だけを受ける。署名検証なし。
- unit（`github-webhook.service`）:
  - `User=suibari`、`WorkingDirectory=/opt/github-webhook`、`Restart=always`
  - `EnvironmentFile=/opt/github-webhook/deploy.env`（中身は `GOAT_USERNAME` / `GOAT_PASSWORD` だけ。webhook の秘密は無い）
  - `Description=GitHub Webhook Server`、`After=network.target`
  - `Environment="PATH=/home/linuxbrew/.linuxbrew/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"`（先頭の linuxbrew は goat 0.2.10 のため）
  - `ExecStart=/opt/github-webhook/venv/bin/uvicorn webhook_server:app --host 127.0.0.1 --port 9000`
- ref が `refs/heads/main` のときだけ、`repository.name` で3つに分ける。

  | リポジトリ | 実行するもの（順に） |
  |---|---|
  | bot-tan-core | `/bin/bash /home/suibari/work/bsky-affirmative-bot/scripts/deploy.sh` |
  | bsky_feed_LikesBack | `git -C /home/suibari/work/bsky_feed_LikesBack pull origin main` → `sudo systemctl restart bsky-feed-likesback.service` |
  | bsky_feed_LikeTracer | `git -C /home/suibari/work/bsky_feed_LikeTracer pull origin main` → `sudo systemctl restart bsky-feed-liketracer.service` |

  フィードの2サービスはいま止まっているが、廃止は決まっていないので処理は残している。

## このファイルがすること

| | |
|---|---|
| 受付 | `POST /webhook`（`GITHUB_WEBHOOK_PATH` で変更可）。ほかのパスは `404`、`/webhook` への POST 以外は `405` |
| 振り分け | 上の表と同じコマンド。`repository.full_name` があればそれで判定し、owner が `suibari` 以外なら無視。無ければ `repository.name` で判定（それまでの本番と同じ） |
| 無視 | 知らないリポジトリ・main 以外のブランチ・push 以外のイベントは `200 ignored` で何もしない。`ping` は `200 pong` |
| 応答 | 受けたらすぐ `202`。実行の完了を待たない |
| 直列キュー | 実行は全リポジトリを通して1本ずつ。待ちはリポジトリごとに1件へまとめる（同じリポジトリの push が何件来ても最新で1回。別のリポジトリの push は消えない） |
| 打ち切り | bot-tan-core は1回 `DEPLOY_TIMEOUT_SEC`（既定1800秒）、フィードは1コマンド `FEED_TIMEOUT_SEC`（既定300秒）。プロセスグループへ SIGTERM → `DEPLOY_TERM_GRACE_SEC`（既定30秒）で SIGKILL |
| 失敗 | フィードは pull が失敗しても restart まで進む（それまでどおり）。終了コードはログに残す。失敗・打ち切りのあとも次の依頼を処理する |
| 署名 | 段階的に入れる（下の「署名検証を有効にする」）。既定はそれまでどおり検証なしで受け付け、起動時と受付ごとに警告を出す |

デプロイの通知（完了・失敗・タイムアウト）は `scripts/deploy.sh` と `scripts/deploy-notify.sh` が送る。
SIGTERM を受けた deploy.sh は段階名つきでタイムアウトを知らせる。SIGKILL まで要ったときだけ、この
サーバが `deploy-notify.sh` で知らせる。フィードの失敗は通知せず、ログ（`journalctl -u github-webhook`）だけ。

依存は標準ライブラリだけ（ASGI アプリを直接書いている）。本番の venv（Python 3.11.2 / uvicorn 0.34.2、
確認済み）にある uvicorn でそのまま動く。同じ組み合わせ（Python 3.11 / uvicorn 0.34.2）でテストと起動を確かめている。
venv の FastAPI は使わなくなるが、消さなくてよい。

### 環境変数

どれも任意。**本番の deploy.env に何も足さなくても、それまでどおりに動く。**

| 名前 | 既定 | |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | 空（検証しない） | 設定すると `X-Hub-Signature-256` が必須になり、合わなければ `401` |
| `GITHUB_WEBHOOK_REQUIRE_SIGNATURE` | 空 | `1` のとき、秘密が無ければ全部 `503`（Secret を入れ終えた後の締め付け用） |
| `GITHUB_WEBHOOK_PATH` | `/webhook` | 受けるパス |
| `GITHUB_WEBHOOK_OWNER` | `suibari` | `full_name` の owner がこれ以外なら無視 |
| `DEPLOY_BRANCH_REF` | `refs/heads/main` | |
| `DEPLOY_PROJECT_ROOT` | `/home/suibari/work/bsky-affirmative-bot` | |
| `DEPLOY_SCRIPT` | `<root>/scripts/deploy.sh` | |
| `DEPLOY_NOTIFY_SCRIPT` | `<root>/scripts/deploy-notify.sh` | |
| `DEPLOY_TIMEOUT_SEC` | `1800` | bot-tan-core の1回の上限 |
| `FEED_TIMEOUT_SEC` | `300` | フィードの1コマンドの上限 |
| `DEPLOY_TERM_GRACE_SEC` | `30` | SIGTERM から SIGKILL までの猶予 |

## 本番へ反映する手順（ファイル1枚の置き換え）

オーナーが本番機で行う（#347 の PR では反映しない）。**unit も deploy.env も変えない。**

1. デプロイ中でないことを確かめる（`systemctl status github-webhook` の子プロセスに `deploy.sh` や
   `git pull` が無いこと）。再起動すると実行中の処理は止まる。
2. バックアップを取る

   ```
   sudo cp -a /opt/github-webhook/webhook_server.py /opt/github-webhook/webhook_server.py.bak-$(date +%Y%m%d)
   ```
3. ファイル1枚を上書きして再起動する

   ```
   sudo install -m 644 ~/work/bsky-affirmative-bot/scripts/github-webhook/webhook_server.py /opt/github-webhook/webhook_server.py
   sudo systemctl restart github-webhook.service
   journalctl -u github-webhook -n 20 --no-pager
   ```

   起動ログに `signature verification is DISABLED` の警告が出るのは想定どおり（秘密をまだ入れていないため）。
   `Application startup complete.` が出ていることを確かめる。
4. 確認する。GitHub の各リポジトリの Settings → Webhooks → Recent Deliveries で、
   - ping を送る（または直近の配信を Redeliver する）と `200 {"status": "pong"}` が返る。
     Redeliver は本当に実行されるので、bot-tan-core の main push を選ぶとデプロイが走る（差分が無ければ何も変わらない）。
   - 次の main へのマージで `202 {"status": "queued", "repository": "bot-tan-core"}` が返り、Discord に完了通知が届く。
5. 問題があれば戻す

   ```
   sudo cp -a /opt/github-webhook/webhook_server.py.bak-YYYYMMDD /opt/github-webhook/webhook_server.py
   sudo systemctl restart github-webhook.service
   ```

`KillMode=mixed` と `TimeoutStopSec`（`github-webhook.service.example`）は任意。足すときは
`sudo systemctl edit github-webhook.service` でドロップインにし、`daemon-reload` してから再起動する。

以後、このファイルを変えたら同じ手順で反映する。`scripts/deploy.sh` はこのファイルを置き換えない
（デプロイ中に自分を動かしているサーバを入れ替えることになるため）。

## 署名検証を有効にする（任意の追加手順）

置き換えとは別に、落ち着いてから行う。順序を守れば、途中で配信が拒否されることはない。

1. bot-tan-core・bsky_feed_LikesBack・bsky_feed_LikeTracer の3リポジトリの GitHub Webhook 設定に、
   **同じ** Secret を入れる。この時点ではサーバが検証しないので、配信はそのまま通る。
2. `/opt/github-webhook/deploy.env` に `GITHUB_WEBHOOK_SECRET=<同じ値>` を足す（値はログやチャットに貼らない）。
3. `sudo systemctl restart github-webhook.service`。起動ログが
   `signature verification enabled` になり、DISABLED の警告が消えたことを確かめる。
4. 3リポジトリそれぞれの Recent Deliveries で ping を送り、`200 pong` を確かめる（`401` なら Secret が食い違っている）。
5. （任意）`GITHUB_WEBHOOK_REQUIRE_SIGNATURE=1` も足して再起動する。以後、秘密が消えたときに
   検証なしへ戻らず `503` で閉じる。

戻すときは deploy.env から足した行を消して再起動する。

## テスト

```
python3 scripts/test/githubWebhook.test.py
```

uvicorn も本番の deploy.sh・git pull・systemctl も使わない。`WEBHOOK_SERVER_PATH=<別のファイル>` で
修正前の版など別の版に同じテストを当てられる（`ProductionCompatibilityTests` は版をまたいで共通の引数だけを使う）。
