import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import test from "node:test";
import type { AppDefinition } from "../src/profileApps/define.js";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { createContext } = await import("../src/profileApps/define.js");
const { PROFILE_APPS } = await import("../src/profileApps/registry.js");
const { detectApps } = await import("../src/services/profileApps.js");
const { blueskyNames } = await import("../src/util/blueskyNames.js");
const { createPublicApp } = await import("../src/app.js");
const { parseShowProfileApps } = await import("../src/queries/preferences.js");
const { movedPreferenceFields } = await import("../src/privateSpace/guard.js");

const NOW = new Date("2026-12-16T00:00:00Z");
const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();
const OWNER = "did:plc:owner";
const ASKER = "did:plc:asker";
const actor = { did: OWNER, handle: "owner.test", pdsUrl: "https://pds.test" };

type Repo = Record<string, { rkey: string; cid?: string; value: any }[]>;
/** 公開 PDS の代わり。読んだコレクションを記録する。 */
const pds = (repos: Record<string, Repo>, broken: string[] = []) => {
  const read: string[] = [];
  const all = (did: string, collection: string) =>
    (repos[did]?.[collection] ?? []).map(({ rkey, cid, value }) => ({
      uri: `at://${did}/${collection}/${rkey}`,
      cid,
      value,
    }));
  const touch = (collection: string) => {
    read.push(collection);
    if (broken.includes(collection)) throw new Error("PDS is down");
  };
  return {
    read,
    collections: async (_pds: string, did: string) =>
      Object.keys(repos[did] ?? {}),
    list: async (_pds: string, did: string, collection: string, limit: number) => {
      touch(collection);
      return all(did, collection).slice(0, limit);
    },
    get: async (_pds: string, did: string, collection: string, rkey: string) => {
      touch(collection);
      return all(did, collection).find(({ uri }) => uri.endsWith(`/${rkey}`));
    },
  };
};
const contextOf = (records: ReturnType<typeof pds>) =>
  createContext(actor, NOW, records, async () => new URL("https://other-pds.test"));
/** 1つのアプリを読み、日時と中身をまとめて返す。 */
const readApp = async (id: string, repos: Record<string, Repo>) => {
  const app = PROFILE_APPS.find((candidate) => candidate.id === id)!;
  assert.equal(app.source, "pds");
  const use = await (app as Extract<AppDefinition, { source: "pds" }>).read(
    await contextOf(pds(repos)),
  );
  return use && { usedAt: use.usedAt, content: await use.content?.() };
};

test("定義：id が重ならず、公式サイトの https とアイコンが揃っている", async () => {
  assert.equal(new Set(PROFILE_APPS.map(({ id }) => id)).size, PROFILE_APPS.length);
  for (const { id, url } of PROFILE_APPS) {
    assert.match(id, /^[a-z0-9-]+$/);
    if (url) assert.equal(new URL(url).protocol, "https:");
    await access(new URL(`../assets/app-icons/${id}.png`, import.meta.url));
  }
});

test("アイコンは登録済みのアプリの分だけを、別オリジンから読める形で配る", async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/app-icon`;
    const icon = await fetch(`${base}/ankiat`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/png");
    assert.match(icon.headers.get("cache-control") ?? "", /max-age=86400/);
    assert.notEqual(icon.headers.get("cross-origin-resource-policy"), "same-origin");
    await icon.arrayBuffer();
    for (const id of ["unknown", "..%2Fapp-icons%2Fankiat"]) {
      const missing = await fetch(`${base}/${id}`);
      assert.equal(missing.status, 404);
      await missing.arrayBuffer();
    }
  } finally {
    server.close();
  }
});

test("判定：1つのアプリを読めなくても、ほかのアプリの結果は返す", async () => {
  const records = pds(
    {
      [OWNER]: {
        "com.suibari.ankiat.deck": [deck("d1", "英単語", 2)],
        "com.suibari.atsumeat.sticker": [{ rkey: "s", value: { obtainedAt: daysAgo(1) } }],
      },
    },
    ["com.suibari.atsumeat.sticker"],
  );
  assert.deepEqual(await detectApps(actor, NOW, PROFILE_APPS, contextOf(records)), {
    lastUsed: { ankiat: daysAgo(2) },
    failed: ["atsumeat"],
  });
});

const CONFIG = "com.suibari.meyasuat.config";
const ANSWER = "com.suibari.meyasuat.answer";
const QUESTION = "com.suibari.meyasuat.question";
const messageId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const config = [{ rkey: "self", value: { createdAt: daysAgo(300) } }];
const answer = (n: number, age: number, extra: object = {}) => ({
  rkey: `a${n}`,
  value: {
    question: `質問${n}`,
    answer: `回答${n}`,
    url: `https://meyasuat.suibari.com/u/old.test/m/${messageId(n)}`,
    createdAt: daysAgo(age),
    ...extra,
  },
});
const questionRef = (rkey: string, cid: string) => ({
  subject: ASKER,
  questionRef: { uri: `at://${ASKER}/${QUESTION}/${rkey}`, cid },
});

