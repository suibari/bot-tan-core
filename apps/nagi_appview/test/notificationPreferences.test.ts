import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { PgDialect } = await import("drizzle-orm/pg-core");
const { and } = await import("drizzle-orm");
const {
  notificationCategory,
  notificationListFilter,
  parseNotificationPreferences,
  preferenceFor,
  sanitizeStoredNotificationPreferences,
} = await import("../src/services/notificationPreferences.js");

const BOT = "did:plc:bot";
const PERSON = "did:plc:person";
const dialect = new PgDialect();

test("botたんからの返信・メンション・リアクションだけを botInteraction に振り替える", () => {
  assert.equal(notificationCategory("reply", BOT, BOT), "botInteraction");
  assert.equal(notificationCategory("mention", BOT, BOT), "botInteraction");
  assert.equal(notificationCategory("reaction", BOT, BOT), "botInteraction");
  assert.equal(notificationCategory("reply", PERSON, BOT), "reply");
  assert.equal(notificationCategory("reaction", PERSON, BOT), "reaction");
  // botたんしか送らない種別は種別のまま。
  assert.equal(notificationCategory("diary", BOT, BOT), "diary");
  assert.equal(notificationCategory("analysis", BOT, BOT), "analysis");
});

test("廃止済みの emoji 通知は設定の対象外（常に既定）", () => {
  assert.equal(notificationCategory("emoji", BOT, BOT), undefined);
  assert.deepEqual(
    preferenceFor({ reply: { list: false, push: false } }, undefined),
    { list: true, push: true },
  );
  assert.deepEqual(
    parseNotificationPreferences({ emoji: { list: false, push: false } }),
    {},
  );
});

test("未設定のカテゴリは list / push とも有効", () => {
  assert.deepEqual(preferenceFor({}, "reply"), { list: true, push: true });
  assert.deepEqual(
    preferenceFor({ reply: { list: true, push: false } }, "reply"),
    { list: true, push: false },
  );
});

test("おるすばんbotたんの Push は、選ぶまで送らない（2026-12-24 オーナー決定）", () => {
  assert.deepEqual(preferenceFor({}, "homeDigest"), { list: false, push: false });
  assert.deepEqual(
    preferenceFor({ homeDigest: { list: true, push: true } }, "homeDigest"),
    { list: true, push: true },
  );
});

test("入力は既知カテゴリの boolean だけを受け、知らないカテゴリは捨てる", () => {
  assert.deepEqual(
    parseNotificationPreferences({
      botInteraction: { list: false, push: false },
      futureCategory: { list: false, push: false },
    }),
    { botInteraction: { list: false, push: false } },
  );
  for (const invalid of [
    null,
    [],
    "x",
    { reply: { list: "no", push: false } },
    { reply: { list: false } },
    { reply: true },
  ])
    assert.throws(() => parseNotificationPreferences(invalid));
});

test("保存値が壊れていたら既定（すべて有効）として読む", () => {
  assert.deepEqual(sanitizeStoredNotificationPreferences("broken"), {});
  assert.deepEqual(
    sanitizeStoredNotificationPreferences({ reply: { list: 1, push: 0 } }),
    {},
  );
});

test("通知欄の除外条件: 全部有効なら条件を足さない", () => {
  assert.deepEqual(notificationListFilter({}, BOT), []);
  assert.deepEqual(
    notificationListFilter({ reply: { list: true, push: false } }, BOT),
    [],
  );
});

test("通知欄の除外条件: botInteraction は bot からの3種別だけ、reply は bot 以外だけを外す", () => {
  const [condition] = notificationListFilter(
    {
      botInteraction: { list: false, push: false },
      reply: { list: false, push: false },
      diary: { list: false, push: false },
    },
    BOT,
  );
  const { sql, params } = dialect.sqlToQuery(and(condition)!);
  assert.equal(
    sql,
    'not (("nagi"."notifications"."type" = $1 and "nagi"."notifications"."actor_did" <> $2)' +
      ' or ("nagi"."notifications"."type" in ($3, $4, $5) and "nagi"."notifications"."actor_did" = $6)' +
      ' or "nagi"."notifications"."type" = $7)',
  );
  assert.deepEqual(params, [
    "reply",
    BOT,
    "reply",
    "mention",
    "reaction",
    BOT,
    "diary",
  ]);
});

test("アドカレは「季節の特別なお知らせ」（seasonal）に従う", () => {
  assert.equal(notificationCategory("advent", BOT, BOT), "seasonal");
  assert.deepEqual(
    preferenceFor({ seasonal: { list: false, push: false } }, notificationCategory("advent", BOT, BOT)),
    { list: false, push: false },
  );
  const [condition] = notificationListFilter({ seasonal: { list: false, push: false } }, BOT);
  const { sql, params } = dialect.sqlToQuery(and(condition)!);
  assert.equal(sql, 'not "nagi"."notifications"."type" in ($1)');
  assert.deepEqual(params, ["advent"]);
});

test("Bluesky の Push は未設定なら送らず、保存した値に従う", () => {
  assert.deepEqual(preferenceFor({}, "blueskyLike"), { list: false, push: false });
  assert.deepEqual(
    preferenceFor({ blueskyLike: { list: false, push: true } }, "blueskyLike"),
    { list: false, push: true },
  );
  assert.deepEqual(
    parseNotificationPreferences({ blueskyReply: { list: false, push: true } }),
    { blueskyReply: { list: false, push: true } },
  );
});

test("Bluesky のカテゴリは Nagi の通知欄の絞り込みに入れない", () => {
  // 既定が list: false でも、Nagi の通知の行は無いので何も隠さない。
  assert.deepEqual(notificationListFilter({}, BOT), []);
});

test("お知らせは既定で Push し、通知欄の条件には入れない", () => {
  assert.equal(preferenceFor({}, "announcement").push, true);
  const off = parseNotificationPreferences({ announcement: { list: false, push: false } });
  assert.deepEqual(off, { announcement: { list: false, push: false } });
  assert.equal(preferenceFor(off, "announcement").push, false);
  assert.deepEqual(notificationListFilter(off, BOT), []);
});
