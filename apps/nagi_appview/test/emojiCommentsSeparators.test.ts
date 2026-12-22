import assert from "node:assert/strict";
import test from "node:test";

// えもじずかんのコメント一覧の「解説が更新されました」の区切り（docs/emoji-explanation-records.md 7.3節、#386 PR-2）。
// DB を使わない部分（履歴から更新を作る・コメントのあいだに挟む）だけを確かめる。
process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const { explanationUpdates, interleaveExplanationUpdates } = await import(
  "../src/queries/emojiComments.js"
);

const t = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const version = (
  cid: string,
  published: number,
  replaced: number | null,
  { image = "img1", withdrawn = false } = {},
) => ({
  recordCid: cid,
  subjectCid: image,
  publishedAt: t(published),
  replacedAt: replaced === null ? null : t(replaced),
  withdrawnAt: withdrawn ? t(published + 1) : null,
});
const comment = (name: string, minute: number) => ({ name, at: t(minute) });

type Item = ReturnType<typeof interleaveExplanationUpdates<{ name: string; at: Date }>>[number];
/** 並びを読みやすい形にする。区切りは置き換わった cid を新しい順に並べる。 */
const shape = (items: Item[]) =>
  items.map((item) =>
    "name" in item ? item.name : `|${item.replaced.map((r) => r.cid).join(",")}|`,
  );

test("最初の公開は更新ではなく、2回目以降の公開で前の版が置き換わる", () => {
  const updates = explanationUpdates(
    [version("A", 0, 10), version("B", 10, 20), version("C", 20, null)],
    "img1",
  );
  assert.deepEqual(
    updates.map((u) => [u.at.toISOString(), u.replaced.cid]),
    [
      [t(10).toISOString(), "A"],
      [t(20).toISOString(), "B"],
    ],
  );
  assert.equal(updates[0]!.replaced.publishedAt, t(0).toISOString());
  assert.equal(updates[0]!.replaced.replacedAt, t(10).toISOString());
  assert.equal(explanationUpdates([version("A", 0, null)], "img1").length, 0);
  assert.equal(explanationUpdates([], "img1").length, 0);
});

test("取り下げは cid 単位で見て、前の画像の版には印を付ける", () => {
  const updates = explanationUpdates(
    [
      version("A", 0, 10, { image: "old" }),
      version("B", 10, 20, { withdrawn: true }),
      // 同じ cid が後でもう一度出る（A→B→A）。取り下げの印は版ごとではなく cid で効かせる。
      version("A", 20, 30, { image: "old" }),
      version("C", 30, null),
    ],
    "img1",
  );
  assert.deepEqual(
    updates.map((u) => [u.replaced.cid, u.replaced.withdrawn, u.replaced.previousImage]),
    [
      ["A", false, true],
      ["B", true, false],
      ["A", false, true],
    ],
  );
  const withdrawnTwice = explanationUpdates(
    [version("A", 0, 10, { withdrawn: true }), version("B", 10, 20), version("A", 20, 30), version("C", 30, null)],
    "img1",
  );
  assert.deepEqual(
    withdrawnTwice.map((u) => [u.replaced.cid, u.replaced.withdrawn]),
    [
      ["A", true],
      ["B", false],
      ["A", true],
    ],
  );
});

const history = [
  version("v1", 0, 10),
  version("v2", 10, 30),
  version("v3", 30, 35),
  version("v4", 35, 50),
  version("v5", 50, null),
];
const updates = explanationUpdates(history, "img1");

test("コメントのあいだ・末尾に区切りを入れ、コメントの無い区間の更新は1つにまとめる", () => {
  const items = interleaveExplanationUpdates(
    [comment("c1", 5), comment("c2", 20), comment("c3", 40)],
    updates,
    { lastPage: true },
  );
  // v2 の公開（10）は c1 と c2 のあいだ、v3（30）と v4（35）は c2 と c3 のあいだでまとめる、v5（50）は末尾。
  assert.deepEqual(shape(items), ["c1", "|v1|", "c2", "|v3,v2|", "c3", "|v4|"]);
  const merged = items[3]!;
  assert.ok(!("name" in merged));
  assert.equal(merged.updatedAt, t(35).toISOString());
});

test("最初のコメントより前の更新には区切りを入れない。コメントが無ければ何も出さない", () => {
  assert.deepEqual(
    shape(interleaveExplanationUpdates([comment("c1", 45)], updates, { lastPage: true })),
    ["c1", "|v4|"],
  );
  assert.deepEqual(interleaveExplanationUpdates([], updates, { lastPage: true }), []);
});

test("最後のページでなければ末尾の区切りは出さず、続きのページで前のページの最後から数える", () => {
  const page1 = interleaveExplanationUpdates([comment("c1", 5), comment("c2", 20)], updates, {
    lastPage: false,
  });
  assert.deepEqual(shape(page1), ["c1", "|v1|", "c2"]);
  const page2 = interleaveExplanationUpdates([comment("c3", 40)], updates, {
    after: t(20),
    lastPage: true,
  });
  assert.deepEqual(shape(page2), ["|v3,v2|", "c3", "|v4|"]);
  // 続きのページが空になった（削除など）ときは、前のページの最後から後の更新を末尾として出す。
  assert.deepEqual(
    shape(interleaveExplanationUpdates([], updates, { after: t(40), lastPage: true })),
    ["|v4|"],
  );
});

test("コメントと同じ時刻の更新はそのコメントの後に置き、ページの切れ目で二重に出さない", () => {
  const sameTime = explanationUpdates([version("a", 0, 20), version("b", 20, null)], "img1");
  const all = interleaveExplanationUpdates([comment("c1", 20), comment("c2", 25)], sameTime, {
    lastPage: true,
  });
  assert.deepEqual(shape(all), ["c1", "|a|", "c2"]);
  const first = interleaveExplanationUpdates([comment("c1", 20)], sameTime, { lastPage: false });
  const second = interleaveExplanationUpdates([comment("c2", 25)], sameTime, {
    after: t(20),
    lastPage: true,
  });
  assert.deepEqual([...shape(first), ...shape(second)], ["c1", "|a|", "c2"]);
});
