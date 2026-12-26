import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

// 使い捨ての専用 DB でだけ走らせる。
//   NAGI_ACTOR_APPS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5433/nagi_actor_apps_test
const testUrl = process.env.NAGI_ACTOR_APPS_TEST_DATABASE_URL;
if (testUrl) assert.equal(new URL(testUrl).pathname, "/nagi_actor_apps_test");
process.env.DATABASE_URL =
  testUrl ?? "postgres://user:pass@localhost:5432/nagi_actor_apps_test";
process.env.NAGI_BOT_DID = "did:plc:bot";

const database = await import("@bsky-affirmative-bot/database");
const { client } = database;
const { getTableConfig, PgTable } = await import("drizzle-orm/pg-core");
const { is } = await import("drizzle-orm");
const {
  getActiveApps,
  getProfileAppSettings,
  getProfileApps,
  putProfileAppChoice,
  putShowProfileApps,
} = await import("../src/services/profileApps.js");
const { actorAppsTick, requestAppsCheck, requestedAppsTick, selectDueActors } =
  await import("../src/ingest/actorAppsWorker.js");
const { createPublicApp } = await import("../src/app.js");

const skip = testUrl ? false : "NAGI_ACTOR_APPS_TEST_DATABASE_URL が未設定";
const quote = (id: string) => '"' + id.replaceAll('"', '""') + '"';
const ALICE = "did:plc:alice";
const NOW = new Date("2026-12-16T00:00:00Z");
const ids = async (did: string, now: Date) =>
  (await getActiveApps(did, now)).map(({ id }) => id);
const found = (lastUsed: Record<string, string>, failed: string[] = []) => ({
  lastUsed,
  failed,
});
const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();

before(async () => {
  if (!testUrl) return;
  await client`create extension if not exists vector`;
  for (const table of Object.values(database)) {
    if (!is(table, PgTable)) continue;
    const { schema = "public", name, columns } = getTableConfig(table);
    await client.unsafe(`create schema if not exists ${quote(schema)}`);
    await client.unsafe(`drop table if exists ${quote(schema)}.${quote(name)} cascade`);
    if (name === "actor_apps") continue;
    await client.unsafe(
      `create table ${quote(schema)}.${quote(name)} (${columns
        .map((c) => `${quote(c.name)} ${"enum" in c ? "text" : c.getSQLType()}`)
        .join(", ")})`,
    );
  }
  await client`create unique index on nagi.indexer_requests (kind, subject)`;
  // この機能の表だけは、移行ファイルそのもので作る。
  for (const file of ["0119_actor_apps.sql", "0120_actor_apps_choices.sql"])
    await client.unsafe(
      await readFile(
        new URL(`../../../packages/database/drizzle/${file}`, import.meta.url),
        "utf8",
      ),
    );
});
after(() => client.end());

beforeEach(async () => {
  if (!testUrl) return;
  await client`truncate nagi.actors, nagi.registrations, nagi.actor_apps, nagi.indexer_requests, nagi.posts, nagi.reactions, nagi.operator_actions`;
  await client`insert into nagi.actors (did, handle, pds_url, status) values (${ALICE}, 'alice.test', 'https://pds.test', 'active')`;
  await client`insert into nagi.registrations (did, registered_at, terms_version) values (${ALICE}, now(), 'test')`;
  // 定期の巡回は直近に活動した人だけを見る（#411）。ALICE は NOW に活動していることにする。
  await react(ALICE, NOW);
});

