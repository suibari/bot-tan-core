import assert from "node:assert/strict";
import test from "node:test";
import {
  groupFeatures,
  groupPosts,
  HOME_DIGEST_GROUPING,
  HOME_DIGEST_LIMITS,
  notifiesViewer,
  reservedSection,
  selectDigestGroups,
  shouldBuildDigest,
  TRILINES_DIARY_COLLECTION,
  type DigestGroup,
  type DigestPost,
  type GroupFeatures,
  type HomeDigestSection,
} from "../src/services/homeDigest/select.js";

const VIEWER = "did:plc:viewer";
const T0 = new Date("2026-12-24T00:00:00Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let seq = 0;
function post(did: string, minutes: number, extra: Partial<DigestPost> = {}): DigestPost {
  seq += 1;
  return {
    uri: `at://${did}/com.suibari.nagi.post/p${seq}`,
    did,
    text: "ふつうの投稿",
    indexedAt: at(minutes),
    replyRootUri: null,
    replyParentUri: null,
    quoteUri: null,
    images: 0,
    video: false,
    links: [],
    embedding: null,
    ...extra,
  };
}

const notHeavy = () => false;

test("同じ人の同じスレッドは1つにまとめ、代表はスレッドの頭にする", () => {
  const head = post("did:plc:a", 0);
  const tail = post("did:plc:a", 5, { replyRootUri: head.uri, replyParentUri: head.uri });
  const other = post("did:plc:b", 3);
  const groups = groupPosts([tail, other, head], notHeavy);
  assert.equal(groups.length, 2);
  const a = groups.find((group) => group.authorDids[0] === "did:plc:a")!;
  assert.deepEqual(a.postUris, [head.uri, tail.uri]);
  assert.equal(a.representativeUri, head.uri);
});

test("同じ人の連投は話題が違っても、前の投稿から90分以内なら束ねる", () => {
  // 間隔65分・57分・2分で続いた4本は1つ。そこから2時間空いた投稿は別。
  const p1 = post("did:plc:a", 0, { embedding: [1, 0, 0] });
  const p2 = post("did:plc:a", 65, { embedding: [0, 1, 0] });
  const p3 = post("did:plc:a", 122, { embedding: [0, 0, 1] });
  const p4 = post("did:plc:a", 124);
  const p5 = post("did:plc:a", 124 + 120);
  const other = post("did:plc:b", 60);
  const groups = groupPosts([p1, p2, p3, p4, p5, other], notHeavy);
  const a = groups.filter((group) => group.authorDids[0] === "did:plc:a");
  assert.equal(a.length, 2);
  assert.deepEqual(a.find((group) => group.postUris.length > 1)!.postUris, [p1.uri, p2.uri, p3.uri, p4.uri]);
  assert.equal(HOME_DIGEST_GROUPING.burstGapMs, 90 * 60_000);
});

test("1つの連投は3時間まで。超えたら次の連投にする", () => {
  // 80分おきに5本（0〜320分）。最初の3本（0〜160分）までで3時間に収まり、4本目（240分）から次へ。
  const posts = [0, 80, 160, 240, 320].map((minutes) => post("did:plc:a", minutes));
  const groups = groupPosts(posts, notHeavy);
  assert.deepEqual(
    groups.map((group) => group.postUris.length),
    [3, 2],
  );
});

test("3行日記は連投に混ぜない", () => {
  const diary = { ...post("did:plc:a", 0), uri: `at://did:plc:a/${TRILINES_DIARY_COLLECTION}/d9` };
  const next = post("did:plc:a", 40);
  const groups = groupPosts([diary, next], notHeavy);
  assert.equal(groups.length, 2);
});

test("同じ人の似た投稿は6時間以内だけまとめる", () => {
  const vec = [1, 0, 0];
  const p1 = post("did:plc:a", 0, { embedding: vec });
  const p2 = post("did:plc:a", 60, { embedding: [0.95, 0.1, 0] });
  const p3 = post("did:plc:a", 60 * 8, { embedding: vec });
  const groups = groupPosts([p1, p2, p3], notHeavy);
  assert.equal(groups.length, 2);
});

test("別の人は、同じリンクか同じ引用先のときだけまとめる", () => {
  const p1 = post("did:plc:a", 0, { links: ["https://example.com/x?utm_source=a"], embedding: [1, 0] });
  const p2 = post("did:plc:b", 10, { links: ["https://www.example.com/x/"], embedding: [1, 0] });
  const p3 = post("did:plc:c", 20, { embedding: [1, 0] });
  const groups = groupPosts([p1, p2, p3], notHeavy);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.find((group) => group.authorDids.length === 2)!.authorDids.sort(), ["did:plc:a", "did:plc:b"]);
});

