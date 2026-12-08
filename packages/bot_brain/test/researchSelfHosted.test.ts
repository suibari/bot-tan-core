import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  isPermanentResearchFailure,
  KnowledgeCardNotFoundError,
  researchKnowledgeCardSelfHosted,
  researchSelfHosted,
  salvageTruncatedItems,
  subjectCoverage,
} from "../src/ai/grounding.js";
import { MemoryService } from "@bsky-affirmative-bot/database";

/**
 * 計上とエンキューは fire-and-forget で database を動的importする。実DBへ抜けると
 * 接続が開いたままになり、テストが全部通ってもプロセスが終了しない（実測）。
 * ファイル全体で差し替えて、単体テストが DB に触らないようにする。
 */
mock.method(MemoryService, "incrementStats", async () => {});


/**
 * 自前調査（SearXNG 検索 → 本文取得 → ローカル要約）を fetch 差し替えで通しで見る。
 * 3 つの外部呼び出しがすべて fetch なので、URL で振り分ければ実サービス無しで検証できる。
 */

const originalFetch = globalThis.fetch;
const savedEnv = { ...process.env };

test.beforeEach(() => {
  process.env.SEARXNG_BASE_URL = "http://127.0.0.1:8080";
  process.env.OLLAMA_BASE_URL = "http://ollama.test/v1";
});

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env = { ...savedEnv };
});

type Routes = {
  search?: unknown;
  page?: { body: string | ((url: string) => string); contentType?: string };
  summary?: unknown;
  onSummaryPrompt?: (prompt: string) => void;
  onSummaryBody?: (body: any) => void;
  onPageFetch?: (url: string) => void;
};

