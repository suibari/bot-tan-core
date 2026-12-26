import assert from "node:assert/strict";
import test from "node:test";
import { pickLuckyMusic, pickVerifiedLuckies, pickVerifiedWork } from "../src/ai/fortuneLuckyWorks.js";

process.env.SEARXNG_BASE_URL = "https://search.example.test";

type FakePage = { title: string; extract?: string; missing?: boolean; disambiguation?: boolean };

/**
 * Wikipedia の action=query を真似る。`pages` のキーが問い合わせ名、値が返す記事。
 * redirects=1 の転送は `redirects` で表す。
 */
function fakeWikipedia(pages: Record<string, FakePage>, redirects: Record<string, string> = {}) {
  const requests: string[][] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://search.example.test");
    assert.equal(url.pathname, "/wikipedia/ja");
    const titles = url.searchParams.get("titles")!.split("|");
    requests.push(titles);
    const redirectList = titles.filter((title) => redirects[title]).map((from) => ({ from, to: redirects[from] }));
    const resolved = titles.map((title) => redirects[title] ?? title);
    const body = {
      query: {
        redirects: redirectList,
        pages: [...new Set(resolved)].map((title) => {
          const page = pages[title];
          if (!page || page.missing) return { title, missing: true };
          return {
            title: page.title,
            ns: 0,
            extract: page.extract ?? "",
            ...(page.disambiguation ? { pageprops: { disambiguation: "" } } : {}),
          };
        }),
      },
    };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

test("Wikipedia に記事が無い題名（架空の作品）は通さない", async () => {
  const { fetchImpl } = fakeWikipedia({});
  const { work, rejected } = await pickVerifiedWork(["リング・オブ・サタン"], "movie", "ja", fetchImpl);
  assert.equal(work, undefined);
  assert.deepEqual(rejected, ["リング・オブ・サタン"]);
});

test("候補はまとめて1リクエストで引く（候補ごとに投げると 429 になる）", async () => {
  const { fetchImpl, requests } = fakeWikipedia({});
  await pickVerifiedWork(["A", "B", "C", "D"], "movie", "ja", fetchImpl);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].length, 8); // 各候補の「(映画)」付きと素の題名
});

test("記事の冒頭に種別の語が無ければ同名の別物とみなす", async () => {
  const { fetchImpl } = fakeWikipedia({
    "バイオハザード": { title: "バイオハザード", extract: "有害な生物による危険性のこと。" },
  });
  const { work } = await pickVerifiedWork(["バイオハザード"], "game", "ja", fetchImpl);
  assert.equal(work, undefined);
});

test("曖昧さ回避ページは使わず、種別付きの記事を使う", async () => {
  const { fetchImpl } = fakeWikipedia({
    "リング": { title: "リング", extract: "リングは映画などの…", disambiguation: true },
    "リング (映画)": { title: "リング (映画)", extract: "『リング』は、1998年公開の日本のホラー映画。" },
  });
  const { work } = await pickVerifiedWork(["リング"], "movie", "ja", fetchImpl);
  assert.equal(work?.name, "リング");
  assert.match(work!.summary, /ホラー映画/);
});

test("種別付きの記事を素の題名より先に見る（原作の記事へ転送されて名前がずれるのを防ぐ）", async () => {
  const { fetchImpl } = fakeWikipedia(
    {
      "ぼぎわんが、来る": { title: "ぼぎわんが、来る", extract: "澤村伊智の小説。2018年に映画化された。" },
      "来る (映画)": { title: "来る (映画)", extract: "『来る』は、2018年の日本の映画。" },
    },
    { "来る": "ぼぎわんが、来る" },
  );
  const { work } = await pickVerifiedWork(["来る"], "movie", "ja", fetchImpl);
  assert.equal(work?.name, "来る");
});

test("通信に失敗したら1件も通さない", async () => {
  const fetchImpl = test.mock.fn<typeof fetch>(async () => new Response("", { status: 429 }));
  const { work, rejected } = await pickVerifiedWork(["葬送のフリーレン"], "anime", "ja", fetchImpl);
  assert.equal(work, undefined);
  assert.deepEqual(rejected, ["葬送のフリーレン"]);
  assert.equal(fetchImpl.mock.callCount(), 1);
});