test("重い開示を含むグループに印を付ける", () => {
  const groups = groupPosts([post("did:plc:a", 0, { text: "heavy" })], (text) => text === "heavy");
  assert.equal(groups[0].heavy, true);
});

test("別枠は3行日記、創作物の順で強いほうを取る", () => {
  const diary = { ...post("did:plc:b", 0), uri: `at://did:plc:b/${TRILINES_DIARY_COLLECTION}/d1` };
  const art = post("did:plc:c", 0, { images: 1, creative: true });
  const sky = post("did:plc:d", 0, { images: 1, creative: false });
  const diaryWithArt = { ...post("did:plc:e", 0, { images: 1, creative: true }), uri: `at://did:plc:e/${TRILINES_DIARY_COLLECTION}/d2` };
  const posts = [diary, art, sky, diaryWithArt];
  const byUri = new Map(posts.map((item) => [item.uri, item]));
  const groups = groupPosts(posts, notHeavy);
  const sectionOf = (uri: string) => reservedSection(groups.find((group) => group.postUris.includes(uri))!, byUri);
  assert.equal(sectionOf(diary.uri), "diary");
  assert.equal(sectionOf(art.uri), "creative");
  assert.equal(sectionOf(sky.uri), null);
  assert.equal(sectionOf(diaryWithArt.uri), "diary");
});

test("通知で見られる投稿（閲覧者への返信・facet のメンション）だけを外す。本文の @handle は外さない", () => {
  const mention = [{ index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: "app.bsky.richtext.facet#mention", did: VIEWER }] }];
  assert.equal(notifiesViewer({ replyParentUri: `at://${VIEWER}/com.suibari.nagi.post/x`, facets: null }, VIEWER), true);
  assert.equal(notifiesViewer({ replyParentUri: null, facets: mention }, VIEWER), true);
  // スレッドの中で、閲覧者以外への返信は通知にならない。
  assert.equal(notifiesViewer({ replyParentUri: "at://did:plc:a/com.suibari.nagi.post/y", facets: null }, VIEWER), false);
  assert.equal(notifiesViewer({ replyParentUri: null, facets: null }, VIEWER), false);
});

function features(overrides: Partial<GroupFeatures> = {}): GroupFeatures {
  return { rare: false, rarity: 0.1, type: 0, history: 0, interest: 0, question: false, ...overrides };
}
function group(id: string, author = id): DigestGroup {
  return { id, authorDids: [author], postUris: [id], representativeUri: id, start: T0, end: T0, heavy: false };
}

test("合計は最大5個、そのうち別枠は最大2個", () => {
  const groups = ["r1", "r2", "r3", "m1", "m2", "m3", "m4", "m5"].map((id) => group(id));
  const feats = new Map(groups.map((item) => [item.id, features({ rarity: item.id.startsWith("r") ? 0.2 : 0.5 })]));
  const reserved = new Map<string, Exclude<HomeDigestSection, "main">>([
    ["r1", "creative"],
    ["r2", "diary"],
    ["r3", "diary"],
  ]);
  const selected = selectDigestGroups(groups, feats, reserved);
  assert.equal(selected.length, HOME_DIGEST_LIMITS.maxItems);
  assert.deepEqual(
    selected.filter((item) => item.section !== "main").map((item) => item.group.id),
    ["r2", "r3"],
  );
  assert.equal(selected.filter((item) => item.section !== "main").length, HOME_DIGEST_LIMITS.maxReserved);
});

test("別枠からあふれた分は本枠で競い、点数が高ければ残る", () => {
  const groups = [group("r1"), group("r2"), group("r3"), group("m1")];
  const feats = new Map([
    ["r1", features()],
    ["r2", features()],
    ["r3", features({ rarity: 2 })],
    ["m1", features()],
  ]);
  const reserved = new Map<string, Exclude<HomeDigestSection, "main">>([
    ["r1", "diary"],
    ["r2", "diary"],
    ["r3", "creative"],
  ]);
  const selected = selectDigestGroups(groups, feats, reserved, { maxItems: 3, maxReserved: 2 });
  assert.deepEqual(selected.map((item) => [item.group.id, item.section]), [
    ["r1", "diary"],
    ["r2", "diary"],
    ["r3", "main"],
  ]);
});

