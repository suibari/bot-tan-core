import assert from "node:assert/strict";
import dns from "node:dns/promises";
import test from "node:test";
import { agent } from "../src/bsky/agent.js";
import { buildScheduledExternal, publishScheduledPost } from "../src/ScheduledPostFeature.js";

function productionEnv(t: { after: (fn: () => void) => void }) {
  const previousEnv = process.env.NODE_ENV;
  const previousLeaflet = process.env.LEAFLET_USERNAME;
  process.env.NODE_ENV = "production";
  delete process.env.LEAFLET_USERNAME;
  t.after(() => {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    if (previousLeaflet === undefined) delete process.env.LEAFLET_USERNAME;
    else process.env.LEAFLET_USERNAME = previousLeaflet;
  });
}

const video = { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" };

test("夜の動画がある日は、動画を RP だけして、出来事を別スレッドで出す", async (t) => {
  productionEnv(t);
  const calls: string[] = [];
  t.mock.method(agent, "repost", async (uri: string, cid: string) => {
    assert.equal(uri, video.uri);
    assert.equal(cid, video.cid);
    calls.push("repost");
    return { uri: "at://repost", cid: "repost-cid" };
  });
  t.mock.method(agent, "post", async (record: any) => {
    calls.push("post");
    assert.equal(record.text, "おやすみ！");
    assert.equal(record.reply, undefined);
    assert.equal(record.embed, undefined);
    return { uri: "at://post", cid: "post-cid" };
  });
  const result = await publishScheduledPost({
    kind: "good-night", text: "おやすみ！",
    nightVideo: video,
  });
  assert.deepEqual(calls, ["repost", "post"]);
  assert.deepEqual(result, {
    uri: "at://post", cid: "post-cid",
    nightVideoRepost: { uri: "at://repost", cid: "repost-cid" },
  });
});

test("動画の紹介に失敗しても出来事スレッドは出す", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "repost", async () => { throw new Error("repost down"); });
  t.mock.method(agent, "post", async (record: any) => {
    if (record.reply) throw new Error("reply down");
    return { uri: "at://post", cid: "post-cid" };
  });
  t.mock.method(console, "error", () => {});
  const result = await publishScheduledPost({
    kind: "good-night", text: "おやすみ！",
    nightVideo: video,
  });
  assert.deepEqual(result, { uri: "at://post", cid: "post-cid" });
});

test("夜の動画が無い日は RP もリプライもしない", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "repost", async () => { throw new Error("should not repost"); });
  const posted: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    posted.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  await publishScheduledPost({ kind: "good-night", text: "おやすみ！" });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].reply, undefined);
});

const newsCard = {
  uri: "https://nagi.suibari.com/news/3news",
  title: "見出し",
  description: "Example News · Nagi のニュース",
  thumbUrl: "https://image.example/news.jpg",
};

test("気まぐれ：Nagi のニュースページのカードに記事の画像をサムネとして付ける", async (t) => {
  productionEnv(t);
  const thumb = { ref: "bafythumb", mimeType: "image/jpeg", size: 4 } as any;
  t.mock.method(agent, "uploadBlob", async (data: Buffer, opts: any) => {
    assert.equal(data.toString(), "jpeg");
    assert.equal(opts.encoding, "image/jpeg");
    return { data: { blob: thumb } };
  });
  t.mock.method(globalThis, "fetch", async (input: any) => {
    assert.equal(String(input), newsCard.thumbUrl);
    return new Response("jpeg", { headers: { "content-type": "image/jpeg" } });
  });
  let posted: any;
  t.mock.method(agent, "post", async (record: any) => {
    posted = record;
    return { uri: "at://post", cid: "post-cid" };
  });
  // safeFetch は DNS を引くので、ここでは解決結果を差し替えずに fetchImage を注入した版で検証する。
  const card = await buildScheduledExternal(newsCard, {
    fetchImage: (async (url: string) => fetch(url)) as any,
  });
  assert.deepEqual(card, {
    uri: newsCard.uri, title: newsCard.title, description: newsCard.description, thumb,
  });

  await publishScheduledPost({
    kind: "whimsical",
    text: "ニュースだよ！みんなは最近どう？\n\nMyMoodSong:\nSong - Artist\nhttps://www.youtube.com/watch?v=stub",
    external: { ...newsCard, thumbUrl: undefined },
  });
  // 本文の YouTube URL から自動でカードを作らず、渡したカードを優先する。
  assert.deepEqual(posted.embed, {
    $type: "app.bsky.embed.external",
    external: { uri: newsCard.uri, title: newsCard.title, description: newsCard.description },
  });
});