let reactionSeq = 0;
/** did が at にリアクションした（取り込みも同時刻）。indexedAt を変えれば取り込みだけずらせる。 */
const react = async (did: string, at: Date, indexedAt: Date = at) => {
  const n = reactionSeq++;
  await client`insert into nagi.reactions (uri, cid, did, subject_uri, emoji, emoji_key, created_at, indexed_at)
    values (${`at://${did}/com.suibari.nagi.reaction/${n}`}, 'cid', ${did}, ${`at://did:plc:other/p/${n}`},
      '👍', '👍', ${at.toISOString()}, ${indexedAt.toISOString()})`;
};

const diary = async (
  rkey: string,
  age: number,
  opts: { labels?: string[]; deleted?: boolean; unmoderated?: boolean; indexedAge?: number } = {},
) => {
  const record = { trilines: { lines: [{ text: `${rkey}の1行目`, imageIndex: 0 }, { text: "2行目" }] } };
  const images = [{ image: { ref: { $link: "bafyimage" } }, alt: "空" }];
  await client`insert into nagi.posts
    (uri, cid, did, text, record_json, embed_images, kossori, record_created_at, indexed_at,
     moderation_version, moderation_labels, self_labels, deleted_at)
    values (${`at://${ALICE}/com.suibari.trilinesat.diary/${rkey}`}, 'cid', ${ALICE}, '本文',
      ${JSON.stringify(record)}::jsonb, ${JSON.stringify(images)}::jsonb, false, ${daysAgo(age)}, ${daysAgo(opts.indexedAge ?? age)},
      ${opts.unmoderated ? null : "v1"}, ${opts.labels ?? []}, ${[]}, ${opts.deleted ? daysAgo(0) : null})`;
};

test("3行日記は、Nagiに公開した直近90日の最新の日記を返す", { skip }, async () => {
  await diary("old", 20);
  await diary("new", 3);
  assert.deepEqual(await ids(ALICE, NOW), ["trilinesat"]);
  assert.deepEqual(await getProfileApps(ALICE, NOW), [
    {
      id: "trilinesat",
      name: { ja: "3行日記", en: "3 Lines diary" },
      url: "https://trilinesat.suibari.com",
      icon: "/api/app-icon/trilinesat",
      look: "paper",
      usedAt: daysAgo(3),
      content: {
        href: `https://trilinesat.suibari.com/entry/${ALICE}/new`,
        diaryUri: `at://${ALICE}/com.suibari.trilinesat.diary/new`,
        items: [
          {
            label: "1",
            text: "newの1行目",
            image: { url: `/api/blob/${encodeURIComponent(ALICE)}/bafyimage`, alt: "空" },
          },
          { label: "2", text: "2行目" },
        ],
      },
    },
  ]);
});

test("見せられない日記と古い日記は、使っている根拠にしない", { skip }, async () => {
  await diary("adult", 1, { labels: ["porn"] });
  await diary("deleted", 1, { deleted: true });
  await diary("pending", 1, { unmoderated: true });
  await diary("ancient", 91);
  await diary("future", -900, { indexedAge: 200 });
  await diary("hidden", 1);
  await client`insert into nagi.operator_actions (target_type, target_key, action)
    values ('post', ${`at://${ALICE}/com.suibari.trilinesat.diary/hidden`}, 'hide')`;
  assert.deepEqual(await ids(ALICE, NOW), []);
});

test("判定は登録済みの人だけを対象に保存し、読めなければ前の結果を残す", { skip }, async () => {
  await client`insert into nagi.actors (did, handle, pds_url, status) values ('did:plc:stranger', 's.test', 'https://pds.test', 'active')`;
  const seen: string[] = [];
  const detect = async ({ did }: { did: string }) => {
    seen.push(did);
    return found({ meyasuat: daysAgo(10), attrpg: daysAgo(2) });
  };
  assert.equal(await actorAppsTick(NOW, detect), 1);
  assert.deepEqual(seen, [ALICE]);
  assert.deepEqual(await ids(ALICE, NOW), ["attrpg", "meyasuat"]);
  // 見直しの間隔が来るまでは選ばない。
  assert.deepEqual(await selectDueActors(NOW), []);

  const later = new Date(NOW.getTime() + 7 * 60 * 60_000);
  assert.equal(
    await actorAppsTick(later, async () => {
      throw new Error("PDS is down");
    }),
    1,
  );
  assert.deepEqual(await ids(ALICE, later), ["attrpg", "meyasuat"]);
  assert.deepEqual(await selectDueActors(later), []);

  // 判定し直さなくても、90日を過ぎたものから消える。
  const muchLater = new Date(NOW.getTime() + 85 * 86_400_000);
  assert.deepEqual(await ids(ALICE, muchLater), ["attrpg"]);

  // 読めて何も無ければ消える。
  await react(ALICE, muchLater);
  await actorAppsTick(muchLater, async () => found({}));
  assert.deepEqual(await ids(ALICE, NOW), []);
});

