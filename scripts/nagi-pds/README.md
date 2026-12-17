# Nagi PDS（pds.nagi.nexus）の運用

Nagi PDS は本番機の `~/nagi-pds`（Tranquil、Docker Compose）で動く。botたんのアカウントもここにあるので、
PDS を止めている間は botたんの書き込みも止まる。一般開放の経緯は #320。

| ファイル | 役割 |
|---|---|
| `registration.sh` | 招待制と開放の切り替え（`status` / `close` / `open`） |
| `signup_watch.py`、`*.service`、`*.timer`、`install.sh` | 新規登録の見張り（10分ごと） |
| `rehearsal/run.py` | Tranquil の更新を、開発機の隔離環境で試す |

このディレクトリの変更はデプロイでは反映されない。本番機での実行は、どれもオーナーの確認を取ってから行う。

## いたずら登録が来たとき

```bash
cd ~/work/bsky-affirmative-bot
sudo scripts/nagi-pds/registration.sh close
```

- 招待制に戻し、PDS を再起動して、戻ったことまで確かめる。既存の利用者はそのまま使える。
- **すでに作られたアカウントは残る。** 確認コードを受け取った人は、招待制に戻した後でも認証を終えられる。
- 個別に止めるには、管理用アカウントで `com.atproto.admin.updateSubjectStatus` を呼び、対象の DID に
  `takedown: { applied: true, ref: "<理由>" }` を付ける。戻すときは `applied: false`。
  先に DB で対象を確かめる（登録時刻・認証の有無・ハンドル。メールアドレスは出力しない）。

## 見張り

```bash
sudo scripts/nagi-pds/install.sh                          # 配置（1回目は通知先の記入を求めて止まる）
sudo /usr/local/bin/nagi-pds-signup-watch.py --print      # いまの件数を見る（通知しない）
journalctl -u nagi-pds-signup-watch                       # 履歴
```

しきい値に達したら Discord へ知らせ、超えたままなら6時間ごとに知らせ直す。毎日9時に集計を送る
（届かない日は、見張り自体が止まっている）。**登録の停止は自動では行わない。**

| 見るもの | 既定 |
|---|---|
| 新規登録 | 1時間10件、24時間30件 |
| メール送信 | 24時間80通（Resend の無料枠は100通） |
| メール送信の失敗 | 24時間3通。15分以上送られていないものは1通から |
| ファイルの追加 | 24時間 5 GiB |
| PDS・DB が読めない | 2回続いたら |

しきい値は `/etc/nagi-pds-watch/env` で変える。Tranquil 自身の制限は、1つの IP につき1時間10件。

## 開放する

`open` は前提（Tranquil 0.10.0 以降、認証ゲート、メール送信、規約類の URL、見張り）を確かめるだけで、
`--apply` を付けたときだけ開放する。

```bash
sudo scripts/nagi-pds/registration.sh open
sudo scripts/nagi-pds/registration.sh open --apply
```

## メール送信（Resend）

`~/nagi-pds/.env` に足す。**ホストとパスワードは同時に書く**（パスワードだけだと PDS が起動しない）。

```dotenv
MAIL_FROM_ADDRESS=noreply@nagi.nexus
MAIL_FROM_NAME=Nagi
MAIL_SMARTHOST_HOST=smtp.resend.com
MAIL_SMARTHOST_PORT=465
MAIL_SMARTHOST_TLS=implicit
MAIL_SMARTHOST_USERNAME=resend
MAIL_SMARTHOST_PASSWORD=<Resend の API キー>
PRIVACY_POLICY_URL=https://nagi.suibari.com/privacy
TERMS_OF_SERVICE_URL=https://nagi.suibari.com/terms
CONTACT_EMAIL=<公開してよい問い合わせ先>
MAX_BLOB_SIZE=104857600
```

`.env` の変更は `restart` では読まれない。`sudo docker compose up -d app` で作り直す。
送れたかは見張りの `--print` の「メール」で見る。

## getRepo の遮断（Cloudflare）

botたんの全データの取得（`since` なしの getRepo）は重く、外からは時間切れで必ず失敗するので止めている。
ほかの利用者の分は、引っ越しとバックアップに要るので止めない。

```text
(http.host eq "pds.nagi.nexus"
 and http.request.uri.path eq "/xrpc/com.atproto.sync.getRepo"
 and http.request.uri.query contains "qcwhrvzx6wmi5hz775uyi6fh"
 and not http.request.uri.query contains "since=")
```

