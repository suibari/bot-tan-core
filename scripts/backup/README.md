# 本番機のバックアップ

本番機（Raspberry Pi 5, `192.168.1.200`）のデータと復旧に必要な設定を restic で暗号化し、
2か所に置く。

| | 置き場所 | 失敗したとき |
|---|---|---|
| 正本 | NAS（Synology DS124, `192.168.1.254`）の共有フォルダ `restic` の `raspi5`。SFTP で送る | バックアップ全体を失敗にして通知 |
| 副 | Google Drive の `restic-raspi5`。正本のスナップショットを `restic copy` で写す | 10分おきに3回まで試し、だめなら警告だけ送る。最後の成功から3日たったら失敗として通知 |

Drive だけだった頃は、Drive のレート制限で夜のバックアップが落ちることがあった（2026-12-05 に2回）。
NAS は家の中にあるので、家ごと失った場合は Drive だけが残る（このリスクは受け入れている）。

## 何を・いつ

毎日 3:30（`raspi-backup.timer`）に `raspi-backup.sh` が動く。

| 対象 | 方法 |
|---|---|
| Postgres `suibari_db` | `pg_dump -Fc -Z 0`（圧縮は restic に任せる。差分保存を効かせるため） |
| Postgres のロール | `pg_dumpall --globals-only` |
| ラベラー `apps/labeler_server/label.db` | `sqlite3 .backup` と `PRAGMA integrity_check` |
| `/pds` 配下の `*.sqlite` と `/pds/blocks` | 自前 PDS を立てたら自動で含まれる |
| Nagi PDS（`pds.nagi.nexus`）の Postgres `pds` | `pg_dump -Fc -Z 0`（コンテナ `nagi-pds-db-1`）。止まっていたらバックアップ全体を失敗させる |
| Nagi PDS の blob | Docker の volume `nagi-pds_blobs` をそのまま（DB を書き出した後に読む） |
| Nagi PDS の `~/nagi-pds/{.env,compose.yml,config.toml}` | そのまま。`.env` の `MASTER_KEY` が無いと DB 内の署名鍵を開けない |
| `.env`（本リポジトリ、`searxng/`、`JetstreamProxy`） | そのまま |
| systemd のユニット、cloudflared、`docker-db` の compose、root と suibari の crontab、`/usr/local/bin/*.sh` | そのまま |

世代は日次7・週次4・月次6。日曜だけ、正本と副のそれぞれで `forget --prune` と `check` を行う。
失敗すると `raspi-backup-failed.service` が `BACKUP_DISCORD_WEBHOOK_URL` へ知らせる。副だけの失敗は
`raspi-backup-notify.sh <unit> warn <本文>` で「警告」として送る。最後に成功した時刻は
`/var/lib/raspi-backup/last-success-{primary,secondary}` に残る。

NAS 側では、共有フォルダ `restic` を毎日 Btrfs のスナップショットで残している（DSM の
Snapshot Replication）。Pi が乗っ取られて restic のリポジトリを消されても、そこから戻せる。

## 配置

本番機で、リポジトリを更新してから実行する。

```
sudo scripts/backup/install.sh
```

restic と jq を入れ、スクリプトとユニットを配置する。初回だけ `/etc/raspi-backup/env` と
パスワードを作り、リポジトリを初期化する。正本を新しく作るときに副がすでにあれば、
チャンク分割の設定を副に揃える（`init --copy-chunker-params`。`restic copy` で重複排除を効かせるため）。

NAS へは root の鍵で入る。

```
sudo ssh-keygen -t ed25519 -N '' -f /root/.ssh/id_ed25519_nas -C raspi5-backup
# 公開鍵を NAS のユーザー restic-pi の ~/.ssh/authorized_keys に置く
sudo tee -a /root/.ssh/config >/dev/null <<'CONF'
Host nas
  HostName 192.168.1.254
  User restic-pi
  IdentityFile /root/.ssh/id_ed25519_nas
CONF
sudo ssh nas true   # 初回にホスト鍵を known_hosts へ入れる
```

NAS のユーザー `restic-pi` は管理者グループに入れず、共有フォルダ `restic` だけを読み書きできるようにする。

## 鍵の置き場所

| もの | 本番機 | 自分 |
|---|---|---|
| restic のパスワード（正本・副で共通） | `/etc/raspi-backup/restic-password`（root, 600） | パスワードマネージャ |
| NAS へ入る SSH 鍵 | `/root/.ssh/id_ed25519_nas` | 不要（失ったら作り直して NAS に登録し直す） |
| Drive の OAuth クライアント（ID・シークレット） | `/root/.config/rclone/rclone.conf` | パスワードマネージャ |