test("読めなかったアプリだけ前の判定を残し、登録に無いアプリは返さない", { skip }, async () => {
  await actorAppsTick(NOW, async () =>
    found({ meyasuat: daysAgo(10), attrpg: daysAgo(2), retired: daysAgo(1) }),
  );
  const later = new Date(NOW.getTime() + 7 * 60 * 60_000);
  await actorAppsTick(later, async () => found({ ankiat: daysAgo(1) }, ["meyasuat"]));
  assert.deepEqual(await ids(ALICE, later), ["ankiat", "meyasuat"]);
  await actorAppsTick(new Date(later.getTime() + 7 * 60 * 60_000), async () =>
    found({ retired: daysAgo(1) }),
  );
  assert.deepEqual(await ids(ALICE, later), []);
});

test("判定の途中で退会した人の行を作り直さない", { skip }, async () => {
  await actorAppsTick(NOW, async () => {
    await client`delete from nagi.registrations where did = ${ALICE}`;
    return found({ attrpg: daysAgo(1) });
  });
  const rows = await client`select * from nagi.actor_apps`;
  assert.equal(rows.length, 0);
});

const requested = async () =>
  (await client`select subject from nagi.indexer_requests where kind = 'actor_apps' order by subject`).map(
    ({ subject }) => subject,
  );
const secondsLater = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000);

test("開かれた人の判定が1分より古ければ依頼を積み、定期の巡回を待たずにやり直す", { skip }, async () => {
  await requestAppsCheck(ALICE, NOW);
  await requestAppsCheck(ALICE, NOW);
  assert.deepEqual(await requested(), [ALICE]);
  // 依頼の無い人は、未判定でもここでは見ない。
  await client`insert into nagi.actors (did, handle, pds_url, status) values ('did:plc:bob', 'bob.test', 'https://pds.test', 'active')`;
  await client`insert into nagi.registrations (did, registered_at, terms_version) values ('did:plc:bob', now(), 'test')`;
  assert.equal(await requestedAppsTick(() => NOW, async () => found({ ankiat: daysAgo(2) })), 1);
  assert.deepEqual(await requested(), []);
  assert.deepEqual(await ids(ALICE, NOW), ["ankiat"]);

  await requestAppsCheck(ALICE, secondsLater(59));
  assert.deepEqual(await requested(), []);
  await requestAppsCheck(ALICE, secondsLater(61));
  assert.equal(
    await requestedAppsTick(() => secondsLater(61), async () =>
      found({ ankiat: daysAgo(2), nowplayingat: daysAgo(0) }),
    ),
    1,
  );
  assert.deepEqual(await ids(ALICE, secondsLater(61)), ["nowplayingat", "ankiat"]);
});

test("判定済みになった依頼は読み直さず、何人分あっても1回で片付ける", { skip }, async () => {
  await requestAppsCheck(ALICE, NOW);
  await actorAppsTick(NOW, async () => found({}));
  assert.equal(await requestedAppsTick(() => secondsLater(1), async () => assert.fail("読み直した")), 0);
  assert.deepEqual(await requested(), []);

  const others = Array.from({ length: 12 }, (_, n) => `did:plc:other${String(n).padStart(2, "0")}`);
  for (const did of others) {
    await client`insert into nagi.actors (did, handle, pds_url, status) values (${did}, ${did}, 'https://pds.test', 'active')`;
    await client`insert into nagi.registrations (did, registered_at, terms_version) values (${did}, now(), 'test')`;
    await requestAppsCheck(did, NOW);
  }
  assert.equal(await requestedAppsTick(() => NOW, async () => found({})), 12);
});

test("登録の無い人と、表示しない設定の人は、開かれても依頼を積まない", { skip }, async () => {
  await client`insert into nagi.actors (did, handle, pds_url, status) values ('did:plc:stranger', 's.test', 'https://pds.test', 'active')`;
  await requestAppsCheck("did:plc:stranger", NOW);
  await putShowProfileApps(ALICE, false);
  await requestAppsCheck(ALICE, NOW);
  assert.deepEqual(await requested(), []);
});