## Tranquil を更新する

### 1. 変更点を読む

リリースノートと差分で、次を必ず確かめる。

- **PLC を書き換えるか**（`git grep send_operation`、`crates/tranquil-startup`）。書き換えるなら、更新前にオーナーへ
  知らせて了承を取る。v0.10.0 は初回の起動で、全アカウントに `atproto_kem`（Spaces 用の公開鍵）を1度だけ足す。
- DB の移行（`migrations/`）。あれば、戻すには更新直前の DB が要る。

### 2. 開発機で試す

**復元した DB には本番の署名鍵が入っている。外へつながる環境で起動しないこと。** 起動しただけで本物の
plc.directory に書き込む版がある。`rehearsal/run.py` は外へ出られないネットワークで動かし、出られないことを
確かめてから PDS を起動する。空きは約15GB、時間は約6分。

```bash
export RESTIC_REPOSITORY=sftp:restic-pi@192.168.1.254:/restic/raspi5
export RESTIC_PASSWORD_FILE=~/.config/restic/raspi5.pass
umask 077; R=$(mktemp -d -p ~/work pds-rehearsal.XXXXXX)
restic restore latest --host raspi5 --no-lock --target "$R" \
  --include /backup/staging/nagi_pds.dump --include /home/suibari/nagi-pds
scripts/nagi-pds/rehearsal/run.py "$R" \
  --old tranquil-pds:1271f0a2 --new registry.cove.town/tranquil.farm/tranquil-pds:v0.10.0
rm -rf "$R"   # 署名鍵を含むので必ず消す
```

### 3. 本番を更新する

オーナーの了承を取ってから、本番機で行う。PDS は DB の書き出しと入れ替えの間、止まる。

```bash
cd ~/nagi-pds
BOT=did:plc:qcwhrvzx6wmi5hz775uyi6fh
NEW=registry.cove.town/tranquil.farm/tranquil-pds:v0.10.0
sudo docker pull "$NEW"
curl -fsS "https://plc.directory/$BOT/data" | jq -S . >~/plc-before.json
cp -p compose.yml ~/compose.yml.before && cp -p config.toml ~/config.toml.before

# PDS に書き込む bot を止め、書き込みの無い状態で DB を書き出す
sudo systemctl stop bsky-bot nagi-bot
sudo docker compose stop app
(umask 077; sudo docker exec nagi-pds-db-1 pg_dump -U tranquil -Fc -Z 0 pds >~/nagi_pds.before.dump)
sudo docker exec -i nagi-pds-db-1 pg_restore --list <~/nagi_pds.before.dump | grep -c 'TABLE DATA'

# compose.yml の image の既定値を $NEW に変えてから
sudo docker compose up -d app
sudo docker compose logs -f app      # "Completed kem keys backfill" を待つ
```

確かめること：

```bash
curl -fsS http://127.0.0.1:3800/xrpc/com.atproto.server.describeServer | jq .version
curl -fsS "http://127.0.0.1:3800/xrpc/com.atproto.sync.getLatestCommit?did=$BOT"
# 差分が verificationMethods.atproto_kem の追加だけであること
diff ~/plc-before.json <(curl -fsS "https://plc.directory/$BOT/data" | jq -S .)
sudo systemctl start bsky-bot nagi-bot
```

そのあと、botたんの投稿が PDS・Bluesky・Nagi に出ることを見る。問題がなければ `~/nagi_pds.before.dump` を消し、
`scripts/backup/` の既定のイメージ名を合わせる。

### 4. 戻す

v0.10.0 から `1271f0a2` へは、**イメージだけ戻しても起動しない**（DB の移行が進んでいるため）。更新直前の DB も戻す。
更新後の書き込みは失われるので、bot を再開する前に判断する。

```bash
cd ~/nagi-pds
sudo systemctl stop bsky-bot nagi-bot
sudo docker compose stop app
cp -p ~/compose.yml.before compose.yml
sudo docker exec nagi-pds-db-1 dropdb -U tranquil pds
sudo docker exec nagi-pds-db-1 createdb -U tranquil pds
sudo docker exec -i nagi-pds-db-1 pg_restore -U tranquil -d pds --no-owner <~/nagi_pds.before.dump
sudo docker compose up -d app
sudo systemctl start bsky-bot nagi-bot
```

PLC に足された `atproto_kem` は残るが、旧版の動作には使われない。もう一度更新すると新しい鍵に置き換わる。