test("めやすあっと：最新の回答を、今のハンドルの質問箱のリンクと一緒に返す", async () => {
  const box = "https://meyasuat.suibari.com/u/owner.test";
  assert.deepEqual(
    await readApp("meyasuat", {
      [OWNER]: { [CONFIG]: config, [ANSWER]: [answer(1, 5), answer(2, 2)] },
    }),
    {
      usedAt: daysAgo(2),
      content: {
        href: `${box}/m/${messageId(2)}`,
        lead: { label: { ja: "質問", en: "Question" }, text: "質問2" },
        body: { label: { ja: "回答", en: "Answer" }, text: "回答2" },
        link: { text: { ja: "質問箱を開く", en: "Open question box" }, url: box },
      },
    },
  );
});

test("めやすあっと：未回答の質問は読まず、箱の設定だけの人は使っているとみなさない", async () => {
  const records = pds({
    [OWNER]: {
      [CONFIG]: config,
      [QUESTION]: [{ rkey: "q", value: { text: "未回答の質問" } }],
    },
  });
  assert.deepEqual(await detectApps(actor, NOW, PROFILE_APPS, contextOf(records)), {
    lastUsed: {},
    failed: [],
  });
  assert.ok(!records.read.includes(QUESTION));
});

test("めやすあっと：箱を閉じた人は、回答が残っていても出さない", async () => {
  assert.equal(
    await readApp("meyasuat", { [OWNER]: { [ANSWER]: [answer(1, 1)] } }),
    undefined,
  );
});

test("めやすあっと：記名の質問が確かめられれば出し、質問した人の情報は含めない", async () => {
  const use = await readApp("meyasuat", {
    [OWNER]: {
      [CONFIG]: config,
      [ANSWER]: [answer(1, 1, questionRef("q1", "cid-1"))],
    },
    [ASKER]: { [QUESTION]: [{ rkey: "q1", cid: "cid-1", value: { text: "元の質問" } }] },
  });
  assert.equal(use?.content?.lead?.text, "元の質問");
  assert.doesNotMatch(JSON.stringify(use), /asker/);
});

test("めやすあっと：取り下げ・書き換えのあった質問は飛ばして、次の回答を出す", async () => {
  const use = await readApp("meyasuat", {
    [OWNER]: {
      [CONFIG]: config,
      [ANSWER]: [
        answer(1, 1, questionRef("deleted", "cid-1")),
        answer(2, 2, questionRef("edited", "cid-old")),
        answer(3, 3),
      ],
    },
    [ASKER]: { [QUESTION]: [{ rkey: "edited", cid: "cid-new", value: { text: "別の質問" } }] },
  });
  assert.equal(use?.content?.lead?.text, "質問3");
});

test("めやすあっと：90日より前・未来の日付・別サイトのURLの回答は使わない", async () => {
  assert.equal(
    await readApp("meyasuat", {
      [OWNER]: {
        [CONFIG]: config,
        [ANSWER]: [
          answer(1, 91),
          answer(2, -30),
          answer(3, 1, { url: `https://evil.example/u/owner.test/m/${messageId(3)}` }),
        ],
      },
    }),
    undefined,
  );
});

const CHARACTER = "com.suibari.attrpg.character";
const RESULT = "com.suibari.attrpg.result";
const character = (rkey: string, name: string, age: number, extra: object = {}) => ({
  rkey,
  value: { name, job: "detective", createdAt: daysAgo(age), ...extra },
});
const memberOf = (rkey: string, did = OWNER) => ({ uri: `at://${did}/${CHARACTER}/${rkey}` });

