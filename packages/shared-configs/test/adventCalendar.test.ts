import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adventDueDays,
  adventOpenedDay,
  isAdventCardDay,
  adventCandidateTier,
  adventPublishAt,
  joinedInAdventMonth,
  rankAdventCandidates,
  type AdventCandidateUser,
} from "../src/adventCalendar.js";

test("公開は JST 0:00、選出はその1時間前", () => {
  assert.equal(adventPublishAt(2026, 1).toISOString(), "2026-11-30T15:00:00.000Z");
  assert.deepEqual(adventDueDays(2026, new Date("2026-11-30T13:59:59Z")), []);
  assert.deepEqual(adventDueDays(2026, new Date("2026-11-30T14:00:00Z")), [1]);
  assert.equal(adventOpenedDay(2026, new Date("2026-11-30T14:30:00Z")), 0);
  assert.equal(adventOpenedDay(2026, new Date("2026-11-30T15:00:00Z")), 1);
  assert.equal(adventOpenedDay(2026, new Date("2026-12-31T00:00:00Z")), 25);
});

test("カードを選ぶのは24日まで。25日は開くが選ばない", () => {
  const days = adventDueDays(2026, new Date("2026-12-31T00:00:00Z"));
  assert.equal(days.length, 24);
  assert.equal(days.at(-1), 24);
  assert.equal(isAdventCardDay(24), true);
  assert.equal(isAdventCardDay(25), false);
  assert.equal(isAdventCardDay(0), false);
});

test("12月の始めた人は JST で判定する", () => {
  assert.equal(joinedInAdventMonth(2026, new Date("2026-11-30T15:00:00Z")), true);
  assert.equal(joinedInAdventMonth(2026, new Date("2026-11-30T14:59:59Z")), false);
  assert.equal(joinedInAdventMonth(2026, new Date("2026-12-31T15:00:00Z")), false);
});

const post = (did: string, valence: number, createdAt = 0) => ({
  uri: `at://${did}/p/${valence}-${createdAt}`,
  cid: "c",
  did,
  text: "t",
  valence,
  createdAt,
});
const user = (did: string, extra: Partial<AdventCandidateUser> = {}): AdventCandidateUser => ({
  did,
  picked: false,
  joinedThisMonth: false,
  active: true,
  posts: [post(did, 3)],
  ...extra,
});

test("未選出 > 12月に始めた人 > くじ の順。選ばれた人は最後", () => {
  const ranked = rankAdventCandidates(
    [
      user("did:a", { picked: true, joinedThisMonth: true }),
      user("did:b"),
      user("did:c", { joinedThisMonth: true }),
      user("did:d", { posts: [] }),
    ],
    "2026-12-01",
  );
  assert.deepEqual(
    ranked.map((u) => u.did),
    ["did:c", "did:b", "did:a"],
  );
});

test("最近の人 > しばらく投稿していない人。12月に始めた人でも離れていれば後ろ", () => {
  const ranked = rankAdventCandidates(
    [
      user("did:away-new", { active: false, joinedThisMonth: true }),
      user("did:away", { active: false }),
      user("did:here"),
      user("did:picked", { picked: true }),
    ],
    "2026-12-04",
  );
  assert.deepEqual(ranked.map((u) => u.did).slice(0, 1), ["did:here"]);
  assert.deepEqual(new Set(ranked.map((u) => u.did).slice(1, 3)), new Set(["did:away-new", "did:away"]));
  assert.equal(ranked.at(-1)?.did, "did:picked");
  assert.deepEqual(ranked.map(adventCandidateTier), [1, 2, 2, 3]);
});

test("段は 未選出の最近の新規 → 未選出の最近 → 未選出の離れた人 → 選出済み", () => {
  assert.equal(adventCandidateTier(user("a", { joinedThisMonth: true })), 0);
  assert.equal(adventCandidateTier(user("a")), 1);
  assert.equal(adventCandidateTier(user("a", { active: false, joinedThisMonth: true })), 2);
  assert.equal(adventCandidateTier(user("a", { picked: true, joinedThisMonth: true })), 3);
});

test("くじは同じ日なら同じ並び、日が変わると変わりうる", () => {
  const users = Array.from({ length: 20 }, (_, i) => user(`did:u${i}`));
  const a = rankAdventCandidates(users, "2026-12-01").map((u) => u.did);
  assert.deepEqual(rankAdventCandidates(users, "2026-12-01").map((u) => u.did), a);
  assert.notDeepEqual(rankAdventCandidates(users, "2026-12-02").map((u) => u.did), a);
});

test("1人の候補は気分の高い順・新しい順に3件まで", () => {
  const [ranked] = rankAdventCandidates(
    [user("did:a", { posts: [post("did:a", 3, 1), post("did:a", 5, 0), post("did:a", 3, 2), post("did:a", 4, 0)] })],
    "s",
  );
  assert.deepEqual(
    ranked.posts.map((p) => [p.valence, p.createdAt]),
    [[5, 0], [4, 0], [3, 2]],
  );
});
