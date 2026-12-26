# Nagi PDS（pds.nagi.nexus）の運用

Nagi PDS は本番機の `~/nagi-pds`（Tranquil、Docker Compose）で動く。botたんのアカウントもここにあるので、
PDS を止めている間は botたんの書き込みも止まる。一般開放の経緯は #320。

| ファイル | 役割 |
|---|---|
| `registration.sh` | 招待制と開放の切り替え（`status` / `close` / `open`） |
| `signup_watch.py`、`*.service`、`*.timer`、`install.sh` | 新規登録の見張り（10分ごと） |
| `unverified_cleanup.py`、`nagi-pds-unverified-cleanup.service` | 未認証アカウントの掃除（見張りに続けて10分ごと、既定は通知のみ） |
| `rehearsal/run.py` | Tranquil の更新を、開発機の隔離環境で試す |

このディレクトリの変更はデプロイでは反映されない。本番機での実行は、どれもオーナーの確認を取ってから行う。

## いたずら登録が来たとき

```bash
cd ~/work/bsky-affirmative-bot
sudo scripts/nagi-pds/registration.sh close
```

- 招待制に戻し、PDS を再起動して、戻ったことまで確かめる。既存の利用者はそのまま使える。
- **すでに作られたアカウントは残る。** 確認コードを受け取った人は、招待制に戻した後でも認証を終えられる。
  認証しないまま24時間を過ぎたものは「未認証アカウントの掃除」が扱う（既定は通知のみ）。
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

## 未認証アカウントの掃除（#339）

作成から24時間を過ぎても連絡先を認証していないアカウントを、管理API（`com.atproto.admin.deleteAccount`）で消す。
**既定は「消す予定」を Discord に知らせるだけで、何も消さない。** 消すのは `NAGI_PDS_CLEANUP_DELETE=true`
にしたときだけ。

```bash
sudo systemd-run --quiet --wait --pipe --collect -p EnvironmentFile=/etc/nagi-pds-watch/env \
  /usr/bin/python3 /usr/local/bin/nagi-pds-unverified-cleanup.py --print   # 対象を見る（通知も削除もしない）
journalctl -u nagi-pds-unverified-cleanup                                  # 履歴
```

env は `systemd-run` で渡す（timer から動くときと同じ読み方になる）。`source` で読み込むと、パスワードの記号を
bash が解釈してしまう。env を渡さずに実行すると、除外リストが空の扱いになる。

### 仕組み

- 見張り（`nagi-pds-signup-watch.service`）が `Wants=` で掃除（`nagi-pds-unverified-cleanup.service`）を起動し、
  見張りが終わってから動く。**別のユニットなので、片方が失敗してももう片方は動き、ログも別に追える。**
- 対象は、次のすべてに当てはまるアカウント。
  - 作成から `NAGI_PDS_CLEANUP_GRACE_HOURS`（既定24）時間を**超えている**（ちょうどは残す）
  - メール・Discord・Telegram・Signal のどれも認証していない（Tranquil のログインゲートと同じ4列）
  - `is_admin` でない。`NAGI_PDS_CLEANUP_KEEP_DIDS` と botたんの DID（コードに固定）に入っていない
  - 停止中（移行の途中を含む）・テイクダウン済み・移行済み・委任アカウントのどれでもない
- 1回に消すのは `NAGI_PDS_CLEANUP_MAX_PER_RUN`（既定5、上限20）件まで。古いものから消し、残りは次の回に回す。
- 消す直前に1件ずつ DB を読み直し、認証した・除外に当たるようになったものは消さない。
- 消したら Discord にハンドル・作成時刻・DID を出す。**メールアドレスは SQL で読まない。**
- 通知のみの間は、同じアカウントを2度知らせない（1回に上限の件数まで）。認証したアカウントは記録から外れる。
- 状態ファイル（既定 `/var/lib/nagi-pds-watch/cleanup.json`、`NAGI_PDS_CLEANUP_STATE`）に、知らせた予定と消した記録を
  残す。消した記録は**通知より先に**書くので、通知に失敗しても記録は残り、次の回で1度だけ知らせ直す。

### 止まる条件（何も消さない）

誤って消すと DID ごと消えて戻せないので、迷ったら消さない側に倒している。止まったときは Discord に知らせる
（同じ失敗は6時間ごと）。

