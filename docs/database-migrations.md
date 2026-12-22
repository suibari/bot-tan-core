# DB マイグレーションの運用

スキーマの正本は `packages/database/src/schema.ts` と `src/nagiSchema.ts`。変更は
`drizzle-kit generate` で SQL にし、PR でレビューして、デプロイでは `drizzle-kit migrate` で
非対話に適用する（#348）。`drizzle-kit push` は、デプロイ中に答える先の無い確認プロンプトを
出しうるので、本番では使わなくなる。

> **移行期間中（2026-12-20〜）の注意**
> デプロイ（`scripts/deploy.sh`）は、まだ `drizzle:push` を使っている。migrate への切替は、
> 本番へ適用済みマークを入れた後に別の PR で行う（[切替までの残手順](#切替までの残手順)）。
> その間はスキーマ変更 PR のマージを凍結する。

## ファイル

| 場所 | 中身 |
|---|---|
| `packages/database/drizzle/0000_extensions.sql` | `vector`・`pg_trgm` 拡張を作る custom マイグレーション。既存DBでは何もしない |
| `packages/database/drizzle/0001_baseline.sql` | 2026-12-20 時点の全テーブル（124）。空DBはここから作る |
| `packages/database/drizzle/meta/` | journal と snapshot。generate が次の差分を出す基準 |
| `packages/database/drizzle/legacy/` | push 時代の SQL 127件と旧 meta。履歴として残すだけで、drizzle-kit は読まない |
| `bot_tan_drizzle.__drizzle_migrations`（DB 内） | migrate の適用記録。drizzle の既定（`drizzle` スキーマ）ではない。本番DBは別アプリと同じデータベースなので、取り合わないよう専用のスキーマに置く（`drizzle.config.cjs` の `migrations`） |

コマンド（`pnpm --filter @bsky-affirmative-bot/database <script>`）:

| script | 用途 |
|---|---|
| `drizzle:generate` | スキーマ定義から次のマイグレーションを作る。rename かどうかを対話で聞くことがあるので、手元の端末で実行する |
| `drizzle:migrate` | 未適用のマイグレーションを流す（`DATABASE_URL` のDBへ） |
| `drizzle:check-generated` | 生成漏れの検出。generate して `drizzle/` が変わったら失敗する。DB には接続しない |
| `drizzle:verify-migrations` | 使い捨てDBで、空DB全適用・再実行、既存DB模擬＋適用済みマークを確かめる。`MIGRATION_VERIFY_ADMIN_URL`（ローカルの Postgres の管理ロール）が必要 |
| `drizzle:mark-sql` | 既存DBへ入れる適用済みマークの SQL を出す。DB には接続しない |
| `drizzle:push` | 切替までのデプロイと、CI のテスト用DBの準備で使っている。新しい用途に使わない |

## スキーマを変えるとき

1. `src/schema.ts` / `src/nagiSchema.ts` を変える。
2. `pnpm --filter @bsky-affirmative-bot/database drizzle:generate --name=<内容が分かる名前>` を実行する。
   rename か新規かを聞かれたら、意図どおりに答える。
3. 生成された `drizzle/NNNN_*.sql`・`drizzle/meta/NNNN_snapshot.json`・`drizzle/meta/_journal.json` を
   **必ず同じ PR に含める**。SQL を読んで、意図しない DROP や型変更が無いかを確かめる。
4. 生成済みのマイグレーションを、マージ後に書き換えない。直すときは次のマイグレーションを足す
   （適用済みのDBには、書き換えた内容は二度と流れない）。

CI の `migrations` ジョブが次を確かめる。

- **生成漏れ**: スキーマ定義と `drizzle/` が合っていないと失敗する。stdin を閉じて generate するため、
  rename の質問が出る変更も失敗になる（手元で答えて生成物をコミットすれば通る）。
- **空DBへの全適用と再実行**、**既存DB（push 時代のDBの模擬）へ適用済みマークを入れた場合のスキップ**。

### 破壊的な変更（DROP・RENAME・型の縮小・NOT NULL の追加など）

- **expand-contract の2段階**にする。
  1. 足す（新しい列・テーブル）→ コードを両対応にする → データを移す。
  2. 次のリリース以降に、古い側を消す。
  1つの PR で「消す」と「それを読むコードの変更」を同時にしない。デプロイ中は旧コードが動いている。
- 破壊的な SQL を含む PR には **`destructive-migration` ラベル**を付ける。
- マージ前に、本番のバックアップが直近で成功していることを確かめる
  （`/var/lib/raspi-backup/last-success-primary`、[scripts/backup/README.md](../scripts/backup/README.md)）。
  消すデータが大きいときは、その表だけ `pg_dump -t` で別に取っておく。
- rename は generate の質問で「rename」と答える。「create」と答えると DROP＋CREATE になりデータが消える。

### データ移行（UPDATE・INSERT・バックフィル）

`drizzle:generate --custom --name=<名前>` で空の SQL を作り、そこへ手で書く。snapshot は変わらない。

- 何度流しても同じ結果になるように書く（`WHERE` で対象を絞る、`IF NOT EXISTS` など）。
- 大きな表の全件更新は、ロックの長さを考える。必要ならスクリプトに分けて、マイグレーションには入れない。

### 拡張

`vector` と `pg_trgm` は `0000_extensions.sql` が作る。新しい拡張が要るときも custom マイグレーションで
`CREATE EXTENSION IF NOT EXISTS` を足す。本番にある `pgcrypto` はベースラインの対象外（使っていないが消さない）。

## デプロイ

**切替後**: `scripts/deploy.sh` は `drizzle/` に変更があったとき `drizzle:migrate` だけを流す。
migrate は対話を出さない。失敗したら、その時点で止まり、サービスは再起動しない。

**切替前（いま）**: `drizzle:push` のまま。`packages/database/drizzle/` の変更でも push が走るので、
ベースライン PR のマージでも push が走る。スキーマ定義は変わっていないため、push が出すのは
毎回の定型の作り直し（63バイトを超えて切り詰められた外部キー名、配列の既定値、
`drawing_claims` の主キー）だけで、確認プロンプトは出ない（隔離DBで確認）。

## 本番への適用済みマーク投入

本番DBは push で作ってきたので、ベースラインのテーブルはすでにある。そのまま migrate すると
`CREATE TABLE` が衝突して失敗する。そこで一度だけ、「ベースラインまで適用済み」の記録を入れる。

**入れる行**: `0000_extensions` と `0001_baseline` の2行（`drizzle:mark-sql` の出力）。
migrate は記録の `created_at` の最大値しか見ない（hash は照合しない）ので、ベースラインの行だけでも
動くことは確認している。ただ、記録を journal と一致させておくため、2行とも入れる。

### 凍結期間

**ベースライン PR を最終的に rebase した時点から、切替 PR のデプロイが終わるまで**、
スキーマ定義・`drizzle/` を変える PR をマージしない。

- 凍結前に main のスキーマが変わったら、ベースラインを**作り直す**（`drizzle/` 直下の生成物を消して
  `0000_extensions` から生成し直す）。`0002` として足すと、本番には push で入っているのに migrate が
  もう一度流そうとして失敗する。
- 凍結中にスキーマ変更が入ると、push で本番に入る一方、マークはベースラインまでなので同じことが起きる。

### 手順（オーナーが本番機で手で行う）

1. **前提**: #349 とベースライン PR がマージ済みで、そのデプロイが成功している。凍結中。
2. **バックアップを確かめる**。
   - 夜間バックアップの最終成功（`/var/lib/raspi-backup/last-success-primary`）が当日か前日であること。
   - 加えて、直前に手で取る: `pg_dump -Fc` で `suibari_db` 全体（または `affirmative_bot`・`nagi`）を
     本番機の外へ置ける場所に保存する。
3. **ドリフトを確かめ直す**（任意。2026-12-20 の確認から時間が空いたとき）。
   - 本番: `pg_dump --schema-only --no-owner --no-privileges -n public -n affirmative_bot -n nagi`（読み取りのみ）。
   - 比較対象: 使い捨ての `pgvector/pgvector:pg16` コンテナに `drizzle:migrate` を流し、同じオプションでダンプ。
   - `python3 -I packages/database/scripts/compareSchemaDumps.py <本番> <空DB>` で比べる。
     既知の差は下の [既知のドリフト](#既知のドリフト) だけのはず。それ以外が出たら止める。
4. **印の SQL を作って読む**: `pnpm --filter @bsky-affirmative-bot/database -s drizzle:mark-sql > /tmp/mark.sql`。
   1トランザクションで、目印のテーブルと拡張が無いDB、すでに新しい記録があるDBでは何もせず失敗する。
   何度流しても同じ。
5. **流す**: 本番の `DATABASE_URL` に対して `psql -v ON_ERROR_STOP=1 -f /tmp/mark.sql`。
6. **確かめる**: `SELECT id, hash, created_at FROM bot_tan_drizzle.__drizzle_migrations ORDER BY id;` が2行。
7. **migrate がスキップすることを確かめる**: 本番機のリポジトリで
   `timeout 120 pnpm --filter @bsky-affirmative-bot/database drizzle:migrate </dev/null`。
   成功し、記録が2行のまま増えないこと（DDL は流れない）。
8. **切替 PR をマージ**して、デプロイの成功を確かめる。ここで凍結を解く。

**戻すとき**（切替 PR のマージ前に限る）: `DROP SCHEMA bot_tan_drizzle CASCADE;`。
このスキーマには適用記録しか無く、アプリのテーブルには触れない。

開発機・手元のDB（push で作ったもの）も、切替後は同じ印を入れてから `drizzle:migrate` を使う。
作り直してよいDBなら、消して `drizzle:migrate` で作る方が早い。

### 既知のドリフト

2026-12-20 に本番のスキーマ（`pg_dump --schema-only`、読み取りのみ）とベースラインを比べた結果。

| 対象 | 本番 | 定義（ベースライン） | 扱い |
|---|---|---|---|
| 31テーブルの列の並び | push が末尾に足した順 | 定義の順 | 見かけの差。対応しない |
| `nagi.operator_actions` の `nagi_operator_actions_target_check` | `emoji_author` は `exclude` だけ許可 | `emoji_author` は `hide`・`exclude` を許可 | **本番側を定義へ寄せる**（下記） |

`operator_actions` の CHECK は、`legacy/0111_nagi_emoji_author_hide.sql`（2026-12-04）が本番に入っていない。
push は CHECK 制約の中身の違いを検出しない（隔離DBで確認）ため、push では直らなかった。いまのコード
（`apps/nagi_appview/src/queries/reportActions.ts`）は作者単位の措置を常に `hide` で記録するので、
本番ではこの記録が CHECK 違反になっているはず。定義を本番に合わせるとこの機能が壊れるので、定義は変えない。

寄せ方は、切替後の最初のマイグレーションとして custom で
`DROP CONSTRAINT IF EXISTS` → 定義と同じ `ADD CONSTRAINT` を足す（空DBでも結果は同じなので冪等）。
`0111` の後半（`exclude` を `hide` へ書き換える UPDATE）は、読む側が action を見ていないので必須ではない。

## 切替までの残手順

1. #349 をマージする。
2. ベースライン PR を main へ rebase する（スキーマが変わっていればベースラインを作り直す）。凍結開始。
3. ベースライン PR をマージする。デプロイで push が走るが、定型の作り直しだけで終わる。
4. [本番への適用済みマーク投入](#手順オーナーが本番機で手で行う)。
5. **切替 PR** をマージする。中身:
   - `scripts/deploy.sh`: `drizzle:push` を `drizzle:migrate` に替える。#349 のタイムアウトは残し、段階名
     （`drizzle-push`）と失敗・タイムアウト時の復旧文面を migrate 用に書き換える。
   - 判定条件: `packages/database/drizzle/`（`drizzle/legacy/` を除く）と `drizzle.config.cjs` の変更で migrate する。
     スキーマ定義だけの変更は CI で生成漏れとして止まるので、条件から外してよい。
   - `prepareDrizzlePush.mjs` と `drizzle:prepare` を消す。`drizzle:push` も外すかを決める。
   - CI の「Apply schema for tests」を `drizzle:push` から `drizzle:migrate` に替える。
   - AGENTS.md のデプロイの節（#349 で追加）の push の記述を migrate に合わせる。
6. デプロイの成功を確かめて凍結を解く。続けて `operator_actions` の CHECK を寄せるマイグレーションを出す。
