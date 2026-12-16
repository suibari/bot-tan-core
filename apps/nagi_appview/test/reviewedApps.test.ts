import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { PublicRecordReader } from "../src/util/publicRecords.js";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:bot";

const { createContext } = await import("../src/profileApps/define.js");
const { reviewedContext, toDefinition } = await import("../src/profileApps/reviewed/define.js");
const { REVIEWED_APPS } = await import("../src/profileApps/reviewed/apps.js");
const { RESOLVERS, documentUrl } = await import("../src/profileApps/reviewed/resolvers.js");
const { verifyPublication } = await import("../src/util/publicationProof.js");
const { parseProfileAppChoice } = await import("../src/queries/preferences.js");

const NOW = new Date("2026-12-16T00:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const OWNER = "did:plc:owner";
const actor = { did: OWNER, handle: "owner.test", pdsUrl: "https://pds.test" };

type Repos = Record<string, Record<string, Record<string, any>>>;
const contextOf = (repos: Repos, { verified = true, broken = [] as string[] } = {}) => {
  const asked: string[] = [];
  const records: PublicRecordReader = {
    collections: async (_pds, did) => Object.keys(repos[did] ?? {}),
    list: async (_pds, did, collection) =>
      Object.entries(repos[did]?.[collection] ?? {}).map(([rkey, value]) => ({
        uri: `at://${did}/${collection}/${rkey}`,
        value,
      })),
    get: async (_pds, did, collection, rkey) => {
      if (broken.includes(did)) throw new Error("down");
      const value = repos[did]?.[collection]?.[rkey];
      return value && { uri: `at://${did}/${collection}/${rkey}`, value };
    },
  };
  return {
    asked,
    context: createContext(
      actor,
      NOW,
      records,
      async () => new URL("https://knot.test"),
      async (publication, uri) => {
        asked.push(`${publication.href} ${uri}`);
        return verified;
      },
    ),
  };
};
const read = async (id: string, repos: Repos, options = {}) => {
  const app = REVIEWED_APPS.find((candidate) => candidate.id === id)!;
  const { context, asked } = contextOf(repos, options);
  const use = await toDefinition(app, RESOLVERS[app.resolver]).read(await context);
  return use && { usedAt: use.usedAt, content: await use.content?.(), asked };
};

test("審査済みの一覧：許可リストに鍵・設定・人の情報が無く、アイコンの利用条件を残している", async () => {
  const notice = await readFile(
    new URL("../assets/app-icons/NOTICE.md", import.meta.url),
    "utf8",
  );
  for (const app of REVIEWED_APPS) {
    assert.ok(notice.includes(`## ${app.id}.png`), app.id);
    for (const [collection, { show }] of Object.entries(app.records)) {
      assert.doesNotMatch(collection, /key|secret|star|follow|member|collaborator/i);
      for (const field of show)
        assert.doesNotMatch(field, /contributor|editor|stats|count|email|location/i);
    }
  }
});

test("許可した項目だけが渡り、一覧に無いレコードは読めない", async () => {
  const { context } = contextOf({
    [OWNER]: { "app.test.item": { a: { title: "題", secret: "鍵", flag: 1 } }, "app.test.key": {} },
  });
  const reviewed = reviewedContext(await context, {
    "app.test.item": { show: ["title"], check: ["flag"] },
  });
  assert.deepEqual(await reviewed.list("app.test.item", 10), [
    { uri: `at://${OWNER}/app.test.item/a`, show: { title: "題" }, check: { flag: 1 } },
  ]);
  await assert.rejects(reviewed.list("app.test.key", 10), /allowlist/);
  await assert.rejects(
    reviewed.get(`at://${OWNER}/app.test.key/a`, "app.test.key"),
    /allowlist/,
  );
});

const DOCUMENT = "site.standard.document";
const PUBLICATION = "site.standard.publication";
const PUB_URI = `at://${OWNER}/${PUBLICATION}/pub`;
const publication = (extra: object = {}) => ({
  url: "https://blog.example/notes/",
  name: "ノート",
  preferences: { showInDiscover: true },
  ...extra,
});
const article = (title: string, age: number, extra: object = {}) => ({
  site: PUB_URI,
  path: "/hello",
  title,
  publishedAt: daysAgo(age),
  textContent: "本文は出さない",
  contributors: [{ did: "did:plc:friend", displayName: "友人" }],
  ...extra,
});
const blog = (documents: Record<string, any>, pub: any = publication(), options = {}) =>
  read("standard-blog", { [OWNER]: { [DOCUMENT]: documents, [PUBLICATION]: { pub } } }, options);

test("外部のブログ：最新の記事の題・日付・表紙と、確認したドメインのリンクだけを返す", async () => {
  const use = await blog({
    old: article("前の記事", 20),
    new: article("新しい記事", 2, { coverImage: { ref: { $link: "bafycover" } } }),
  });
  assert.deepEqual(use, {
    usedAt: daysAgo(2),
    content: {
      items: [
        {
          text: "新しい記事",
          href: "https://blog.example/notes/hello",
          detail: "blog.example",
          image: { url: `/api/blob/${encodeURIComponent(OWNER)}/bafycover`, alt: "" },
        },
      ],
    },
    asked: [`https://blog.example/notes/ ${PUB_URI}`],
  });
});

test("外部のブログ：ドメインを確認できなければ、題だけでリンクもドメインも付けない", async () => {
  const use = await blog({ a: article("記事", 2) }, publication(), { verified: false });
  assert.deepEqual(use?.content, { items: [{ text: "記事" }] });
  // https でない発行物は、確認もしない。
  const http = await blog({ a: article("記事", 2) }, publication({ url: "http://blog.example" }));
  assert.deepEqual([http?.content?.items, http?.asked], [[{ text: "記事" }], []]);
});

test("外部のブログ：限定公開・未来・Nagi製・警告つき・確かめられない記事は、次の記事へ進む", async () => {
  const skipped = {
    hidden: article("隠した記事", 1, { preferences: { showInDiscover: false } }),
    limited: article("URLを知る人だけ", 1, { visibility: "url" }),
    future: article("予約した記事", -0.5),
    nagi: article("Nagiの記事", 1, { nagi: { text: "" } }),
    labeled: article("警告つき", 1, { labels: { values: [{ val: "sexual" }] } }),
    loose: article("単独の記事", 1, { site: "https://blog.example" }),
    others: article("他人の発行物", 1, { site: `at://did:plc:other/${PUBLICATION}/pub` }),
    untitled: article(" ", 1),
    ancient: article("古い記事", 91),
  };
  assert.equal(await blog(skipped), undefined);
  const use = await blog({ ...skipped, ok: article("公開の記事", 9) });
  assert.equal(use?.content?.items?.[0].text, "公開の記事");
});

test("外部のブログ：見つけてもらう設定を明示していない発行物と、Nagiの発行物は使わない", async () => {
  for (const extra of [
    { preferences: { showInDiscover: false } },
    { preferences: { showInDiscover: "true" } },
    { preferences: undefined },
    { visibility: "author" },
    { labels: { values: [{ val: "porn" }] } },
    { url: `https://nagi.suibari.com/blog/${OWNER}` },
  ])
    assert.equal(
      await blog({ a: article("記事", 1) }, publication(extra)),
      undefined,
      JSON.stringify(extra),
    );
});

test("記事のURLは発行物の中に収まるものだけ", () => {
  const base = new URL("https://blog.example/notes/");
  assert.equal(documentUrl(base, "/a"), "https://blog.example/notes/a");
  assert.equal(documentUrl(new URL("https://blog.example"), "/a/b"), "https://blog.example/a/b");
  for (const path of ["/../admin", "a", ".evil.example/", "@evil.example", undefined, 1])
    assert.equal(documentUrl(base, path), undefined, String(path));
  assert.equal(
    new URL(documentUrl(new URL("https://blog.example"), "//evil.example/a")!).host,
    "blog.example",
  );
});

test("ドメインの確認：仕様の場所を引き、AT-URIが一致したときだけ真にする", async () => {
  const asked: string[] = [];
  const answer = (body: string, status = 200) =>
    (async (url: string, init: RequestInit) => {
      asked.push(String(url));
      assert.equal(init.redirect, "error");
      return new Response(body, { status });
    }) as never;
  const site = new URL("https://blog.example/notes/");
  assert.equal(await verifyPublication(site, PUB_URI, answer(`${PUB_URI}\n`)), true);
  assert.deepEqual(asked, [
    "https://blog.example/.well-known/site.standard.publication/notes",
  ]);
  assert.equal(await verifyPublication(site, PUB_URI, answer(`${PUB_URI}x`)), false);
  assert.equal(await verifyPublication(site, PUB_URI, answer(PUB_URI, 404)), false);
  assert.equal(await verifyPublication(site, PUB_URI, answer(PUB_URI + " ".repeat(5_000))), false);
  assert.equal(
    await verifyPublication(site, PUB_URI, (async () => {
      throw new Error("down");
    }) as never),
    false,
  );
});

const DECLARATION = "org.tangled.repo.declaration";
const MANIFEST = "org.tangled.repo.manifest";
const repoDid = (n: number) => `did:plc:repo${"abcdefghij"[n]}`;
const declare = (n: number, age: number) => ({ repo: repoDid(n), createdAt: daysAgo(age) });
const manifest = (name: string, extra: object = {}) => ({
  [MANIFEST]: {
    self: {
      declaration: { owner: OWNER, name },
      description: `${name}の説明`,
      "x-tngl-editor": "did:plc:someone",
      ...extra,
    },
  },
});

test("Tangled：宣言とmanifestが一致する公開リポジトリを、新しい3つまで返す", async () => {
  const use = await read("tangled", {
    [OWNER]: {
      [DECLARATION]: { one: declare(0, 40), two: declare(1, 3), three: declare(2, 20), four: declare(3, 10), old: declare(4, 120) },
      // 旧形式と鍵があっても読まない。
      "sh.tangled.repo": { x: { name: "stale", createdAt: daysAgo(0) } },
      "sh.tangled.publicKey": { k: { key: "ssh-ed25519 AAAA", createdAt: daysAgo(0) } },
    },
    [repoDid(0)]: manifest("one"),
    [repoDid(1)]: manifest("Two", { visibility: "public" }),
    [repoDid(2)]: manifest("three", { description: undefined }),
    [repoDid(3)]: manifest("four"),
    [repoDid(4)]: manifest("old"),
  });
  assert.equal(use?.usedAt, daysAgo(3));
  assert.deepEqual(use?.content?.items, [
    { text: "Two", detail: "Twoの説明", href: `https://tangled.org/${OWNER}/two` },
    { text: "four", detail: "fourの説明", href: `https://tangled.org/${OWNER}/four` },
    { text: "three", href: `https://tangled.org/${OWNER}/three` },
  ]);
  assert.doesNotMatch(JSON.stringify(use), /someone|ssh-|stale/);
});

test("Tangled：改名・譲渡・非公開・複製のリポジトリは、使っている根拠にもしない", async () => {
  for (const repo of [
    manifest("renamed"),
    manifest("one", { declaration: { owner: "did:plc:other", name: "one" } }),
    manifest("one", { visibility: "private" }),
    manifest("one", { visibility: "unlisted" }),
    manifest("one", { source: { $type: "org.tangled.repo.defs#sourceTangled" } }),
    {},
  ])
    assert.equal(
      await read("tangled", {
        [OWNER]: { [DECLARATION]: { one: declare(0, 1) } },
        [repoDid(0)]: repo,
      }),
      undefined,
      JSON.stringify(repo),
    );
});

test("Tangled：読めないリポジトリは飛ばし、全部読めなければ失敗として前の判定を残させる", async () => {
  const repos: Repos = {
    [OWNER]: { [DECLARATION]: { one: declare(0, 1), two: declare(1, 5) } },
    [repoDid(1)]: manifest("two"),
  };
  const use = await read("tangled", repos, { broken: [repoDid(0)] });
  assert.deepEqual(use?.content?.items?.map(({ text }) => text), ["two"]);
  await assert.rejects(read("tangled", repos, { broken: [repoDid(0), repoDid(1)] }), /down/);
});

test("アプリごとの設定は、登録済みのアプリと真偽値だけを受け付ける", () => {
  assert.equal(parseProfileAppChoice(undefined), undefined);
  for (const input of [
    { id: "tangled", shown: true },
    { id: "meyasuat", shown: false },
  ])
    assert.deepEqual(parseProfileAppChoice(input), input);
  for (const input of [
    null,
    {},
    "tangled",
    { id: "tangled" },
    { id: "unknown", shown: true },
    { id: "constructor", shown: true },
    { id: "meyasuat", shown: "false" },
  ])
    assert.throws(() => parseProfileAppChoice(input), /profileAppChoice/);
});