test("1種別の候補数を8件に収める", async () => {
  const { fetchImpl, requests } = fakeWikipedia({});
  await pickVerifiedWork(Array.from({ length: 12 }, (_, index) => `映画候補${index + 1}`), "movie", "ja", fetchImpl);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].length, 16);
});

test("ラッキーミュージックは iTunes ランキングの曲名とアーティストをそのまま使い、ジャンル名は理由の材料に渡さない", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify({
      feed: { entry: [{ "im:name": { label: "夜に駆ける" }, "im:artist": { label: "YOASOBI" }, category: { attributes: { label: "J-Pop" } } }] },
    }), { status: 200 });
  }) as unknown as typeof fetch;
  const music = await pickLuckyMusic(true, { fetchImpl, random: () => 0 });
  assert.equal(music?.name, "夜に駆ける / YOASOBI");
  assert.doesNotMatch(music!.summary, /J-Pop|ランキング|iTunes/);
  assert.match(urls[0]!, /^https:\/\/itunes\.apple\.com\/jp\/rss\/topsongs\/limit=50\/genre=27\/json$/);
});

test("英語のラッキーミュージックは米国のストアを引く", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ feed: { entry: { "im:name": { label: "Song" }, "im:artist": { label: "Artist" } } } }));
  }) as unknown as typeof fetch;
  const music = await pickLuckyMusic(false, { fetchImpl, random: () => 0 });
  assert.equal(music?.name, "Song / Artist");
  assert.match(urls[0]!, /\/us\/rss\/topsongs\/limit=50\/genre=14\/json$/);
});

test("複数の種別をまとめて確かめても Wikipedia へは2リクエスト（存在確認と冒頭）だけ", async () => {
  const { fetchImpl, requests } = fakeWikipedia({
    "呪怨 (映画)": { title: "呪怨 (映画)", extract: "『呪怨』は、日本のホラー映画。" },
    "キーマカレー": { title: "キーマカレー", extract: "キーマカレーは、挽肉を使ったカレー。" },
    "カワウソ": { title: "カワウソ", extract: "カワウソは、イタチ科カワウソ亜科に属する動物の総称。" },
  });
  const results = await pickVerifiedLuckies([
    { kind: "movie", candidates: ["呪怨", "リング・オブ・サタン"] },
    { kind: "food", candidates: ["キーマカレー", "焼肉のパフェ"] },
    { kind: "animal", candidates: ["カワウソ"] },
  ], "ja", fetchImpl);
  assert.equal(requests.length, 2);
  assert.deepEqual(results.map((result) => result.work?.name), ["呪怨", "キーマカレー", "カワウソ"]);
  assert.deepEqual(results[0].rejected, ["リング・オブ・サタン"]);
  assert.deepEqual(results[1].rejected, ["焼肉のパフェ"]);
});

test("直近に選んだものは、他に通る候補があれば選ばない", async () => {
  const { fetchImpl } = fakeWikipedia({
    "呪怨 (映画)": { title: "呪怨 (映画)", extract: "日本のホラー映画。" },
    "回路 (映画)": { title: "回路 (映画)", extract: "日本のホラー映画。" },
  });
  for (let i = 0; i < 5; i++) {
    const { work } = await pickVerifiedWork(["呪怨", "回路"], "movie", "ja", fetchImpl, ["呪怨"]);
    assert.equal(work?.name, "回路");
  }
  const { work } = await pickVerifiedWork(["呪怨"], "movie", "ja", fetchImpl, ["呪怨"]);
  assert.equal(work?.name, "呪怨");
});

test("動物は記事があっても生き物の記事でなければ通さない", async () => {
  const { fetchImpl } = fakeWikipedia({
    "ジャガー": { title: "ジャガー", extract: "ジャガーは、イギリスの自動車メーカー。" },
  });
  const { work } = await pickVerifiedWork(["ジャガー"], "animal", "ja", fetchImpl);
  assert.equal(work, undefined);
});