test("重なった判定では、後から始めたほうの結果を残す", { skip }, async () => {
  await actorAppsTick(NOW, async () => {
    await actorAppsTick(secondsLater(5), async () => found({ nowplayingat: daysAgo(0) }));
    return found({ ankiat: daysAgo(2) });
  });
  assert.deepEqual(await ids(ALICE, secondsLater(5)), ["nowplayingat"]);
});

test("getProfile は保存済みの判定で返してから依頼を積み、続きの読み込みでは積まない", { skip }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const open = async (query: string) => {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.getProfile?actor=${encodeURIComponent(ALICE)}${query}`,
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const cursor = Buffer.from(JSON.stringify([NOW.toISOString(), "at://x"])).toString("base64url");
    await open(`&cursor=${cursor}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(await requested(), []);
    assert.equal((await open("")).profile.apps, undefined);
    for (let tries = 0; tries < 40 && !(await requested()).length; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await requested(), [ALICE]);
  } finally {
    server.close();
  }
});

test("表示しない設定にすると、中身もアイコンも返さず判定もしない", { skip }, async () => {
  await diary("new", 1);
  await actorAppsTick(NOW, async () => found({ attrpg: daysAgo(1) }));
  assert.equal((await getProfileAppSettings(ALICE)).showProfileApps, true);
  await putShowProfileApps(ALICE, false);
  assert.equal((await getProfileAppSettings(ALICE)).showProfileApps, false);
  assert.deepEqual(await ids(ALICE, NOW), []);
  assert.deepEqual(await getProfileApps(ALICE, NOW), []);
  const later = new Date(NOW.getTime() + 7 * 60 * 60_000);
  assert.deepEqual(await selectDueActors(later), []);
  await putShowProfileApps(ALICE, true);
  assert.deepEqual(await ids(ALICE, NOW), ["trilinesat", "attrpg"]);
});

