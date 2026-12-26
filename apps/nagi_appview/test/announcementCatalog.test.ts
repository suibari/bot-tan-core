import assert from "node:assert/strict";
import test from "node:test";
import {
  approvalProblem,
  contentHash,
  mixedFiles,
} from "../src/services/announcementApproval.js";
import {
  announcementProblems,
  announcementRecord,
  announcementSubject,
  announcementViews,
  readAnnouncementFiles,
  sortAnnouncements,
  type Announcement,
} from "../src/services/announcementCatalog.js";
import { placeAnnouncementRecords } from "../src/services/announcementRecords.js";
import { announcementBodyProblems, plainAnnouncementBody } from "../src/services/announcementText.js";

const item: Announcement = {
  id: "a",
  importance: "normal",
  publishedAt: "2026-12-10T00:00:00+09:00",
  expiresAt: "2026-12-20T00:00:00+09:00",
  title: { ja: "題", en: "Title" },
  body: { ja: "一行目。\n二行目。", en: "Body" },
  links: [{ label: { ja: "開く", en: "Open" }, href: "/settings" }],
};
const approve = (entry: Announcement, over = {}) => ({
  id: entry.id,
  approvedAt: "2026-12-10",
  basis: "オーナーがチャットで全文を読んで OK",
  content: contentHash(entry),
  ...over,
});
const now = Date.parse("2026-12-15T00:00:00+09:00");
const BOT = "did:plc:bot";

test("置いてあるお知らせは、どれも形が正しく、オーナーの承認した中身のまま", () => {
  assert.deepEqual(sortAnnouncements(readAnnouncementFiles()).problems, []);
});

test("承認の記録が無い・一字でも違う・重複していると通さない", () => {
  assert.equal(approvalProblem(item, [approve(item)]), undefined);
  assert.match(approvalProblem(item, [])!, /ありません/);
  assert.match(approvalProblem(item, [approve(item), approve(item)])!, /重複/);
  assert.match(approvalProblem(item, [approve(item, { basis: " " })])!, /basis/);
  assert.match(approvalProblem(item, [approve(item, { approvedAt: "今日" })])!, /承認日/);
  for (const changed of [
    { ...item, title: { ...item.title, en: "Titles" } },
    { ...item, body: { ...item.body, ja: "一行目。\n二行目！" } },
    { ...item, importance: "important" as const },
    { ...item, expiresAt: "2026-12-21T00:00:00+09:00" },
    { ...item, withdrawn: true },
    { ...item, links: [] },
  ])
    assert.match(approvalProblem(changed, [approve(item)])!, /承認された中身と違います/);
});

test("出せないお知らせだけを外し、ほかは出す", () => {
  const other = { ...item, id: "b" };
  const broken = { ...item, id: "c", body: { ja: "# 見出し", en: "Body" } };
  const { approved, problems } = sortAnnouncements({
    announcements: [item, other, broken, null],
    approvals: [approve(item), approve(broken), approve({ ...item, id: "gone" })],
  });
  assert.deepEqual(approved.map(({ id }) => id), ["a"]);
  assert.match(problems.join("\n"), /b: オーナーの承認の記録がありません/);
  assert.match(problems.join("\n"), /c: 本文（ja）に使えない書き方：見出し/);
  assert.match(problems.join("\n"), /gone: 承認の記録だけがあります/);
  assert.deepEqual(
    sortAnnouncements({ announcements: [item, item], approvals: [approve(item)] }).approved,
    [],
  );
});

test("形の間違いを見つける", () => {
  assert.deepEqual(announcementProblems(item), []);
  for (const over of [
    { id: "A" },
    { importance: "urgent" },
    { expiresAt: item.publishedAt },
    { publishedAt: "x" },
    { title: { ja: "題" } },
    { title: { ja: "あ".repeat(41), en: "T" } },
    { body: { ja: "あ".repeat(301), en: "B" } },
    { links: [{ label: { ja: "a", en: "a" }, href: "javascript:alert(1)" }] },
    { links: [{ label: { ja: "a", en: "a" }, href: "//example.com" }] },
    { links: undefined },
  ])
    assert.equal(announcementProblems({ ...item, ...over }).length, 1, JSON.stringify(over));
  // 記号は文字数に入れない。
  assert.deepEqual(
    announcementProblems({ ...item, body: { ja: `**${"あ".repeat(300)}**`, en: "B" } }),
    [],
  );
});

test("お知らせの PR に混ざった、ほかのファイルを挙げる", () => {
  const allowed = ["announcements.json", "approvals.json"];
  const files = [...allowed, "src/app.ts"];
  assert.deepEqual(mixedFiles({ before: [[]], after: [[item]], files, allowed }), ["src/app.ts"]);
  assert.deepEqual(mixedFiles({ before: [[]], after: [[item]], files: allowed, allowed }), []);
  assert.deepEqual(mixedFiles({ before: [[item]], after: [[item]], files, allowed }), []);
});

