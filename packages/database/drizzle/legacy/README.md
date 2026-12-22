# drizzle/legacy

`drizzle-kit push` で運用していた時代（〜2026-12、#348 以前）の SQL と meta を、履歴として残している。
**drizzle-kit の対象ではない**（`drizzle/meta/_journal.json` から参照されず、generate・migrate は読まない）。
編集・追記しないこと。新しいスキーマ変更は `drizzle/` 直下に `drizzle-kit generate` で作る。

- `0000`〜`0005` は当時の journal・snapshot（`meta/`）付き。`0006` 以降は「手動適用用の記録」として手書きしたもの
  （番号の重複あり、DML を含むものもある）。本番への実適用は push と、一部の手動適用だった。
- 2026-12-20 時点のスキーマ定義を、`drizzle/0001_baseline.sql` がまとめて置き換えている。
- 一部のテストが、特定のテーブルを作るためにここの SQL を直接読んでいる（`apps/nagi_appview/test/`）。

運用は [docs/database-migrations.md](../../../../docs/database-migrations.md)。
