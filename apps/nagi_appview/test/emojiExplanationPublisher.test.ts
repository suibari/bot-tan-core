import assert from "node:assert/strict";
import { mock, test } from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/unused";
const publisher = await import("../src/ingest/emojiExplanationPublisher.js");
const records = await import("../src/services/emojiExplanationRecords.js");

const content = {
  emojiUri: "at://did:plc:alice/blue.moji.collection.item/happy",
  subjectCid: "bafyimage1",
  short: { ja: "短い", en: "short" },
  long: { ja: "長い", en: "long" },
  writtenAt: new Date("2026-12-01T00:00:00.000Z"),
};
async function desired(overrides: Partial<typeof content> = {}) {
  const value = { ...content, ...overrides };
  return {
    ...value,
    rkey: "r".repeat(26),
    record: records.emojiExplanationRecord(value),
    cid: await records.emojiExplanationRecordCid(value),
  };
}

test("同じ中身なら同じ cid、書いた時刻や文が変われば別の cid（書き込んだ時刻は入れない）", async () => {
  const a = await records.emojiExplanationRecordCid(content);
  assert.equal(await records.emojiExplanationRecordCid({ ...content }), a);
  assert.notEqual(await records.emojiExplanationRecordCid({ ...content, writtenAt: new Date("2026-12-02T00:00:00Z") }), a);
  assert.notEqual(await records.emojiExplanationRecordCid({ ...content, short: { ja: "別", en: "short" } }), a);
  assert.deepEqual(Object.keys(records.emojiExplanationRecord(content)).sort(), ["$type", "createdAt", "long", "short", "subject"]);
});

test("調整の計画：印が無い・cid が違うものは書き、あるべき状態に無い印は消す。消すほうを先に並べる", async () => {
  const same = await desired();
  const changed = await desired({ emojiUri: "at://did:plc:alice/blue.moji.collection.item/b" });
  const fresh = await desired({ emojiUri: "at://did:plc:alice/blue.moji.collection.item/c" });
  const plan = publisher.planEmojiExplanationWrites(
    new Map([same, changed, fresh].map((item) => [item.emojiUri, item])),
    [
      { emojiUri: same.emojiUri, rkey: same.rkey, recordCid: same.cid },
      { emojiUri: changed.emojiUri, rkey: changed.rkey, recordCid: "bafyold" },
      { emojiUri: "at://did:plc:gone/blue.moji.collection.item/x", rkey: "gone", recordCid: "bafygone" },
    ],
  );
  assert.deepEqual(plan.deletes.map((mark) => mark.rkey), ["gone"]);
  assert.deepEqual(plan.puts.map((item) => item.emojiUri).sort(), [changed.emojiUri, fresh.emojiUri].sort());
});

test("既定では起動せず、NAGI_EMOJI_EXPLANATION_RECORDS=true でもパスワードが無ければ警告を1回だけ出して起動しない", () => {
  assert.match(publisher.publisherStartProblem({}, "did:plc:bot")!, /disabled/);
  const warn = mock.method(console, "warn", () => {});
  try {
    assert.equal(
      publisher.startEmojiExplanationPublisher({ env: { NAGI_EMOJI_EXPLANATION_RECORDS: "true" }, botDid: "did:plc:bot" }),
      undefined,
    );
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0]!.arguments[0]), /NAGI_BOT_APP_PASSWORD/);
  } finally {
    warn.mock.restore();
  }
  assert.equal(
    publisher.publisherStartProblem({ NAGI_EMOJI_EXPLANATION_RECORDS: "true", NAGI_BOT_APP_PASSWORD: "x" }, "did:plc:bot"),
    undefined,
  );
});