test("配信する一覧は、公開前と取り下げを除き、新しい順に並べる", async () => {
  const views = await announcementViews(
    [
      { ...item, id: "expired", publishedAt: "2026-11-01T00:00:00Z", expiresAt: "2026-11-02T00:00:00Z" },
      item,
      { ...item, id: "future", publishedAt: "2026-12-16T00:00:00+09:00" },
      { ...item, id: "gone", withdrawn: true },
    ],
    BOT,
    now,
  );
  assert.deepEqual(views.map(({ id }) => id), ["a", "expired"]);
  assert.equal(views[0]!.subject.uri, `at://${BOT}/com.suibari.nagi.announcement/a`);
  assert.match(views[0]!.subject.cid, /^bafyrei[a-z2-7]+$/);
  // 文面を直しても参照は変わらず、付いたリアクションが残る。
  assert.deepEqual(
    (await announcementViews([{ ...item, title: { ja: "直した題", en: "Fixed" } }], BOT, now))[0]!
      .subject,
    views[0]!.subject,
  );
});

const source = `**大事な**お知らせです。
[設定](/settings/crosspost)か[説明](https://example.com/a)をご覧ください。

- 見られる相手が気になる
- **初回**が怖い

1. 設定を開く
2. 更新する

---

おわり`;

test("使える書き方を通し、Push の文面では記号を外す", () => {
  assert.deepEqual(announcementBodyProblems(source), []);
  assert.equal(
    plainAnnouncementBody(source),
    `大事なお知らせです。
設定か説明をご覧ください。

・見られる相手が気になる
・初回が怖い

1. 設定を開く
2. 更新する

おわり`,
  );
  for (const text of [
    "受付は10:30〜18:00です（例：A・B）。5 * 3 = 15、C# も snake_case_name も。 #1 です。",
    "「**かぎ括弧の中**」と**句点まで。**",
    "**[太字のリンク](/settings)**",
  ])
    assert.deepEqual(announcementBodyProblems(text), [], text);
});

test("使えない書き方と書き間違いを見つける", () => {
  for (const [text, problem] of [
    ["# 見出し", "見出し"],
    ["> 引用", "引用"],
    ["```\ncode\n```", "コード"],
    ["`code`", "コード"],
    ["文中の ![絵](https://example.com/a.png) です", "画像"],
    ["*斜体*", "斜体"],
    ["_斜体_", "斜体"],
    ["~~消す~~", "打ち消し線"],
    ["**閉じ忘れ", "閉じていない太字"],
    ["** 空白 **", "閉じていない太字"],
    ["[危ない](javascript:alert(1))", "リンクにならない書き方"],
    ["[外](//example.com)", "リンクにならない書き方"],
    ["[古い](http://example.com)", "リンクにならない書き方"],
    ["- 親\n  - 子", "入れ子の箇条書き"],
    ["* 箇条書き", "ほかの書き方の箇条書きや罫線"],
    ["***", "ほかの書き方の箇条書きや罫線"],
    ["| a | b |", "表"],
    ["ありがとう :neko:", "カスタム絵文字"],
    ["<b>太字</b>", "HTML"],
    ["#タグ", "ハッシュタグ"],
    ["https://example.com を見てください", "リンクにしていないURL"],
  ] as const)
    assert.ok(announcementBodyProblems(text).includes(problem), `${text} → ${problem}`);
});

function mockPds(t: test.TestContext, existing?: string) {
  const calls: { method: string; body?: any }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (String(input).startsWith("https://plc.directory/"))
      return Response.json({ service: [{ id: "#atproto_pds", serviceEndpoint: "https://pds.example" }] });
    const method = new URL(input).pathname.split("/").pop()!;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, body });
    if (method.endsWith("getRecord"))
      return existing
        ? Response.json({ cid: existing })
        : Response.json({ error: "RecordNotFound" }, { status: 400 });
    if (method.endsWith("createSession")) return Response.json({ accessJwt: "token" });
    return Response.json({ cid: (await announcementSubject(item, BOT)).cid });
  });
  return calls;
}

test("まだ無いレコードだけを置く", async (t) => {
  const calls = mockPds(t);
  const items = [item, { ...item, id: "b", withdrawn: true }, { ...item, id: "c", expiresAt: "2026-12-11T00:00:00Z" }];
  assert.deepEqual(await placeAnnouncementRecords(items, { botDid: BOT, password: "x", now }), ["a"]);
  const puts = calls.filter(({ method }) => method.endsWith("putRecord"));
  assert.equal(puts.length, 1);
  assert.equal(puts[0]!.body.rkey, "a");
  assert.equal(puts[0]!.body.swapRecord, null);
  assert.deepEqual(puts[0]!.body.record, announcementRecord(item));
});

test("レコードがあればログインせず、中身が違えば上書きせずに失敗する", async (t) => {
  const calls = mockPds(t, (await announcementSubject(item, BOT)).cid);
  assert.deepEqual(await placeAnnouncementRecords([item], { botDid: BOT, now }), []);
  assert.deepEqual(calls.map(({ method }) => method), ["com.atproto.repo.getRecord"]);
  t.mock.restoreAll();
  const others = mockPds(t, "bafyreiother");
  await assert.rejects(placeAnnouncementRecords([item], { botDid: BOT, password: "x", now }), /違います/);
  assert.equal(others.length, 1);
});

test("対象が無ければ通信せず、パスワードが無ければ置かない", async (t) => {
  const calls = mockPds(t);
  await placeAnnouncementRecords([], { botDid: BOT, now });
  assert.equal(calls.length, 0);
  await assert.rejects(placeAnnouncementRecords([item], { botDid: BOT, now }), /NAGI_BOT_APP_PASSWORD/);
  assert.ok(!calls.some(({ method }) => method.endsWith("putRecord")));
});
