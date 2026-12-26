import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// 直近に活動の無い作者の絵文字を一覧から外す条件（listedEmoji、#426）の効く範囲を固定する。
// 一覧だけに当て、解説の生成・公開・取り込み、埋め込み・判定・読み取りのワーカーには入れない。
// そちらへ入れると、作者の活動が途切れるたびに解説の取り下げと作り直し（再解析）が走る。

const SRC = new URL("../src/", import.meta.url).pathname;
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
const source = (path: string) => readFileSync(join(SRC, path), "utf8");

test("listedEmoji を使うのは一覧を返すファイルだけ", () => {
  const allowed = [
    "services/emoji.ts", // ピッカーの新着・検索・意味検索
    "services/emojiCard.ts", // 似た絵文字
    "services/emojiExplanations.ts", // えもじずかんの新着・よく使われている
    "services/emojiSuggest.ts", // 文章からの候補・おたすけ
  ];
  const users = files(SRC)
    .map((path) => relative(SRC, path))
    .filter((path) => /\blistedEmoji\b/.test(source(path)))
    .sort();
  assert.deepEqual(users, allowed);
});

test("解説の生成・公開・取り込みとワーカーは、作者の活動を見ない", () => {
  const generation = [
    "ingest/emojiExplainWorker.ts",
    "ingest/emojiExplanationIngest.ts",
    "ingest/emojiExplanationPublisher.ts",
    "ingest/embeddingWorker.ts",
    "ingest/emojiCaptionWorker.ts",
    "ingest/moderationWorker.ts",
    "services/emojiExplanationContext.ts",
    "services/emojiExplanationRecords.ts",
    "services/emojiExplanationReview.ts",
    "services/emojiExplanationReports.ts",
    "services/emojiExplanationSource.ts",
  ];
  for (const path of generation)
    assert.doesNotMatch(source(path), /\b(listedEmoji|nagiRecentlyActive)\b/, path);
});

test("解説を外へ出す条件と、個別の表示は suggestableEmoji のまま", () => {
  assert.match(
    source("services/emojiExplanations.ts"),
    /export const publishableExplanation = and\(suggestableEmoji, explained\)!;/,
  );
  // カード本体（似た絵文字ではなく、開いた絵文字そのもの）は活動で 404 にしない。
  assert.match(source("services/emojiCard.ts"), /\.where\(and\(eq\(nagiEmojis\.uri, uri\), suggestableEmoji\)\)/);
});