test("あっとTRPG：最近の冒険にいた自分の公開キャラと結果を返し、題は英語に入れない", async () => {
  assert.deepEqual(
    await readApp("attrpg", {
      [OWNER]: {
        [CHARACTER]: [
          character("new", "新しいキャラ", 1),
          character("old", "ベテラン", 200, {
            avatar: { $type: "blob", ref: { $link: "bafyicon" } },
          }),
        ],
        [RESULT]: [
          {
            rkey: "r1",
            value: {
              result: "clear",
              clear: [memberOf("friend", ASKER), memberOf("old")],
              gameover: [],
              intro: "廃校の夜",
              createdAt: daysAgo(3),
            },
          },
        ],
      },
    }),
    {
      usedAt: daysAgo(1),
      content: {
        href: `https://attrpg.suibari.com/c/${OWNER}/old`,
        avatar: { name: "ベテラン", url: `/api/blob/${encodeURIComponent(OWNER)}/bafyicon` },
        title: "ベテラン",
        note: { ja: "探偵", en: "Detective" },
        caption: {
          ja: "最近の冒険：生還「廃校の夜」",
          en: "Latest adventure: Survived",
        },
      },
    },
  );
});

test("あっとTRPG：公開キャラのいない冒険の結果は使わない", async () => {
  const privateRun = {
    rkey: "r1",
    value: { result: "gameover", clear: [], gameover: [memberOf("friend", ASKER)], createdAt: daysAgo(1) },
  };
  const readGame = (repo: Repo) => readApp("attrpg", { [OWNER]: repo });
  // 公開キャラがいれば、そのキャラだけを出す。
  const game = await readGame({ [CHARACTER]: [character("c", "表のキャラ", 10)], [RESULT]: [privateRun] });
  assert.equal(game?.content?.caption, undefined);
  assert.equal(game?.usedAt, daysAgo(10));
  // 公開キャラが最近使われていなければ、非公開の冒険を根拠に「使っている」としない。
  assert.equal(
    await readGame({ [CHARACTER]: [character("c", "表のキャラ", 200)], [RESULT]: [privateRun] }),
    undefined,
  );
  assert.equal(await readGame({ [RESULT]: [privateRun] }), undefined);
});

test("あっとTRPG：編集が最近なら使っているとみなし、知らない職業は出さない", async () => {
  const game = await readApp("attrpg", {
    [OWNER]: {
      [CHARACTER]: [character("c", "キャラ", 200, { updatedAt: daysAgo(5), job: "constructor" })],
    },
  });
  assert.equal(game?.usedAt, daysAgo(5));
  assert.equal(game?.content?.note, undefined);
});

const SHARE = "com.suibari.nowplayingat.share";
const PLAY = "fm.teal.feed.play";
const POST = "app.bsky.feed.post";
const share = (n: number, age: number, extra: object = {}) => ({
  rkey: `s${n}`,
  value: {
    subject: { uri: `at://${OWNER}/${PLAY}/p${n}`, cid: `play-${n}` },
    postUri: `at://${OWNER}/${POST}/b${n}`,
    createdAt: daysAgo(age),
    ...extra,
  },
});
const play = (n: number) => ({
  rkey: `p${n}`,
  cid: `play-${n}`,
  value: {
    trackName: `曲${n}`,
    artists: [{ artistName: "歌手A" }, { artistName: "歌手B" }],
    playedTime: daysAgo(0),
  },
});
const post = (n: number) => ({ rkey: `b${n}`, value: { text: "#なうぷれ" } });

test("なうぷれあっと：本人がBlueskyに投稿した最新の曲だけを返し、その投稿へつなぐ", async () => {
  assert.deepEqual(
    await readApp("nowplayingat", {
      [OWNER]: { [SHARE]: [share(2, 2), share(1, 5)], [PLAY]: [play(1), play(2)], [POST]: [post(1), post(2)] },
    }),
    {
      usedAt: daysAgo(2),
      content: {
        href: `https://bsky.app/profile/${OWNER}/post/b2`,
        title: "曲2",
        note: "歌手A, 歌手B",
      },
    },
  );
});

test("なうぷれあっと：再生しただけの曲と、投稿の無い記録は使わない", async () => {
  // 「再生履歴を表示しない」の人かどうかは分からないので、再生履歴は読みもしない。
  const records = pds({
    [OWNER]: { [PLAY]: [play(1)], [SHARE]: [share(1, 1, { postUri: undefined })] },
  });
  const { lastUsed } = await detectApps(actor, NOW, PROFILE_APPS, contextOf(records));
  assert.deepEqual(lastUsed, {});
  assert.ok(!records.read.includes(PLAY));
});

