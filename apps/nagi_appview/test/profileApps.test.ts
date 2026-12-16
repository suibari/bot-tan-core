import assert from "node:assert/strict";
import test from "node:test";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { detectApps, readAttrpg, readMeyasuat } = await import(
  "../src/services/profileApps.js"
);
const { parseShowProfileApps } = await import("../src/queries/preferences.js");
const { movedPreferenceFields } = await import("../src/privateSpace/guard.js");

const NOW = new Date("2026-12-16T00:00:00Z");
const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();
const OWNER = "did:plc:owner";
const ASKER = "did:plc:asker";
const actor = { did: OWNER, handle: "owner.test", pdsUrl: "https://pds.test" };
const resolvePds = async () => new URL("https://asker-pds.test");

type Repo = Record<string, { rkey: string; cid?: string; value: any }[]>;
/** 公開 PDS の代わり。読んだコレクションを記録する。 */
const pds = (repos: Record<string, Repo>) => {
  const read: string[] = [];
  const all = (did: string, collection: string) =>
    (repos[did]?.[collection] ?? []).map(({ rkey, cid, value }) => ({
      uri: `at://${did}/${collection}/${rkey}`,
      cid,
      value,
    }));
  return {
    read,
    collections: async (_pds: string, did: string) =>
      Object.keys(repos[did] ?? {}),
    list: async (_pds: string, did: string, collection: string, limit: number) => {
      read.push(collection);
      return all(did, collection).slice(0, limit);
    },
    get: async (_pds: string, did: string, collection: string, rkey: string) =>
      all(did, collection).find(({ uri }) => uri.endsWith(`/${rkey}`)),
  };
};

const CONFIG = "com.suibari.meyasuat.config";
const ANSWER = "com.suibari.meyasuat.answer";
const QUESTION = "com.suibari.meyasuat.question";
const CHARACTER = "com.suibari.attrpg.character";
const RESULT = "com.suibari.attrpg.result";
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
const readBox = (repos: Record<string, Repo>) => {
  const records = pds(repos);
  return readMeyasuat(actor, Object.keys(repos[OWNER]), NOW, records, resolvePds);
};

test("めやすあっと：最新の回答を、今のハンドルの質問箱のリンクと一緒に返す", async () => {
  const view = await readBox({
    [OWNER]: { [CONFIG]: config, [ANSWER]: [answer(1, 5), answer(2, 2)] },
  });
  assert.deepEqual(view, {
    id: "meyasuat",
    boxUrl: "https://meyasuat.suibari.com/u/owner.test",
    url: `https://meyasuat.suibari.com/u/owner.test/m/${messageId(2)}`,
    question: "質問2",
    answer: "回答2",
    createdAt: daysAgo(2),
  });
});

test("めやすあっと：未回答の質問は読まず、箱の設定だけの人は使っているとみなさない", async () => {
  const repos = {
    [OWNER]: {
      [CONFIG]: config,
      [QUESTION]: [{ rkey: "q", value: { text: "未回答の質問" } }],
    },
  };
  const records = pds(repos);
  assert.deepEqual(await detectApps(actor, NOW, records, resolvePds), {});
  assert.ok(!records.read.includes(QUESTION));
});

test("めやすあっと：箱を閉じた人は、回答が残っていても出さない", async () => {
  assert.equal(await readBox({ [OWNER]: { [ANSWER]: [answer(1, 1)] } }), undefined);
});

test("めやすあっと：記名の質問が確かめられれば出し、質問した人の情報は含めない", async () => {
  const view = await readBox({
    [OWNER]: {
      [CONFIG]: config,
      [ANSWER]: [answer(1, 1, questionRef("q1", "cid-1"))],
    },
    [ASKER]: { [QUESTION]: [{ rkey: "q1", cid: "cid-1", value: { text: "元の質問" } }] },
  });
  assert.equal(view?.question, "元の質問");
  assert.doesNotMatch(JSON.stringify(view), /asker/);
});

test("めやすあっと：取り下げ・書き換えのあった質問は飛ばして、次の回答を出す", async () => {
  const view = await readBox({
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
  assert.equal(view?.question, "質問3");
});

test("めやすあっと：90日より前・未来の日付・別サイトのURLの回答は使わない", async () => {
  const view = await readBox({
    [OWNER]: {
      [CONFIG]: config,
      [ANSWER]: [
        answer(1, 91),
        answer(2, -30),
        answer(3, 1, { url: `https://evil.example/u/owner.test/m/${messageId(3)}` }),
      ],
    },
  });
  assert.equal(view, undefined);
});

const character = (rkey: string, name: string, age: number, extra: object = {}) => ({
  rkey,
  value: { name, job: "detective", createdAt: daysAgo(age), ...extra },
});
const memberOf = (rkey: string, did = OWNER) => ({ uri: `at://${did}/${CHARACTER}/${rkey}` });
const readGame = (repo: Repo) =>
  readAttrpg(actor, Object.keys(repo), NOW, pds({ [OWNER]: repo }));

test("あっとTRPG：最近の冒険にいた自分の公開キャラと結果を返す", async () => {
  const game = await readGame({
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
  });
  assert.deepEqual(game, {
    lastUsed: daysAgo(1),
    view: {
      id: "attrpg",
      character: {
        name: "ベテラン",
        job: "detective",
        avatar: `/api/blob/${encodeURIComponent(OWNER)}/bafyicon`,
        url: `https://attrpg.suibari.com/c/${OWNER}/old`,
      },
      result: { outcome: "clear", intro: "廃校の夜", createdAt: daysAgo(3) },
    },
  });
});

test("あっとTRPG：公開キャラのいない冒険の結果は使わない", async () => {
  const privateRun = {
    rkey: "r1",
    value: { result: "gameover", clear: [], gameover: [memberOf("friend", ASKER)], createdAt: daysAgo(1) },
  };
  // 公開キャラがいれば、そのキャラだけを出す。
  const game = await readGame({ [CHARACTER]: [character("c", "表のキャラ", 10)], [RESULT]: [privateRun] });
  assert.equal(game?.view.result, undefined);
  assert.equal(game?.lastUsed, daysAgo(10));
  // 公開キャラが最近使われていなければ、非公開の冒険を根拠に「使っている」としない。
  assert.equal(
    await readGame({ [CHARACTER]: [character("c", "表のキャラ", 200)], [RESULT]: [privateRun] }),
    undefined,
  );
  assert.equal(await readGame({ [RESULT]: [privateRun] }), undefined);
});

test("あっとTRPG：作ったのが古くても、編集が最近なら使っているとみなす", async () => {
  const game = await readGame({
    [CHARACTER]: [character("c", "キャラ", 200, { updatedAt: daysAgo(5) })],
  });
  assert.equal(game?.lastUsed, daysAgo(5));
});

test("表示しない設定は真偽値だけを受け付け、PDSへ移した人からも受け付ける", () => {
  assert.equal(parseShowProfileApps(undefined), undefined);
  assert.equal(parseShowProfileApps(false), false);
  assert.throws(() => parseShowProfileApps("false"), /showProfileApps/);
  assert.deepEqual(movedPreferenceFields({ showProfileApps: false }), []);
});