test("気まぐれ：サムネを取れなければサムネ無しのカードで出す", async (t) => {
  t.mock.method(console, "warn", () => {});
  const card = await buildScheduledExternal(newsCard, {
    fetchImage: (async () => new Response("gone", { status: 404 })) as any,
    upload: async () => { throw new Error("must not upload"); },
  });
  assert.deepEqual(card, { uri: newsCard.uri, title: newsCard.title, description: newsCard.description });
});

test("定期スレッドのプレビューは公開リンクを共通取得処理でたどる", async (t) => {
  productionEnv(t);
  const source = "https://links.example.net/album";
  const page = "https://music.example.net/catalog/album";
  const image = "https://music.example.net/catalog/cover.jpg";
  const lookups = t.mock.method(dns, "lookup", async () => [{ address: "192.0.2.10", family: 4 }]);
  const fetches: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    fetches.push(url.href);
    if (url.href === source) return Response.redirect(page, 302);
    if (url.href === page) return new Response(
      '<meta property="og:title" content="Album"><meta property="og:image" content="cover.jpg">',
      { headers: { "content-type": "text/html" } },
    );
    assert.equal(url.href, image);
    return new Response("jpeg", { headers: { "content-type": "image/jpeg" } });
  });
  const thumb = { ref: "bafythumb", mimeType: "image/jpeg", size: 4 };
  t.mock.method(agent, "uploadBlob", async (data: Uint8Array, options: { encoding: string }) => {
    assert.equal(Buffer.from(data).toString(), "jpeg");
    assert.equal(options.encoding, thumb.mimeType);
    return { data: { blob: thumb } };
  });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });

  await publishScheduledPost({
    kind: "whimsical",
    text: "今日は音楽を聴きました。".repeat(30),
    footer: source,
    external: { ...newsCard, thumbUrl: undefined },
    nagiLink: { label: "🌐 English" },
    nagiPost: { uri: "at://did:plc:bot/com.suibari.nagi.post/3kpost", cid: "nagi-cid" },
  });

  assert.deepEqual(fetches, [source, page, image]);
  assert.deepEqual(lookups.mock.calls.map(({ arguments: [host] }) => host), [
    "links.example.net", "music.example.net", "music.example.net",
  ]);
  assert.equal(records[0].embed?.external.uri, newsCard.uri);
  assert.deepEqual(records.at(-1).embed, {
    $type: "app.bsky.embed.external",
    external: { uri: source, title: "Album", description: "", thumb },
  });
});

test("長文は全文を300字以内のスレッドに分け、先頭に別言語へのリンクを1つ付ける", async (t) => {
  productionEnv(t);
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });
  const text = "おやすみ🌙".repeat(115);
  const footer = "#全肯定質問コーナー";
  const nagiPost = { uri: "at://did:plc:bot/com.suibari.nagi.post/3kpost", cid: "nagi-cid" };
  const result = await publishScheduledPost({
    kind: "good-night",
    text,
    footer,
    nagiLink: { label: "🌐 English" },
    nagiPost,
  });

  assert.ok(records.length >= 3);
  const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
  for (const record of records) {
    assert.ok([...segmenter.segment(record.text)].length <= 300);
    assert.doesNotMatch(record.text, /もっと見る/);
    assert.equal(record["com.suibari.nagi.longPost"], undefined);
  }
  const [first, ...replies] = records;
  const firstBody = first.text.slice(0, -"\n\n🌐 English".length);
  assert.equal(first.text, `${firstBody}\n\n🌐 English`);
  assert.equal([firstBody, ...replies.map((record) => record.text)].join(""), `${text}\n\n${footer}`);
  assert.equal(first.reply, undefined);
  assert.equal(first.embed, undefined);
  assert.deepEqual(result, { uri: "at://post-1", cid: "cid-1" });
  assert.deepEqual(first.facets, [{
    index: { byteStart: Buffer.byteLength(firstBody + "\n\n"), byteEnd: Buffer.byteLength(first.text) },
    features: [{
      $type: "app.bsky.richtext.facet#link",
      uri: "https://nagi.suibari.com/thread/did%3Aplc%3Abot/3kpost",
    }],
  }]);
  for (const [index, record] of replies.entries()) {
    assert.deepEqual(record.reply, {
      root: result,
      parent: { uri: `at://post-${index + 1}`, cid: `cid-${index + 1}` },
    });
    assert.ok(!record.facets?.some((facet: any) => facet.features.some((feature: any) =>
      feature.$type === "app.bsky.richtext.facet#link",
    )));
  }
});

test("Nagi の投稿が無い回は、リンクを付けずに本文と末尾を出す", async (t) => {
  productionEnv(t);
  t.mock.method(console, "warn", () => {});
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  await publishScheduledPost({
    kind: "morning",
    text: "おはよう！",
    footer: "#全肯定質問コーナー",
    nagiLink: { label: "🌐 English" },
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].text, "おはよう！\n\n#全肯定質問コーナー");
  assert.equal(records[0]["com.suibari.nagi.longPost"], undefined);
});