test("なうぷれあっと：消した投稿・他人の投稿・書き換わった再生・他人の再生を飛ばす", async () => {
  const use = await readApp("nowplayingat", {
    [OWNER]: {
      [SHARE]: [
        share(1, 1),
        share(2, 2, { postUri: `at://${ASKER}/${POST}/b2` }),
        share(3, 3, { subject: { uri: `at://${OWNER}/${PLAY}/p3`, cid: "old" } }),
        share(4, 4, { subject: { uri: `at://${ASKER}/${PLAY}/p4`, cid: "play-4" } }),
        share(5, 5),
      ],
      [PLAY]: [play(1), play(2), play(3), play(5)],
      [POST]: [post(3), post(4), post(5)],
    },
    [ASKER]: { [POST]: [post(2)], [PLAY]: [play(4)] },
  });
  assert.equal(use?.content?.title, "曲5");
});

test("なうぷれあっと：以前の形式の記録も、投稿があれば使う", async () => {
  const use = await readApp("nowplayingat", {
    [OWNER]: {
      "com.suibari.nowplayingat.history": [
        { rkey: "h1", value: { track: "昔の曲", artist: "歌手", postUri: `at://${OWNER}/${POST}/b1`, postedAt: daysAgo(3) } },
      ],
      [POST]: [post(1)],
    },
  });
  assert.deepEqual([use?.usedAt, use?.content?.title], [daysAgo(3), "昔の曲"]);
});

const DECK = "com.suibari.ankiat.deck";
function deck(rkey: string, name: string, age: number, extra: object = {}) {
  return { rkey, value: { name, cardCount: 20, createdAt: daysAgo(age), ...extra } };
}

test("AnkiAt：最近更新した公開デッキを3件まで、名前と枚数で返す", async () => {
  const use = await readApp("ankiat", {
    [OWNER]: {
      [DECK]: [
        deck("d1", "英単語", 9),
        deck("d2", "世界史", 200, { updatedAt: daysAgo(1), cardCount: 1 }),
        deck("d3", "化学", 5, { listed: true }),
        deck("d4", "古文", 8),
        deck("old", "古いデッキ", 120),
      ],
    },
  });
  assert.equal(use?.usedAt, daysAgo(1));
  assert.deepEqual(
    use?.content?.items?.map(({ text, note }) => [text, note]),
    [
      ["世界史", { ja: "1枚", en: "1 card" }],
      ["化学", { ja: "20枚", en: "20 cards" }],
      ["古文", { ja: "20枚", en: "20 cards" }],
    ],
  );
  assert.equal(use?.content?.items?.[0].href, `https://ankiat.suibari.com/deck/${OWNER}/d2`);
});

test("AnkiAt：一覧に出さないデッキは判定にも使わず、回答履歴は読まない", async () => {
  const records = pds({
    [OWNER]: {
      [DECK]: [
        deck("hidden", "秘密のデッキ", 1, { listed: false }),
        deck("odd", "不正な値", 1, { listed: "false" }),
        deck("empty", "空のデッキ", 1, { cardCount: 0 }),
      ],
      "com.suibari.ankiat.reviewLog": [{ rkey: "r", value: { createdAt: daysAgo(0) } }],
      "com.suibari.ankiat.subscription": [{ rkey: "s", value: { createdAt: daysAgo(0) } }],
    },
  });
  assert.deepEqual(await detectApps(actor, NOW, PROFILE_APPS, contextOf(records)), {
    lastUsed: {},
    failed: [],
  });
  assert.deepEqual(records.read, [DECK]);
});

const TEAM = "com.suibari.dasenat.team";
const POSITIONS = ["C", "1B", "2B", "3B", "SS", "LF", "CF", "RF", "DH"];
const player = (n: number) => `did:plc:player${"abcdefghij"[n]}`;
const team = (extra: object = {}) => [
  {
    rkey: "self",
    value: {
      name: "なぎさベアーズ",
      batters: POSITIONS.map((pos, index) => ({ did: player(index), pos })),
      pitcher: { did: player(9) },
      updatedAt: daysAgo(4),
      createdAt: daysAgo(30),
      ...extra,
    },
  },
];
/** Bluesky の公開 API だけを差し替える。 */
const withBluesky = async <T>(
  reply: () => Response,
  run: () => Promise<T>,
): Promise<T> => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => reply()) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
};