| 条件 | 動き |
|---|---|
| `NAGI_PDS_CLEANUP_DELETE` が空・`false` | 通知のみ |
| `NAGI_PDS_CLEANUP_DELETE` が `true`/`false` 以外、数値の設定が範囲外、除外リストに DID でない値 | 何もしない（journal にだけ残る） |
| 実削除が有効で、除外リスト・管理用資格情報・webhook のどれかが空 | 何も消さない |
| 管理用アカウントでログインできない（2FA、パスワード違い） | 何も消さず、**6時間はログインを試さない**（メールの 2FA だと試すたびに確認コードのメールが出て Resend の枠を食うため） |
| 削除APIが拒否した | その回はそこで止める |
| 削除APIの応答が無い | DB を読み直し、消えていれば消した記録にする。残っていれば止める |
| `users` の `*_verified` 列が4つ（email・discord・telegram・signal）と違う | 何もしない（新しい連絡先で認証した人を取り違えないため） |
| DB が読めない | 何もしない（見張りが別に知らせる） |

### 実削除を有効にする

1. 管理用アカウント（`is_admin`）を用意する。**本人のパスワード**が要る（アプリパスワードでは管理APIが
   `InsufficientScope` で拒否される）。**2FA（メール・TOTP）を有効にしない。**
2. `/etc/nagi-pds-watch/env`（root、600）に書く。値はシングルクォートで囲む。

   ```dotenv
   NAGI_PDS_CLEANUP_KEEP_DIDS=did:plc:<管理用> did:plc:<テスト用> ...
   NAGI_PDS_CLEANUP_ADMIN_IDENTIFIER=did:plc:<管理用>
   NAGI_PDS_CLEANUP_ADMIN_PASSWORD='<パスワード>'
   ```

3. `sudo scripts/nagi-pds/install.sh` を実行し、最後の `--print` で「対象」と「対象外: 除外リスト」を確かめる。
4. 数日、通知のみで回し、「消す予定」の通知に残すべきアカウントが無いことを見る。
5. 最初は `NAGI_PDS_CLEANUP_MAX_PER_RUN=1` と `NAGI_PDS_CLEANUP_DELETE=true` にし、1件消えて通知が来ることを確かめてから
   上限を戻す。env の変更は次の回（10分以内）から効く。止めるときは `NAGI_PDS_CLEANUP_DELETE=false` に戻す。

### 誤って消したとき

- **元には戻せない。** DB の行（アカウント・鍵・セッション）が消え、firehose に `#account deleted` が流れる。
  PLC の DID は消えずに残るが、アカウントの鍵ごと消えるので、同じ DID で戻す手順は用意していない。
- 未認証のアカウントはログインも投稿もできないので、失われる投稿は無い。Nagi の登録（AppView）もされていない。
- 本人には、**同じハンドルで登録し直してもらう**（新しい DID になる）。隔離環境（空の Tranquil v0.10.0）で、
  消したハンドルを取り直せることを確かめてある。
- 残すべきアカウントだったなら、新しい DID を `NAGI_PDS_CLEANUP_KEEP_DIDS` に足すか、`NAGI_PDS_CLEANUP_DELETE=false` に
  戻して原因を見る。消した記録は状態ファイルの `deleted` と journal に残る。

### 確かめられていないこと

- 本番の管理用アカウントでのログインと削除。ソース（v0.10.0）と隔離環境では、本人のパスワードのセッションは
  スコープの制限が無く（`com.atproto.access`）、管理API（`ManageAdmin`）を呼べた。本番では上の手順5で確かめる。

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
- 未認証アカウントの掃除が前提にしていること。変わっていたら `unverified_cleanup.py` を直してから更新する。
  - 管理API `com.atproto.admin.deleteAccount`（`crates/tranquil-api-admin/src/account/delete.rs`）が `Auth<Admin>`
    （`is_admin` かつ `ManageAdmin`）を求め、アカウントを丸ごと消して `#account deleted` を流すこと
  - 本人のパスワードのセッションにスコープの制限が無いこと（`crates/tranquil-pds/src/auth/mod.rs` の `session_scope`、
    `crates/tranquil-auth/src/token.rs` の `access_scope_claim`）
  - 認証済みの判定が `users` の `email_verified`・`discord_verified`・`telegram_verified`・`signal_verified` のままで
    あること（`crates/tranquil-db-traits/src/channel_verification.rs` の `has_any_verified`、
    `crates/tranquil-accounts/src/verification.rs` の `verification_blocks_login`）。列が増減すると掃除は止まる
  - 除外に使う列（`is_admin`・`deactivated_at`・`takedown_ref`・`migrated_to_pds`、`account_delegations`）と、
    `com.atproto.server.deleteSession` がアクセストークンで呼ぶ形のままであること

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