const sprite = {
  dataBase64: Buffer.from("png-bytes").toString("base64"),
  mimeType: "image/png",
  width: 1200,
  height: 675,
  alt: "いまの全肯定botたんのドット絵。起きた",
};
const spriteBlob = { ref: "bafysprite", mimeType: "image/png", size: 9 } as any;

for (const kind of ["morning", "whimsical"] as const) {
  test(`${kind}：いまのbotたんの絵を embed.images で1本目に付ける`, async (t) => {
    productionEnv(t);
    const uploads: string[] = [];
    t.mock.method(agent, "uploadBlob", async (data: Buffer, opts: any) => {
      uploads.push(`${data.toString()}:${opts.encoding}`);
      return { data: { blob: spriteBlob } };
    });
    const records: any[] = [];
    t.mock.method(agent, "post", async (record: any) => {
      records.push(record);
      return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
    });
    const result = await publishScheduledPost({ kind, text: "おはよう！", image: sprite });
    assert.deepEqual(uploads, ["png-bytes:image/png"]);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].embed, {
      $type: "app.bsky.embed.images",
      images: [{ image: spriteBlob, alt: sprite.alt, aspectRatio: { width: 1200, height: 675 } }],
    });
    assert.deepEqual(result, { uri: "at://post-1", cid: "cid-1" });
  });
}

test("おやすみ：絵は Leaflet 用なので投稿に付けず、上げもしない", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "uploadBlob", async () => { throw new Error("must not upload"); });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  await publishScheduledPost({ kind: "good-night", text: "おやすみ！", image: sprite });
  assert.equal(records.length, 1);
  assert.equal(records[0].embed, undefined);
});

const dayImage = {
  dataBase64: Buffer.from("day-picture").toString("base64"),
  mimeType: "image/jpeg",
  width: 1024,
  height: 1024,
  alt: "全肯定botたんが描いた今日の絵",
};
const sleepSprite = { ...sprite, dataBase64: Buffer.from("sleep-png").toString("base64"), alt: "いまの全肯定botたんのドット絵。すやすや" };

test("おやすみ：いまのbotたん（寝姿）を1本目に付け、その日の絵は上げない（#353）", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "repost", async () => ({ uri: "at://repost", cid: "repost-cid" }));
  const uploads: string[] = [];
  t.mock.method(agent, "uploadBlob", async (data: Buffer, opts: any) => {
    uploads.push(`${data.toString()}:${opts.encoding}`);
    return { data: { blob: spriteBlob } };
  });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });
  const result = await publishScheduledPost({
    kind: "good-night", text: "おやすみ！", image: dayImage, spriteImage: sleepSprite, nightVideo: video,
  });
  assert.deepEqual(uploads, ["sleep-png:image/png"]);
  assert.equal(records.length, 1);
  assert.equal(records[0].text, "おやすみ！");
  assert.deepEqual(records[0].embed, {
    $type: "app.bsky.embed.images",
    images: [{ image: spriteBlob, alt: sleepSprite.alt, aspectRatio: { width: 1200, height: 675 } }],
  });
  assert.deepEqual(result, {
    uri: "at://post-1", cid: "cid-1",
    nightVideoRepost: { uri: "at://repost", cid: "repost-cid" },
  });
});

test("おやすみ：本文がスレッドに分かれても、寝姿は1本目にだけ付ける", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "uploadBlob", async () => ({ data: { blob: spriteBlob } }));
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });
  await publishScheduledPost({ kind: "good-night", text: "おやすみ🌙".repeat(115), spriteImage: sleepSprite });
  assert.ok(records.length >= 2);
  assert.equal(records[0].embed.$type, "app.bsky.embed.images");
  for (const record of records.slice(1)) assert.equal(record.embed, undefined);
});

test("おやすみ：寝姿が無い日は、その日の絵があっても絵なしで出す", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "uploadBlob", async () => { throw new Error("must not upload"); });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  await publishScheduledPost({ kind: "good-night", text: "おやすみ！", image: dayImage });
  assert.equal(records.length, 1);
  assert.equal(records[0].embed, undefined);
});