test("だせんあっと：打線と投手を返し、見せてはいけない人の名前とDIDは含めない", async () => {
  const profiles = Array.from({ length: 10 }, (_, n) => ({
    did: player(n),
    handle: `p${n}.test`,
    displayName: n === 1 ? "" : `選手${n}`,
    labels: n === 2 ? [{ val: "!no-unauthenticated" }] : [],
  })).filter((_, n) => n !== 3);
  const use = await withBluesky(
    () => Response.json({ profiles }),
    () => readApp("dasenat", { [OWNER]: { [TEAM]: team() } }),
  );
  assert.equal(use?.usedAt, daysAgo(4));
  assert.equal(use?.content?.title, "なぎさベアーズ");
  assert.equal(use?.content?.layout, "grid");
  assert.equal(use?.content?.href, `https://dasenat.suibari.com/team/${OWNER}`);
  const hidden = { ja: "名前非表示", en: "Name hidden" };
  assert.deepEqual(
    use?.content?.items?.map(({ text }) => text),
    ["選手0", "p1.test", hidden, hidden, "選手4", "選手5", "選手6", "選手7", "選手8", "選手9"],
  );
  assert.deepEqual(use?.content?.items?.[0].label, { ja: "1 捕", en: "1 C" });
  assert.deepEqual(use?.content?.items?.[9].label, { ja: "投", en: "P" });
  assert.doesNotMatch(JSON.stringify(use), /did:plc:player/);
});

test("だせんあっと：名前を引けないときはチーム名だけにする", async () => {
  const use = await withBluesky(
    () => new Response("down", { status: 503 }),
    () => readApp("dasenat", { [OWNER]: { [TEAM]: team() } }),
  );
  assert.equal(use?.content?.title, "なぎさベアーズ");
  assert.equal(use?.content?.items, undefined);
});

test("だせんあっと：形の崩れたチームと古いチームは使わず、判定では名前を引かない", async () => {
  for (const extra of [
    { updatedAt: daysAgo(91) },
    { name: " " },
    { batters: [] },
    { batters: POSITIONS.map((_, index) => ({ did: player(index), pos: "C" })) },
    { batters: POSITIONS.map((pos) => ({ did: "not-a-did", pos })) },
  ])
    assert.equal(
      await readApp("dasenat", { [OWNER]: { [TEAM]: team(extra) } }),
      undefined,
      JSON.stringify(extra).slice(0, 60),
    );
  const detection = await withBluesky(
    () => assert.fail("判定で Bluesky を呼んだ"),
    () =>
      detectApps(actor, NOW, PROFILE_APPS, contextOf(pds({ [OWNER]: { [TEAM]: team() } }))),
  );
  assert.deepEqual(detection, { lastUsed: { dasenat: daysAgo(4) }, failed: [] });
});

test("Blueskyの名前：同じ人は1回だけ問い合わせる", async () => {
  let asked: string[] = [];
  await blueskyNames([ASKER, ASKER, OWNER], (async (url: URL) => {
    asked = url.searchParams.getAll("actors");
    return Response.json({ profiles: [] });
  }) as unknown as typeof fetch);
  assert.deepEqual(asked, [ASKER, OWNER]);
});

test("あつめあっと：最近のシールか交換があれば、中身なしで出す", async () => {
  const sticker = (age: number) => [{ rkey: "s", value: { obtainedAt: daysAgo(age), name: "他の人の絵" } }];
  const trade = [{ rkey: "t", value: { createdAt: daysAgo(6) } }];
  const read = (repo: Repo) => readApp("atsumeat", { [OWNER]: repo });
  const STICKER = "com.suibari.atsumeat.sticker";
  assert.deepEqual(await read({ [STICKER]: sticker(3) }), { usedAt: daysAgo(3), content: undefined });
  assert.equal(
    (await read({ [STICKER]: sticker(300), "com.suibari.atsumeat.transaction": trade }))?.usedAt,
    daysAgo(6),
  );
  assert.equal(await read({ [STICKER]: sticker(300) }), undefined);
});

test("表示しない設定は真偽値だけを受け付け、PDSへ移した人からも受け付ける", () => {
  assert.equal(parseShowProfileApps(undefined), undefined);
  assert.equal(parseShowProfileApps(false), false);
  assert.throws(() => parseShowProfileApps("false"), /showProfileApps/);
  assert.deepEqual(movedPreferenceFields({ showProfileApps: false }), []);
});
