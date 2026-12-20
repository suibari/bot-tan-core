// 既存DBへ入れる「ベースラインまで適用済み」の印の SQL を標準出力へ出す。DBには接続しない。
// 使い方は docs/database-migrations.md の「本番への適用済みマーク投入」を参照。
//
//   node scripts/printMigrationMarkSql.mjs                     # 拡張 custom ＋ ベースライン
//   node scripts/printMigrationMarkSql.mjs --through=<tag>     # 指定したマイグレーションまで
import { buildMarkSql, marksThrough, readJournal } from "./migrationMarks.mjs";

const through = process.argv.find((arg) => arg.startsWith("--through="))?.slice("--through=".length);
process.stdout.write(buildMarkSql(marksThrough(readJournal(), through)));