test("おやすみ：寝姿を上げられなかった日は絵なしで本文を出す", async (t) => {
  productionEnv(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(agent, "uploadBlob", async () => { throw new Error("upload down"); });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  const result = await publishScheduledPost({
    kind: "good-night", text: "おやすみ！", image: dayImage, spriteImage: sleepSprite,
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].text, "おやすみ！");
  assert.equal(records[0].embed, undefined);
  assert.deepEqual(result, { uri: "at://post", cid: "post-cid" });
});

for (const kind of ["morning", "whimsical"] as const) {
  test(`${kind}：spriteImage は使わず、従来どおり image を付ける`, async (t) => {
    productionEnv(t);
    const uploads: string[] = [];
    t.mock.method(agent, "uploadBlob", async (data: Buffer) => {
      uploads.push(data.toString());
      return { data: { blob: spriteBlob } };
    });
    t.mock.method(agent, "post", async () => ({ uri: "at://post", cid: "post-cid" }));
    await publishScheduledPost({ kind, text: "おはよう！", image: sprite, spriteImage: sleepSprite });
    assert.deepEqual(uploads, ["png-bytes"]);
  });
}

test("気まぐれのニュース回：1本目は絵、2本目は1本目への返信でニュースのカード", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "uploadBlob", async () => ({ data: { blob: spriteBlob } }));
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });
  const result = await publishScheduledPost({
    kind: "whimsical",
    text: "そういえば、こんなニュースがあったよ！",
    image: sprite,
    external: { ...newsCard, thumbUrl: undefined },
  });
  assert.equal(records.length, 2);
  assert.equal(records[0].embed.$type, "app.bsky.embed.images");
  assert.equal(records[0].reply, undefined);
  assert.deepEqual(records[1], {
    $type: "app.bsky.feed.post",
    text: newsCard.title,
    createdAt: records[1].createdAt,
    reply: { root: { uri: "at://post-1", cid: "cid-1" }, parent: { uri: "at://post-1", cid: "cid-1" } },
    embed: {
      $type: "app.bsky.embed.external",
      external: { uri: newsCard.uri, title: newsCard.title, description: newsCard.description },
    },
    facets: undefined,
  });
  // 定期ポストの照合に使うのは1本目
  assert.deepEqual(result, { uri: "at://post-1", cid: "cid-1" });
});

test("ニュース回で本文がスレッドに分かれたら、カードは最後の1本に続ける", async (t) => {
  productionEnv(t);
  t.mock.method(agent, "uploadBlob", async () => ({ data: { blob: spriteBlob } }));
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: `at://post-${records.length}`, cid: `cid-${records.length}` };
  });
  await publishScheduledPost({
    kind: "whimsical",
    text: "ながいよ".repeat(100),
    image: sprite,
    external: { ...newsCard, thumbUrl: undefined },
  });
  const card = records.at(-1);
  assert.equal(card.embed.$type, "app.bsky.embed.external");
  assert.deepEqual(card.reply.root, { uri: "at://post-1", cid: "cid-1" });
  assert.deepEqual(card.reply.parent, { uri: `at://post-${records.length - 1}`, cid: `cid-${records.length - 1}` });
  assert.equal(records[0].embed.$type, "app.bsky.embed.images");
});

test("絵を上げられなかった回は、今までどおり1本目にカードを付けた1本で出す", async (t) => {
  productionEnv(t);
  t.mock.method(console, "warn", () => {});
  t.mock.method(agent, "uploadBlob", async () => { throw new Error("upload down"); });
  const records: any[] = [];
  t.mock.method(agent, "post", async (record: any) => {
    records.push(record);
    return { uri: "at://post", cid: "post-cid" };
  });
  await publishScheduledPost({
    kind: "whimsical",
    text: "ニュースだよ",
    image: sprite,
    external: { ...newsCard, thumbUrl: undefined },
  });
  assert.equal(records.length, 1);
  assert.equal(records[0].embed.$type, "app.bsky.embed.external");
});

test("カードの返信が失敗しても、1本目は出たので成功として返す", async (t) => {
  productionEnv(t);
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(agent, "uploadBlob", async () => ({ data: { blob: spriteBlob } }));
  t.mock.method(agent, "post", async (record: any) => {
    if (record.reply) throw new Error("reply down");
    return { uri: "at://post", cid: "post-cid" };
  });
  const result = await publishScheduledPost({
    kind: "whimsical",
    text: "ニュースだよ",
    image: sprite,
    external: { ...newsCard, thumbUrl: undefined },
  });
  assert.deepEqual(result, { uri: "at://post", cid: "post-cid" });
});

test("画像の形式・大きさが合わなければ上げない", async (t) => {
  t.mock.method(console, "warn", () => {});
  const upload = async () => { throw new Error("must not upload"); };
  const { uploadScheduledImage } = await import("../src/ScheduledPostFeature.js");
  assert.equal(await uploadScheduledImage({ ...sprite, mimeType: "image/svg+xml" }, upload), undefined);
  assert.equal(
    await uploadScheduledImage({ ...sprite, dataBase64: Buffer.alloc(1_000_001).toString("base64") }, upload),
    undefined,
  );
});