test("本枠は珍しい人を先に、そのあと1人1個を優先する", () => {
  const groups = [group("busy1", "busy"), group("busy2", "busy"), group("other", "other"), group("rare", "rare")];
  const feats = new Map([
    ["busy1", features({ rarity: 0.9 })],
    ["busy2", features({ rarity: 0.9 })],
    ["other", features({ rarity: 0.2 })],
    ["rare", features({ rare: true, rarity: 0.1 })],
  ]);
  const selected = selectDigestGroups(groups, feats, new Map(), { maxItems: 3, maxReserved: 2 });
  assert.deepEqual(selected.map((item) => item.group.id).sort(), ["busy1", "other", "rare"]);
});

test("本枠は興味の近い順に並べる（選ぶ判断には使わない）", () => {
  const groups = [group("a"), group("b")];
  const feats = new Map([
    ["a", features({ rarity: 1, interest: 0.1 })],
    ["b", features({ rarity: 0.5, interest: 0.9 })],
  ]);
  const selected = selectDigestGroups(groups, feats, new Map());
  assert.deepEqual(selected.map((item) => item.group.id), ["b", "a"]);
});

test("本枠は質問を先に残し、先頭に並べる", () => {
  const groups = [group("a"), group("b"), group("q", "asker")];
  const feats = new Map([
    ["a", features({ rare: true, rarity: 1, type: 0.7, interest: 0.9 })],
    ["b", features({ rare: true, rarity: 1, type: 0.7, interest: 0.8 })],
    ["q", features({ rarity: 0.1, interest: 0.1, question: true })],
  ]);
  const selected = selectDigestGroups(groups, feats, new Map(), { maxItems: 2, maxReserved: 2 });
  assert.deepEqual(selected.map((item) => item.group.id), ["q", "a"]);
});

test("「教えてもらった」は質問にしない", () => {
  const ctx = (p: DigestPost) => ({
    rangeStart: T0,
    postsByUri: new Map([[p.uri, p]]),
    priorPostCounts: new Map(),
    interactionCounts: new Map(),
    probes: [],
  });
  for (const [text, question] of [
    ["友だちに教えてもらった店に行った", false],
    ["おいしいお店を教えてください", true],
    ["冬休みのおすすめある？", true],
    ["誰か教えて", true],
  ] as const) {
    const p = post("did:plc:a", 0, { text });
    const [g] = groupPosts([p], notHeavy);
    assert.equal(groupFeatures(g, ctx(p)).question, question, text);
  }
});

test("画像・動画は残す点数に加えない（画像は創作物の別枠だけに使う）", () => {
  const p = post("did:plc:a", 0, { images: 2, video: true });
  const [g] = groupPosts([p], notHeavy);
  const f = groupFeatures(g, {
    rangeStart: T0,
    postsByUri: new Map([[p.uri, p]]),
    priorPostCounts: new Map(),
    interactionCounts: new Map(),
    probes: [],
  });
  assert.equal(f.type, 0);
  assert.equal(f.question, false);
});

test("珍しさとやり取りは範囲より前の数で決まる", () => {
  const p = post("did:plc:a", 0, { links: ["https://example.com"] });
  const [g] = groupPosts([p], notHeavy);
  const f = groupFeatures(g, {
    rangeStart: T0,
    postsByUri: new Map([[p.uri, p]]),
    priorPostCounts: new Map([["did:plc:a", 3]]),
    interactionCounts: new Map([["did:plc:a", 20]]),
    probes: [],
  });
  assert.equal(f.rare, true);
  assert.equal(f.type, 0.4);
  assert.equal(f.history, 1);
  assert.equal(f.interest, 0);
});

test("作る条件は「3時間以上かつ未読1件以上」か「未読10件以上」", () => {
  const now = at(0);
  assert.equal(shouldBuildDigest({ now, seenAt: at(-180), unread: 1 }), true);
  assert.equal(shouldBuildDigest({ now, seenAt: at(-179), unread: 9 }), false);
  assert.equal(shouldBuildDigest({ now, seenAt: at(-1), unread: 10 }), true);
  assert.equal(shouldBuildDigest({ now, seenAt: at(-600), unread: 0 }), false);
});
