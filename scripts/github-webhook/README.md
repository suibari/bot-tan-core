# GitHub Webhook（自動デプロイ）

main への push を GitHub Webhook で受けて `scripts/deploy.sh` を回す。本番機（raspberrypi）では
`github-webhook.service` が `/opt/github-webhook/webhook_server.py` を uvicorn で動かしている。

**このディレクトリの `webhook_server.py` が正本**（#347 で取り込んだ）。それまで正本はリポジトリに無く、
本番機の `/opt/github-webhook/` にだけあった。

## 何をするか

| | |
|---|---|
| 応答 | main への push はすぐ `202`。デプロイの完了を待たない |
| 直列キュー | デプロイは別スレッドで1本ずつ。実行中に来た push は「もう1回」の1件にまとめる（何件来ても、最新の main で1回だけ回す） |
| 打ち切り | 1回 `DEPLOY_TIMEOUT_SEC`（既定1800秒）。プロセスグループへ SIGTERM → `DEPLOY_TERM_GRACE_SEC`（既定30秒）で SIGKILL |
| 失敗 | 失敗・打ち切りのあとも次の依頼を処理する |
| 署名 | `X-Hub-Signature-256` を `GITHUB_WEBHOOK_SECRET` で確かめる。秘密が未設定なら全部 `503` |
| そのほか | `ping` は `200`、main 以外のブランチと push 以外のイベントは `200` で無視。`GET /health` でキューの状態 |

デプロイの通知（完了・失敗・タイムアウト）は `scripts/deploy.sh` と `scripts/deploy-notify.sh` が送る。
SIGTERM を受けた deploy.sh は段階名つきでタイムアウトを知らせる。SIGKILL まで要ったときだけ、この
サーバが `deploy-notify.sh` で知らせる。

依存は標準ライブラリだけ（ASGI アプリを直接書いている）。FastAPI などは要らない。

### 環境変数

| 名前 | 既定 | |
|---|---|---|
| `GITHUB_WEBHOOK_SECRET` | （必須） | GitHub の Webhook 設定の Secret |
| `GITHUB_WEBHOOK_PATH` | 空（どのパスでも受ける） | 受けるパスを1つに絞るとき |
| `GITHUB_WEBHOOK_REPOSITORY` | 空（絞らない） | `suibari/bot-tan-core` など。ほかのリポジトリの push を無視する |
| `DEPLOY_BRANCH_REF` | `refs/heads/main` | |
| `DEPLOY_PROJECT_ROOT` | `/home/suibari/work/bsky-affirmative-bot` | |
| `DEPLOY_SCRIPT` | `<root>/scripts/deploy.sh` | |
| `DEPLOY_NOTIFY_SCRIPT` | `<root>/scripts/deploy-notify.sh` | |
| `DEPLOY_TIMEOUT_SEC` | `1800` | 1回のデプロイの上限 |
| `DEPLOY_TERM_GRACE_SEC` | `30` | SIGTERM から SIGKILL までの猶予 |

## 本番へ反映する手順

**まだ反映していない**（#347 の PR では行わない）。オーナーが本番機で行う。
現行の `/opt/github-webhook/webhook_server.py` の中身はリポジトリから確かめられていないので、
**置き換える前に必ず突き合わせる**。

1. 現行の仕様を控える（読むだけ）

   ```
   ssh 192.168.1.200
   sudo systemctl cat github-webhook.service
   ls -la /opt/github-webhook/
   diff -u /opt/github-webhook/webhook_server.py ~/work/bsky-affirmative-bot/scripts/github-webhook/webhook_server.py
   ```

   見るところ:
   - 署名の検証方法と、秘密を読んでいる環境変数の名前（このファイルは `GITHUB_WEBHOOK_SECRET`）
   - 受けているパス（GitHub の Webhook 設定の Payload URL と合わせる。絞るなら `GITHUB_WEBHOOK_PATH`）
   - **ほかのリポジトリや別の処理を受けていないか**。受けていれば、このファイルへ移してから置き換える
   - uvicorn の起動引数（`webhook_server:app`、ホスト、ポート）と、FastAPI など別の依存を使っているか
2. 現行を残す

   ```
   sudo cp -a /opt/github-webhook/webhook_server.py /opt/github-webhook/webhook_server.py.bak-$(date +%Y%m%d)
   ```
3. 秘密が環境変数で渡っていることを確かめる（`systemctl cat` の `Environment=` / `EnvironmentFile=`）。
   名前が違えば、unit 側を `GITHUB_WEBHOOK_SECRET` に合わせるか、`EnvironmentFile` に足す。
   値は表示しない。
4. unit に打ち切りまわりの設定が無ければ足す（`github-webhook.service.example` を参照）。
   `KillMode=mixed` と `TimeoutStopSec` は、サービスの再起動でデプロイを巻き込まないためのもの。
   PATH の先頭が `/home/linuxbrew/.linuxbrew/bin` であることは変えない（goat 0.2.10 を使うため）。
5. **デプロイ中でないこと**（`systemctl status github-webhook` の子プロセスに `deploy.sh` が無いこと）を
   確かめてから置き換えて再起動する

   ```
   sudo install -m 644 ~/work/bsky-affirmative-bot/scripts/github-webhook/webhook_server.py /opt/github-webhook/webhook_server.py
   sudo systemctl daemon-reload   # unit を変えたときだけ
   sudo systemctl restart github-webhook.service
   journalctl -u github-webhook -n 20 --no-pager   # GITHUB_WEBHOOK_SECRET is not set が出ていないこと
   ```
6. GitHub の Webhook 設定の「Recent Deliveries」から ping を再送し、`200 {"status": "pong"}` を確かめる。
   次のマージで `202 {"status": "queued"}` が返り、Discord に完了通知が届くことを確かめる。

戻すときは `.bak-*` を戻して再起動する。

以後、このファイルを変えたら同じ手順で反映する。`scripts/deploy.sh` はこのファイルを置き換えない
（デプロイ中に自分を動かしているサーバを入れ替えることになるため）。

## テスト

```
python3 scripts/test/githubWebhook.test.py
```

uvicorn も本番の deploy.sh も使わない。
