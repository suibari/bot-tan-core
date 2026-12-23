# 名刺の承認フローと ON/OFF（#406）

性格分析（名刺とひとこと）は、投稿数に達すると自動で作られ、本人の確認なしにプロフィールへ出ていた。
これを「作って見せてから出す」に改めた。2026-12-23 のオーナー決定に沿う。

## 決めたこと

- 自動の分析は**候補**として保存する。本人が「これにする」を選ぶまで、プロフィールの名刺は変わらない。
  初回は今の名刺が無いので、選ぶまで何も出さない。
- 候補は1人1件（最新だけ）。選ばないまま次の分析が来たら置き換える。
- 「名刺を非表示にする」で名刺を OFF にする。今の名刺も出さなくなる。何も選ばなければ今の名刺のまま。
- 設定画面にも ON/OFF を置く（非表示にしたあとに再開できるように）。ON に戻すと候補を作り直す。
  **前の名刺は戻さない**。新しい候補を選ぶまで空のまま。
- 作り直し（プロンプトを直したあとの再生成）も候補になる。名刺を黙って差し替える口は無くした
  （`analysis:backfill --silent` は廃止）。
- 名刺を止めている人には候補を作らない。
- 削除は退会のときだけ。やめても分析の行は残す（表示を止めるだけ）。
- 既存の利用者の名刺はそのまま出す。次の分析から候補の承認に乗る。
- お知らせは出さない（出すなら文面承認の別 PR）。

## 出さなくなるもの（名刺が OFF・非表示にした名刺）

| 場所 | 扱い |
|---|---|
| プロフィールの名刺・ひとこと（`getProfile` の `comment` / `tagline` / `tags` / `cardUpdatedAt`） | 返さない。クライアントはこれが無いと虹色の輪もアバターホバーの名刺も出さない |
| 人物検索の埋め込み（`embeddingWorker` の profiles） | ひとことを連結しない。非表示にした・選んだ時点で埋め込みを作り直させる |
| 候補（`getPreferences` / 通知） | 捨てる・返さない |

判定は `publishedBusinessCard()`（`packages/database/src/businessCard.ts`）。`nagi.actor_analyses` を
引く新しい経路を足すときは、この条件を入れること。

## 正本と書き込み

| 表 | 中身 |
|---|---|
| `nagi.actor_card_candidates` | 候補（1人1行、`did` が主キー）。列は `actor_analyses` と同じ。`id` は「見ていた候補」と「いまの候補」が同じかを確かめるためのもの |
| `nagi.actor_analyses.withdrawn_at` | 名刺を非表示にした時刻。入っていればどこにも出さない。次に候補を選ぶと null に戻る |
| `affirmative_bot.feature_opt_outs`（`feature = 'businessCard'`） | 名刺の ON/OFF（#405 と同じ表。行があれば OFF） |

書き込みは `packages/database/src/businessCard.ts` だけで行う。どれも DID ごとの advisory lock の中で動く。

| 関数 | 呼ぶところ |
|---|---|
| `saveBusinessCardCandidate` | nagi_bot_server の `runNagiAnalysis`（候補の保存。OFF なら保存しない。前の候補の通知を消す） |
| `acceptBusinessCardCandidate` | AppView の `putPreferences`（`acceptBusinessCardCandidate`） |
| `setBusinessCardEnabled` | AppView の `putPreferences`（`featureSwitches.businessCard`） |

## API

新しい XRPC は足していない（permission set の再公開と全員の再同意が要るため）。

- `getPreferences`：`featureSwitches.businessCard` と、候補があれば `businessCardCandidate`（日英の両方）。
- `putPreferences`：
  - `acceptBusinessCardCandidate: <候補の id>` で「これにする」。いまの候補と違えば 409 `card_candidate_replaced`
    （置き換わった・止めた）で、何も書かない。
  - `featureSwitches.businessCard: false` で「名刺を非表示にする」、`true` で再開。
- `getNotifications`：種別 `cardCandidate`。`businessCardCandidate` に候補が入る。

## 通知

- 種別 `cardCandidate`（`nagi.notification_type` に追加）。作るのは AppView の
  `POST /internal/notifications/card-candidate`（nagi_bot_server が候補を保存した後に呼ぶ）。
- **Push は送らない**。通知欄に出すかは名刺（`analysis`）の通知設定に従う。名刺の通知を切っている人には
  出さない代わりに、設定画面の名刺の項目から候補を見て選べる（2026-12-23 オーナー決定）。
- いまの候補を指す通知だけを返す（`reasonUri` が `at://<did>/card-candidate/<候補の id>`）。
  選んだ・置き換わった・止めた候補の通知は消し、取り残しも一覧と未読数の両方で落とす。
- 「名刺を更新しました」の通知（`analysis`）は作らなくなった（`/internal/notifications/analysis` は廃止）。
  過去の行はそのまま出る。

## 自動の発火

今までどおり（初回登録時の Bluesky 分析、Nagi 投稿10件、100件ごと）。10件と初回登録の発火は、名刺か候補が
あれば撃たない（`hasBusinessCardOrCandidate`）。再開したときは、Nagi の投稿が10件以上なら Nagi の投稿で、
足りなければ Bluesky の投稿で分析するジョブを積む（`<did>#resume#<時刻>`）。
まだ掴まれていない（pending の）再開のジョブがあれば積まないので、OFF→ON を繰り返しても待ちは1件まで（台帳258）。
Nagi の利用登録（`nagi.registrations`）が無い DID は、スイッチだけ戻してジョブは積まない。

## 退会

`deleteAccountData` で候補と名刺の行を消す。`businessCard` のスイッチも Nagi だけの機能として消す。

## 本番 DB への適用

`drizzle:push` の追加だけ（確認のプロンプトは出ない）。手で入れる場合:

```sql
ALTER TYPE "nagi"."notification_type" ADD VALUE 'cardCandidate';
ALTER TABLE "nagi"."actor_analyses" ADD COLUMN "withdrawn_at" timestamp with time zone;
CREATE TABLE "nagi"."actor_card_candidates" (
	"did" text PRIMARY KEY NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"analysis_ja" text NOT NULL,
	"analysis_en" text NOT NULL,
	"tagline_ja" text,
	"tagline_en" text,
	"tags_ja" text[],
	"tags_en" text[],
	"source" text NOT NULL,
	"post_count_at" integer,
	"model" text,
	"prompt_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
```

反映の順は DB → core（AppView と nagi_bot_server）→ nagi_client。新しいクライアントは古い AppView でも動く
（`businessCard` が無ければ ON、候補は無いものとして扱う）ので、クライアントを先に出してもよい。core だけが
先に出ているあいだは、古いクライアントが `cardCandidate` の通知を知らない種別（メンションの文言）で出すので、
間を空けない。