restic のパスワードは、ファイルを書き換えただけでは変わらない。古いパスワードで開いて
`restic key passwd --new-password-file <新しいファイル>` を実行すること。古いパスワードを
失うと、リポジトリは誰にも開けなくなる。

## 復元練習

Pi 以外のマシンで、パスワードマネージャに控えた鍵だけを使って行う。

```
# 正本（NAS）から
RESTIC_REPOSITORY=sftp:<NAS のユーザー>@192.168.1.254:/restic/raspi5 \
RESTIC_PASSWORD_FILE=~/.config/restic/raspi5.pass \
scripts/backup/restore-drill.sh

# 副（Drive）から
RESTIC_REPOSITORY=rclone:<remote>:restic-raspi5 \
RESTIC_PASSWORD_FILE=~/.config/restic/raspi5.pass \
scripts/backup/restore-drill.sh
```

最新のスナップショットを一時ディレクトリへ戻し、pgvector の一時コンテナに Postgres を戻して
表ごとの行数を突き合わせ、SQLite と設定ファイルを確かめる。終わったらコンテナと復元した
ファイルを消す（`.env` を含むため）。2026-10-07 の .220 での実績は、取得 43 秒、Postgres の
復元 61 秒。

新しい rclone は Google Drive に自分の OAuth クライアント ID を要求する。Google Cloud Console で
Drive API を有効にし、同意画面を「本番環境」（「テスト」だと7日で認証が切れる）、種類
「デスクトップ アプリ」で作る。

## NAS を失ったとき

副（Drive）にはそのまま毎晩写っているので、データは失われていない。新しい NAS を同じ手順
（共有フォルダ `restic`、ユーザー `restic-pi`、SFTP、スナップショット）で用意し、Pi から
`restic -r sftp:nas:/restic/raspi5 init --from-repo <副> --from-password-file /etc/raspi-backup/restic-password --copy-chunker-params`
と `restic -r sftp:nas:/restic/raspi5 copy --from-repo <副> --from-password-file /etc/raspi-backup/restic-password`
で過去の世代を戻す。急ぐときは env の `RESTIC_REPOSITORY` を副に、`RESTIC_SECONDARY_REPOSITORY` を空にすれば、
しばらく Drive だけで回せる。

## Pi を失ったとき

1. 新しい機体に Docker、rclone、restic を入れ、NAS への鍵を作るか、rclone で Drive を認証する
2. `restic restore latest --target /` で設定ファイル類を戻す（`/backup/staging` も戻る）
3. `docker-db` の compose で Postgres を起動し、`globals.sql` を流してから
   `pg_restore -d suibari_db /backup/staging/suibari_db.dump`
4. `label.db` を `apps/labeler_server/` へ置く
5. リポジトリを clone してビルドし、systemd のサービスと cloudflared を起動する
6. Nagi PDS：`~/nagi-pds/` に `.env`・`compose.yml`・`config.toml` を戻し、
   `compose.yml` に書かれた Tranquil のイメージを用意する（v0.10.0 以降は公式の
   `registry.cove.town/tranquil.farm/tranquil-pds:<版>` を pull、それより前の `1271f0a2-arm64` は本家 main のクロスビルド）。
   `docker compose up -d db` の後に `pg_restore -U tranquil -d pds --no-owner /backup/staging/nagi_pds.dump`、
   blob を volume `nagi-pds_blobs` へ戻してから `docker compose up -d app`。
   botたんの DID は PLC でこの PDS（`https://pds.nagi.nexus`）を指しているので、cloudflared が戻れば元どおりになる

`restore-drill.sh` は Nagi PDS も確かめる。postgres:18 の一時コンテナへ DB を戻して行数を突き合わせ、
botたんのアカウントとレコード数、DB にある blob が全件ファイルとして戻っているか、`.env` の鍵を見る。
手元に Tranquil のイメージ（`TRANQUIL_IMAGE`、既定は公式の `v0.10.0`）があれば、戻したデータで
起動して `getLatestCommit` と `getBlob` が返るかまで見る。DB と PDS は実行ごとに作る隔離ネットワークで通信し、
ポートは公開しない。**隔離を外さないこと。** 復元した DB には本番の署名鍵が入っていて、v0.10.0 以降は外へ
つながると、起動しただけで本物の plc.directory に botたんの鍵を書き込む。Tranquil の更新は
[`scripts/nagi-pds/README.md`](../nagi-pds/README.md)。

