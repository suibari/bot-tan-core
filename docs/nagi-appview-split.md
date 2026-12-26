# Nagi AppView の API / indexer 分離（#274）

デプロイのたびに API が止まらないよう、AppView を役割ごとに3つのプロセスへ分ける。

| systemd ユニット | `NAGI_APPVIEW_ROLE` | 待ち受け | 受け持ち |
|---|---|---|---|
| `nagi-appview-indexer` | `indexer` | 127.0.0.1:3205（内部 API） | Jetstream・照合・各 worker・Push・内部 API。**必ず1本** |
| `nagi-appview-api-1` | `api` | 127.0.0.1:3212 | 公開 API |
| `nagi-appview-api-2` | `api` | 127.0.0.1:3213 | 公開 API |
| nginx（`scripts/nginx/nagi-appview.conf`） | — | 127.0.0.1:3202 | cloudflared の向け先。API 2本へ振り分ける |

分離前の `nagi-appview.service`（`role=all`、1プロセス）は、ロールバック用に残しておく。
新しいユニットは `Conflicts=nagi-appview.service` なので、どちらかを起動するともう片方は止まる。

## プロセスをまたぐ共有状態

| 状態 | 分離後の扱い |
|---|---|
| 同一 DID の直列化（`withDidLock`） | プロセス内の列に加えて、Postgres の advisory lock（トランザクション内）でも直列化する。ロック用の接続プールは本体と分ける（最大8） |
| 照合の優先依頼（`prioritizeReconcile`） | API は `nagi.indexer_requests` に積み、indexer が tick（5秒）ごとに拾う。照合が済んだら消す |
| 「使っているアプリ」の見直し（`requestAppsCheck`） | API は、開かれたプロフィールの判定が1分より古ければ `nagi.indexer_requests` に積む。indexer が5秒ごとに拾って PDS を読む。依頼が失われても、次に開かれたときか6時間ごとの巡回が拾う |
| 「使っているアプリ」の曲のジャケット（`songJackets`） | API はウィジェットに出した曲をメモリで覚え、その曲の画像だけを返す。覚えていない API に届いたら、その人の中身を読んで確かめる |
| モデレーションの起床（`wakeModerationWorker`） | API は `NOTIFY nagi_moderation_wake`。判定待ちは DB の行そのものなので、合図が落ちても最長5秒のポーリングで拾う |
| クライアント再ビルドの間引き | indexer だけが持つ。API は `nagi.indexer_requests` に積む |
| レート制限・生成系の枠・翻訳の同時実行数 | プロセスごとのメモリのまま。API は1本あたり半分（`NAGI_APPVIEW_API_INSTANCES=2`、`perApiInstance`）。429 の集計ログ（`[INFO][RATE_LIMIT]`、`rateLimitStats.ts`）もプロセスごとで、匿名の ID は API の間で一致しない |
| 非公開 space の credential | 受け渡しを受けた API プロセスのメモリ。外れたら次の受け渡しで取り直す。回収の定期処理は API 側で回す |
| botたんの書き込みの目印（`botWriteWatch`） | 内部 API と Jetstream が同じ indexer にあるので変わらない |

indexer の再起動中、内部 API（nagi_bot_server からの通知など）は届かない。取り込みは
Jetstream のカーソル（巻き戻し60秒）と照合が後から埋める。

## 導入手順

各段階で、`while :; do curl -s -o /dev/null -w '%{http_code}\n' https://nagi-api.suibari.com/health; sleep 0.2; done`
を別の端末で回しておく。

1. **DB**: このPRのマージ時のデプロイで `nagi.indexer_requests` が push される。分離前の
   1プロセスのままでも動く（`role=all` は表を使わない以外は従来どおり）。
2. **配置**: `sudo scripts/systemd/install-nagi-appview-split.sh`（ユニットと nginx 設定を置くだけ）。
3. **切り替え**（数秒止まる）:
   ```sh
   sudo systemctl disable --now nagi-appview.service
   sudo ln -s /etc/nginx/sites-available/nagi-appview /etc/nginx/sites-enabled/nagi-appview
   sudo nginx -t && sudo systemctl reload nginx
   sudo systemctl enable --now nagi-appview-indexer nagi-appview-api-1 nagi-appview-api-2
   ```
4. **確認**: `curl -s 127.0.0.1:3212/health` と `:3213` が `"instance":"api-1"` / `"api-2"` を返すこと。
   監視ダッシュボードの Nagi の行が「Nagi AppView indexer」「Nagi AppView API」に変わること。
5. 以後の `scripts/deploy.sh` は、`nagi-appview-api-1` が enabled なら indexer → api-1 →
   （待ち受けを確かめて）api-2 の順に再起動する。

## ロールバック

```sh
sudo systemctl disable --now nagi-appview-indexer nagi-appview-api-1 nagi-appview-api-2
sudo rm /etc/nginx/sites-enabled/nagi-appview && sudo systemctl reload nginx
sudo systemctl enable --now nagi-appview.service
```

コードは `role=all` で従来どおり動くので、コードを戻す必要はない。

## 再起動の試験

本番では次を順に行い、上の curl が失敗しないことと、取り込みが追いつくことを確かめる。

1. `sudo systemctl restart nagi-appview-api-1`、戻ったら `nagi-appview-api-2`
2. `sudo systemctl stop nagi-appview-indexer` → Nagi でテスト投稿 → 1分待って `start`。
   投稿が AppView に載り、監視の「botたん返信の反映」が0に戻ること。

開発機での試験（2026-12-08）: indexer・API 2本・nginx（docker）を開発 DB で動かし、
`/health` を20ms間隔で叩きながら API を1本ずつ再起動し、indexer も再起動した。2,111件すべて
200。indexer の再起動後に Jetstream のカーソルが進むことも確かめた。