test("getProfileApps は認証なしで呼べて、actor が無ければ 400", { skip }, async () => {
  const server = createPublicApp().listen(0, "127.0.0.1");
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/xrpc/com.suibari.nagi.getProfileApps`;
    assert.equal((await fetch(base)).status, 400);
    const response = await fetch(`${base}?actor=${encodeURIComponent(ALICE)}`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { apps: [] });
    // getProfile も同じ判定を載せる。実時刻で引くので、日付は now() で入れる。
    await client`insert into nagi.actor_apps (did, last_used) values (${ALICE}, ${JSON.stringify({ meyasuat: new Date().toISOString() })}::jsonb)`;
    const profile = await fetch(
      base.replace("getProfileApps", "getProfile") + `?actor=${encodeURIComponent(ALICE)}&limit=1`,
    );
    assert.equal(profile.status, 200);
    assert.deepEqual((await profile.json()).profile.apps, [
      {
        id: "meyasuat",
        name: { ja: "めやすあっと", en: "MeyasuAt" },
        url: "https://meyasuat.suibari.com",
        icon: "/api/app-icon/meyasuat",
        look: "letter",
      },
    ]);
  } finally {
    server.close();
  }
});

test("ほかの開発元のアプリは、選ぶまで本人の設定にだけ候補として出す", { skip }, async () => {
  const optional = async (now = NOW) =>
    (await getProfileAppSettings(ALICE, now)).profileAppChoices.flatMap(
      ({ id, optional, shown }) => (optional ? [[id, shown]] : []),
    );
  assert.deepEqual(await optional(), []);
  await actorAppsTick(NOW, async () =>
    found({ tangled: daysAgo(1), "standard-blog": daysAgo(4), ankiat: daysAgo(2) }),
  );
  assert.deepEqual(await ids(ALICE, NOW), ["ankiat"]);
  assert.deepEqual(await optional(), [["standard-blog", false], ["tangled", false]]);

  // 1つずつ選ぶ。同じ操作を繰り返しても、ほかの選択を消さない。
  await Promise.all([
    putProfileAppChoice(ALICE, { id: "tangled", shown: true }),
    putProfileAppChoice(ALICE, { id: "standard-blog", shown: true }),
  ]);
  await putProfileAppChoice(ALICE, { id: "tangled", shown: true });
  assert.deepEqual(await ids(ALICE, NOW), ["tangled", "ankiat", "standard-blog"]);
  await putProfileAppChoice(ALICE, { id: "standard-blog", shown: false });
  assert.deepEqual(await ids(ALICE, NOW), ["tangled", "ankiat"]);

  // 判定し直しても選択は残り、使わなくなったアプリは設定にだけ残る。
  const later = new Date(NOW.getTime() + 100 * 86_400_000);
  await react(ALICE, later);
  await actorAppsTick(later, async () => found({}));
  assert.deepEqual(await ids(ALICE, later), []);
  assert.deepEqual(await optional(later), [["tangled", true]]);
});

test("何も判定していない人も選択を保存でき、全体を止めても選択は残る", { skip }, async () => {
  await putProfileAppChoice(ALICE, { id: "tangled", shown: true });
  await putShowProfileApps(ALICE, false);
  const settings = await getProfileAppSettings(ALICE, NOW);
  assert.equal(settings.showProfileApps, false);
  assert.deepEqual(settings.profileAppChoices.map(({ id }) => id), ["tangled"]);
  await client`update nagi.actor_apps set last_used = ${JSON.stringify({ tangled: daysAgo(1) })}::jsonb`;
  assert.deepEqual(await ids(ALICE, NOW), []);
  await putShowProfileApps(ALICE, true);
  assert.deepEqual(await ids(ALICE, NOW), ["tangled"]);
});

test("姉妹アプリは既定で出し、1つずつ止めて戻せる", { skip }, async () => {
  const choices = async (now = NOW) =>
    (await getProfileAppSettings(ALICE, now)).profileAppChoices.map(
      ({ id, shown }) => [id, shown],
    );
  await diary("new", 3);
  await actorAppsTick(NOW, async () =>
    found({ meyasuat: daysAgo(1), attrpg: daysAgo(2) }),
  );
  // 使っていないアプリは並べない。
  assert.deepEqual(await choices(), [["trilinesat", true], ["meyasuat", true], ["attrpg", true]]);

  // PDS を読むアプリも、Nagi の DB だけで分かるアプリも止められる。
  await Promise.all([
    putProfileAppChoice(ALICE, { id: "meyasuat", shown: false }),
    putProfileAppChoice(ALICE, { id: "trilinesat", shown: false }),
  ]);
  assert.deepEqual(await ids(ALICE, NOW), ["attrpg"]);
  assert.deepEqual((await getProfileApps(ALICE, NOW)).map(({ id }) => id), ["attrpg"]);
  assert.deepEqual(await choices(), [["trilinesat", false], ["meyasuat", false], ["attrpg", true]]);

  // 判定し直しても止めたまま。使わなくなっても、止めたものだけは設定に残す。
  const later = new Date(NOW.getTime() + 100 * 86_400_000);
  await react(ALICE, later);
  await actorAppsTick(later, async () => found({}));
  assert.deepEqual(await choices(later), [["trilinesat", false], ["meyasuat", false]]);

  await putProfileAppChoice(ALICE, { id: "trilinesat", shown: true });
  assert.deepEqual(await ids(ALICE, NOW), ["trilinesat"]);
  assert.deepEqual(await choices(later), [["meyasuat", false]]);
});

// #411: 定期の巡回は、直近1ヶ月（NAGI_ACTIVITY_WINDOW）に活動した人だけを見る。
const register = async (did: string) => {
  await client`insert into nagi.actors (did, handle, pds_url, status) values (${did}, ${did}, 'https://pds.test', 'active')`;
  await client`insert into nagi.registrations (did, registered_at, terms_version) values (${did}, now(), 'test')`;
};
let postSeq = 0;
const post = async (
  did: string,
  createdAt: Date,
  opts: { indexedAt?: Date; kossori?: boolean; deleted?: boolean } = {},
) => {
  const n = postSeq++;
  await client`insert into nagi.posts (uri, cid, rkey, did, text, kossori, record_created_at, indexed_at, deleted_at)
    values (${`at://${did}/com.suibari.nagi.post/${n}`}, 'cid', ${String(n)}, ${did}, 'ひとこと', ${opts.kossori ?? false},
      ${createdAt.toISOString()}, ${(opts.indexedAt ?? createdAt).toISOString()}, ${opts.deleted ? NOW.toISOString() : null})`;
};
const at = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
const dueDids = async (now = NOW) =>
  (await selectDueActors(now, { limit: 100 })).map(({ did }) => did).sort();

test("直近1ヶ月に投稿もリアクションも無い人は、定期の巡回に出ない", { skip }, async () => {
  await register("did:plc:dormant");
  await post("did:plc:dormant", at(40));
  await react("did:plc:dormant", at(40));
  await register("did:plc:silent");
  assert.deepEqual(await dueDids(), [ALICE]);
  const seen: string[] = [];
  await actorAppsTick(NOW, async ({ did }) => {
    seen.push(did);
    return found({});
  });
  assert.deepEqual(seen, [ALICE]);
});

test("直近1ヶ月の投稿・こっそり投稿・削除済みの投稿・リアクションは、どれも活動として数える", { skip }, async () => {
  await client`truncate nagi.reactions`;
  const people = {
    "did:plc:poster": () => post("did:plc:poster", at(3)),
    "did:plc:kossori": () => post("did:plc:kossori", at(20), { kossori: true }),
    "did:plc:deleted": () => post("did:plc:deleted", at(10), { deleted: true }),
    "did:plc:reactor": () => react("did:plc:reactor", at(1)),
    "did:plc:edge": () => react("did:plc:edge", at(27)),
  };
  for (const [did, act] of Object.entries(people)) {
    await register(did);
    await act();
  }
  assert.deepEqual(await dueDids(), Object.keys(people).sort());
});

test("取り込み時刻と作成日時の片方だけが新しい活動では、定期の巡回に出ない", { skip }, async () => {
  await client`truncate nagi.reactions`;
  // 照合で最近取り込んだが、書かれたのは2ヶ月前。
  await post(ALICE, at(60), { indexedAt: at(0) });
  // createdAt は未来だが、取り込んだのは2ヶ月前。
  await register("did:plc:future");
  await post("did:plc:future", at(-30), { indexedAt: at(60) });
  await register("did:plc:backfilled-reaction");
  await react("did:plc:backfilled-reaction", at(60), at(0));
  assert.deepEqual(await dueDids(), []);
});

test("期間外の人も、プロフィールを開かれたとき（dids 指定）は従来どおり判定する", { skip }, async () => {
  await register("did:plc:dormant");
  await react("did:plc:dormant", at(60));
  assert.deepEqual(
    (await selectDueActors(NOW, { dids: ["did:plc:dormant"] })).map(({ did }) => did),
    ["did:plc:dormant"],
  );
  await requestAppsCheck("did:plc:dormant", NOW);
  assert.deepEqual(await requested(), ["did:plc:dormant"]);
  assert.equal(await requestedAppsTick(() => NOW, async () => found({ ankiat: daysAgo(2) })), 1);
  assert.deepEqual(await ids("did:plc:dormant", NOW), ["ankiat"]);
});

test("期間外になっても判定結果は残り、戻って活動すれば古い順にまた巡回に出る", { skip }, async () => {
  await actorAppsTick(NOW, async () => found({ ankiat: daysAgo(2) }));
  // 40日後。ALICE の活動は NOW のリアクションだけなので期間外。
  const later = new Date(NOW.getTime() + 40 * 86_400_000);
  assert.deepEqual(await dueDids(later), []);
  assert.equal(await actorAppsTick(later, async () => assert.fail("期間外の人を読んだ")), 0);
  const [row] = await client`select last_used, checked_at from nagi.actor_apps where did = ${ALICE}`;
  assert.deepEqual(Object.keys(row.last_used), ["ankiat"]);
  assert.equal(new Date(row.checked_at).toISOString(), NOW.toISOString());
  // 見直しの間隔（6時間）は変えていない。戻って活動した直後に、古い判定として拾われる。
  await react(ALICE, later);
  assert.deepEqual(await dueDids(later), [ALICE]);
});