/** SearXNG / ページ取得 / Ollama を URL で振り分ける。 */
function stubFetch(routes: Routes) {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.includes("127.0.0.1:8080")) {
      return new Response(JSON.stringify(routes.search ?? { results: [] }), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("ollama.test")) {
      const body = JSON.parse(init.body);
      routes.onSummaryBody?.(body);
      routes.onSummaryPrompt?.(
        body.messages.map((message: any) => message.content).join("\n"),
      );
      return new Response(
        JSON.stringify({
          model: "local-test",
          message: {
            content: typeof routes.summary === "string"
              ? routes.summary
              : JSON.stringify(routes.summary ?? { items: [] }),
          },
          prompt_eval_count: 10,
          eval_count: 5,
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (!routes.page) throw new Error(`unexpected fetch: ${url}`);
    routes.onPageFetch?.(url);
    const pageBody = typeof routes.page.body === "function"
      ? routes.page.body(url)
      : routes.page.body;
    return new Response(pageBody, {
      headers: { "content-type": routes.page.contentType ?? "text/html" },
    });
  }) as typeof fetch;
}

const SEARCH_HIT = {
  results: [
    {
      url: "https://93.184.216.34/summer",
      title: "2026夏アニメ一覧",
      content: "7月放送開始の新作まとめ",
    },
  ],
  infoboxes: [
    {
      infobox: "薬屋のひとりごと",
      content: "日向夏による日本のライトノベル。",
      id: "https://ja.wikipedia.org/wiki/x",
    },
  ],
};

test("検索・本文取得・要約を通して調査ブロックを組み立てる", async () => {
  let prompt = "";
  stubFetch({
    search: SEARCH_HIT,
    page: { body: "<html><body><p>薬屋のひとりごと 第3期 10月2日放送</p></body></html>" },
    summary: {
      items: [
        {
          name: "薬屋のひとりごと 第3期",
          detail: "10月2日放送開始",
          source: "https://93.184.216.34/summer",
        },
      ],
    },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
  });

  const research = await researchSelfHosted({ queries: ["夏アニメ 2026"], urls: [] });

  assert.match(research, /薬屋のひとりごと 第3期 — 10月2日放送開始/);
  // infobox は実在確認の核心なので必ず要約の入力に入れる。
  assert.match(prompt, /日向夏による日本のライトノベル/);
  // 本文まで取りに行っていること（スニペットだけで済ませない）。
  assert.match(prompt, /10月2日放送/);
});

test("出典は取得したURLから機械的に並べる", async () => {
  stubFetch({
    search: SEARCH_HIT,
    page: { body: "<html><body><p>本文</p></body></html>" },
    // 要約モデルが存在しないURLを書いてきても、Sources には混ぜない。
    summary: {
      items: [{ name: "作品A", detail: "説明", source: "https://hallucinated.example/" }],
    },
  });

  const research = await researchSelfHosted({ queries: ["夏アニメ 2026"], urls: [] });
  const sources = research.slice(research.indexOf("Sources:"));
  assert.match(sources, /https:\/\/93\.184\.216\.34\/summer/);
  assert.doesNotMatch(sources, /hallucinated/);
});

test("本文取得に失敗してもスニペットで続行する", async () => {
  let prompt = "";
  stubFetch({
    search: SEARCH_HIT,
    // HTML 以外を返して本文取得を失敗させる。SPA や bot 避けサイトの再現。
    page: { body: "%PDF-1.7", contentType: "application/pdf" },
    summary: { items: [{ name: "作品A", detail: "説明" }] },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
  });

  const research = await researchSelfHosted({ queries: ["夏アニメ 2026"], urls: [] });
  assert.match(research, /作品A/);
  assert.match(prompt, /7月放送開始の新作まとめ/, "スニペットへ落ちている");
});

test("素材がまったく集まらなければthrowする", async () => {
  // required 機能の「調べられなければ生成しない」契約を守るため、握り潰さない。
  stubFetch({ search: { results: [], infoboxes: [] } });
  await assert.rejects(
    researchSelfHosted({ queries: ["何も出ないクエリ"], urls: [] }),
    /no material/,
  );
});

test("要約が空配列を返したらthrowする", async () => {
  stubFetch({
    search: SEARCH_HIT,
    page: { body: "<html><body><p>本文</p></body></html>" },
    summary: { items: [] },
  });
  await assert.rejects(
    researchSelfHosted({ queries: ["夏アニメ 2026"], urls: [] }),
    /no items/,
  );
});

test("SearXNGが落ちていてもinfoboxもヒットも無ければthrowする", async () => {
  globalThis.fetch = (async () => {
    throw new Error("connection refused");
  }) as typeof fetch;
  await assert.rejects(
    researchSelfHosted({ queries: ["夏アニメ 2026"], urls: [] }),
    /no material/,
  );
});

test("URLだけでも検索せず本文を読んで調査できる", async () => {
  // Gemini の URL Context の置き換え。利用者が貼ったリンクは検索を挟まず直接読む。
  let searched = false;
  let prompt = "";
  stubFetch({
    search: { results: [] },
    page: {
      body: "<html><head><title>秋アニメ特集</title></head><body><p>薬屋のひとりごと 第3期 10月2日</p></body></html>",
    },
    summary: { items: [{ name: "薬屋のひとりごと 第3期", detail: "10月2日" }] },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (String(input?.url ?? input).includes("127.0.0.1:8080")) searched = true;
    return realFetch(input, init);
  }) as typeof fetch;

  const research = await researchSelfHosted({
    queries: [],
    urls: ["https://93.184.216.34/fall"],
  });

  assert.equal(searched, false, "URLジョブでは検索しない");
  assert.match(prompt, /薬屋のひとりごと 第3期 10月2日/, "本文が要約の入力に入る");
  assert.match(research, /薬屋のひとりごと 第3期/);
  assert.match(research, /93\.184\.216\.34\/fall/, "出典に元URLが載る");
});

test("貼られたURLのページタイトルも要約の入力に入る", async () => {
  // SPA は本文がほぼ空でも <title> にサービスの説明がある（実測: emoji-samurai）。
  let prompt = "";
  stubFetch({
    page: {
      body: "<html><head><title>Must-have custom emoji pack — free bulk download</title></head><body><p>: 10_10 : Edit</p></body></html>",
    },
    summary: { items: [{ name: "custom emoji pack", detail: "free bulk download" }] },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
  });
  await researchSelfHosted({ queries: [], urls: ["https://93.184.216.34/spa"] });
  assert.match(prompt, /\[source\] Must-have custom emoji pack — free bulk download\n/);
  assert.match(prompt, /93\.184\.216\.34\/spa/, "タイトルがあっても出典URLは残す");
});

test("要約の上限を指定すると、出力トークンとスキーマの項目数がその値になる", async () => {
  const bodies: any[] = [];
  stubFetch({
    page: { body: "<html><body><p>本文</p></body></html>" },
    summary: { items: [{ name: "本文", detail: "本文の説明" }] },
    onSummaryBody: (body) => bodies.push(body),
  });
  await researchSelfHosted({ queries: [], urls: ["https://93.184.216.34/a"] });
  await researchSelfHosted(
    { queries: [], urls: ["https://93.184.216.34/a"] },
    { maxItems: 8, outputTokens: 1024 },
  );

  // 省いたときはバッチ用の既定（20項目/2048）。
  assert.equal(bodies[0].options.num_predict, 2048);
  assert.equal(bodies[0].format.properties.items.maxItems, 20);
  assert.equal(bodies[1].options.num_predict, 1024);
  assert.equal(bodies[1].format.properties.items.maxItems, 8);
  // AGENTS.md: num_ctx は送らない。
  assert.equal("num_ctx" in bodies[1].options, false);
});

test("URLが読めなければthrowして再試行に回す", async () => {
  // カードの title / description はプロンプト側に残るので、リプライ自体は成立する。
  stubFetch({ search: { results: [] }, page: { body: "%PDF", contentType: "application/pdf" } });
  await assert.rejects(
    researchSelfHosted({ queries: [], urls: ["https://93.184.216.34/x"] }),
    /no material/,
  );
});

test("非同期メモリー調査は上位5ページを読み統合知識カードを作る", async () => {
  const pageFetches: string[] = [];
  let prompt = "";
  const results = Array.from({ length: 6 }, (_, index) => ({
    url: `https://93.184.216.34/source-${index + 1}`,
    title: `資料${index + 1}`,
    content: `スニペット${index + 1}`,
  }));
  stubFetch({
    search: { results, infoboxes: [] },
    page: {
      body: (url) => `<html><body><main><p>対象Aの${url.split("-").at(-1)}番目の本文情報</p></main></body></html>`,
    },
    summary: {
      overview: "対象Aは、複数の資料で説明されている作品です。",
      sections: [
        {
          heading: "位置づけ",
          detail: "資料を横断すると、前作に続く作品として位置づけられています。",
          sources: [
            "https://93.184.216.34/source-1",
            "https://hallucinated.example/source",
          ],
        },
      ],
    },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
    onPageFetch: (url) => pageFetches.push(url),
  });

  const research = await researchKnowledgeCardSelfHosted("対象A");

  assert.equal(pageFetches.length, 5);
  for (let index = 1; index <= 5; index++) {
    assert.match(prompt, new RegExp(`${index}番目の本文情報`));
  }
  assert.doesNotMatch(prompt, /6番目の本文情報/);
  assert.match(research, /^概要\n対象Aは/);
  assert.match(research, /位置づけ\n資料を横断すると/);
  assert.match(research, /source-1/);
  assert.doesNotMatch(research, /hallucinated\.example/);
});

test("知識カードは語と無関係なページを素材から外す", async () => {
  let prompt = "";
  stubFetch({
    search: {
      results: [
        { url: "https://93.184.216.34/apartment", title: "Summer Place Apartments", content: "賃貸" },
        { url: "https://93.184.216.34/nuikatsu", title: "ぬい活とは", content: "ぬい活の説明" },
      ],
      infoboxes: [],
    },
    page: {
      body: (url) => url.endsWith("apartment")
        ? "<html><body><main><p>Summer Place Apartments in Huntsville, Alabama.</p></main></body></html>"
        : "<html><body><main><p>ぬい活はぬいぐるみと過ごす活動のこと。</p></main></body></html>",
    },
    summary: {
      overview: "ぬい活は、ぬいぐるみと過ごす活動です。",
      sections: [{
        heading: "概要",
        detail: "ぬいぐるみと出かける。",
        sources: ["https://93.184.216.34/apartment", "https://93.184.216.34/nuikatsu"],
      }],
    },
    onSummaryPrompt: (value) => {
      prompt = value;
    },
  });

  const research = await researchKnowledgeCardSelfHosted("ぬい活");

  assert.match(prompt, /ぬいぐるみと過ごす活動/);
  assert.doesNotMatch(prompt, /Huntsville/);
  assert.doesNotMatch(research, /apartment/, "外した素材は出典にも載せない");
});

test("知識カードは語に関係する素材が無ければ要約せずthrowする", async () => {
  let summarized = false;
  stubFetch({
    search: {
      results: [{ url: "https://93.184.216.34/apartment", title: "Summer Place Apartments", content: "Floor plans" }],
      infoboxes: [],
    },
    page: { body: "<html><body><main><p>Summer Place Apartments in Huntsville, Alabama.</p></main></body></html>" },
    onSummaryPrompt: () => {
      summarized = true;
    },
  });

  await assert.rejects(
    researchKnowledgeCardSelfHosted("ボドゲとかカードゲームそのもの"),
    /no material about the subject/,
  );
  assert.equal(summarized, false, "無関係な素材で Ollama を呼ばない");
});

/**
 * 「見つからない」の扱い。
 *
 * 検索が成功したうえで何も無かったときは、やり直しても変わらない失敗として印を付ける
 * （調査ワーカーが再試行しない）。一律に3回やり直していた頃は、本番の検索の大半が
 * この空振りの繰り返しで、上流にボットとして目を付けられる原因になっていた。
 *
 * ただし検索そのものが落ちていたときの「見つからない」は一時的なもの。ここを取り違えると、
 * ゲートウェイの一時的な429で調べるべき語が二度と調べられなくなる。
 */
test("検索が成功して素材が無いときは、再試行しない失敗として投げる", async () => {
  stubFetch({
    search: {
      results: [{ url: "https://93.184.216.34/apartment", title: "Summer Place Apartments", content: "Floor plans" }],
      infoboxes: [],
    },
    page: { body: "<html><body><main><p>Summer Place Apartments in Huntsville, Alabama.</p></main></body></html>" },
  });
  const error = await researchKnowledgeCardSelfHosted("トリシューラ").catch((caught) => caught);
  assert.ok(error instanceof KnowledgeCardNotFoundError);
  assert.equal(isPermanentResearchFailure(error), true);
});

test("検索結果が0件のときも、再試行しない失敗として投げる", async () => {
  stubFetch({ search: { results: [], infoboxes: [] } });
  const error = await researchKnowledgeCardSelfHosted("トリシューラ").catch((caught) => caught);
  assert.equal(isPermanentResearchFailure(error), true);
  assert.match(error.message, /returned no material/);
});

test("応答しないエンジンがあったときの「見つからない」は再試行に回す", async () => {
  stubFetch({
    search: { results: [], infoboxes: [], unresponsive_engines: [["yahoo", "timeout"]] },
  });
  const error = await researchKnowledgeCardSelfHosted("トリシューラ").catch((caught) => caught);
  assert.equal(isPermanentResearchFailure(error), false);
  assert.match(error.message, /search degraded/);
});

test("検索そのものが失敗したときの「見つからない」は再試行に回す", async () => {
  globalThis.fetch = (async (input: any) => {
    const url = String(input?.url ?? input);
    if (url.includes("127.0.0.1:8080")) {
      return new Response("cooldown", { status: 429 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
  const error = await researchKnowledgeCardSelfHosted("トリシューラ").catch((caught) => caught);
  assert.ok(error instanceof Error);
  assert.equal(isPermanentResearchFailure(error), false);
});

test("要約の JSON 崩れは一時的な失敗として扱う", () => {
  assert.equal(isPermanentResearchFailure(new Error("summary was not valid JSON")), false);
  assert.equal(isPermanentResearchFailure("文字列"), false);
  assert.equal(isPermanentResearchFailure(null), false);
  // 別に読み込まれたクラスでも印で判定できる。
  assert.equal(isPermanentResearchFailure(Object.assign(new Error("x"), { permanent: true })), true);
});

test("subjectCoverage は表記ゆれを吸収し、無関係な文章を低く見る", () => {
  assert.equal(subjectCoverage("Seed Freedom", "機動戦士ガンダムSEED FREEDOM"), 1);
  assert.equal(subjectCoverage("ボーボボ展", "ボボボーボ・ボーボボ展 DIVE INTO"), 1);
  assert.equal(subjectCoverage("ＧＸ", "GXとはグリーン・トランスフォーメーション"), 1);
  assert.ok(subjectCoverage("瑞鶴に集中したい", "瑞鶴は翔鶴型航空母艦。瑞鶴に集中した艦載機") >= 0.6);
  assert.ok(subjectCoverage("polling data", "Privacy policy: we collect personal data.") < 0.6);
  assert.ok(subjectCoverage("something crazy in a park", "Parks offer picnics and hiking.") < 0.6);
  assert.equal(subjectCoverage("Nagi作品部", "Where to go in summer: travel ideas"), 0);
});

test("知識カードは Wikipedia に対象の記事があれば Web 検索しない", async () => {
  // Web 検索は API の毎月の無料枠でまかなうので、Wikipedia で足りる語には使わない（2026-11-19）。
  const gathered: { queries: string[]; urls: string[] }[] = [];
  stubFetch({ summary: { overview: "超融合は遊戯王OCGの速攻魔法です。", sections: [] } });
  const research = await researchKnowledgeCardSelfHosted("超融合", {
    wikipediaUrls: async () => ["https://ja.wikipedia.org/wiki/%E8%B6%85%E8%9E%8D%E5%90%88"],
    gather: async (input) => {
      gathered.push({ queries: input.queries, urls: input.urls });
      return { sources: [{ title: "超融合", url: input.urls[0], body: "超融合は遊戯王OCGの速攻魔法カード。" }], infoboxes: [], searchDegraded: false };
    },
  });
  assert.deepEqual(gathered, [{ queries: [], urls: ["https://ja.wikipedia.org/wiki/%E8%B6%85%E8%9E%8D%E5%90%88"] }]);
  assert.match(research, /^概要\n超融合は/);
});

test("Wikipedia の記事が対象の話でなければ Web 検索へ進む", async () => {
  const gathered: { queries: string[]; urls: string[] }[] = [];
  stubFetch({ summary: { overview: "超融合は遊戯王OCGの速攻魔法です。", sections: [] } });
  await researchKnowledgeCardSelfHosted("超融合", {
    wikipediaUrls: async () => ["https://ja.wikipedia.org/wiki/HCI"],
    gather: async (input) => {
      gathered.push({ queries: input.queries, urls: input.urls });
      return input.urls.length
        ? { sources: [{ title: "ハイパーコンバージドインフラ", url: input.urls[0], body: "サーバーとストレージを統合する。" }], infoboxes: [], searchDegraded: false }
        : { sources: [{ title: "《超融合》", url: "https://93.184.216.34/x", body: "超融合は速攻魔法。" }], infoboxes: [], searchDegraded: false };
    },
  });
  assert.deepEqual(gathered.map((item) => item.queries), [[], ["超融合"]]);
});

test("要約が num_predict で途中切れしても、閉じた項目までで調査ブロックを作る", async () => {
  // 2026-11-24〜28 の今期作品一覧と同じ形: 最後の項目の detail の途中で切れている。
  const truncated = `{"items":[
  {"name":"薬屋のひとりごと 第3期","detail":"10月2日放送開始。\\"猫猫\\"が主人公 {仮}","source":"https://93.184.216.34/summer"},
  {"name":"チェンソーマン","detail":"劇場版が公開中","source":"https://93.184.216.34/summer"},
  {"name":"途中で切れた作品","detail":"この説明は最後まで書かれ`;
  stubFetch({
    search: SEARCH_HIT,
    page: { body: "<html><body><p>本文</p></body></html>" },
    summary: truncated,
  });

  const research = await researchSelfHosted({ queries: ["今期アニメ"], urls: [] });

  assert.match(research, /薬屋のひとりごと 第3期 — 10月2日放送開始。"猫猫"が主人公 \{仮\}/);
  assert.match(research, /チェンソーマン — 劇場版が公開中/);
  assert.doesNotMatch(research, /途中で切れた作品/);
});

test("閉じた項目が1つも無い途中切れは従来どおり JSON 崩れとして throw する", async () => {
  stubFetch({
    search: SEARCH_HIT,
    page: { body: "<html><body><p>本文</p></body></html>" },
    summary: `{"items":[{"name":"途中`,
  });

  await assert.rejects(
    researchSelfHosted({ queries: ["今期アニメ"], urls: [] }),
    /not valid JSON/,
  );
});

test("salvageTruncatedItems は items の外の括弧や閉じた配列の後ろを拾わない", () => {
  assert.deepEqual(salvageTruncatedItems(`{"note":{"x":1},"items":[{"name":"a"}],"extra":{"name":"b"}`), [
    { name: "a" },
  ]);
  assert.deepEqual(salvageTruncatedItems("not json"), []);
});
