import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { prepareOllamaGrounding, researchItemCount } from "../src/ai/grounding.js";
import {
  fitOllamaMessages,
  toOllamaMessages,
} from "../src/ai/generationClient.js";

/**
 * 非同期リサーチの入口と出口。
 *
 * prepareOllamaGrounding 自体は検索しない。語（新語）の調べものは、生成の前に
 * liveResearch.ts がその場で行い、結果を researchMemory として渡してくる。
 * URL は同期。「このリンク見て」に「あとで読むね」では会話にならないので、
 * リプライ生成の前に読んでから返す。
 */

const replyParams = (text: string) => ({
  model: "local-test",
  contents: [{ role: "user", parts: [{ text }] }],
  config: { tools: [{ googleSearch: {} }] },
});

/** plan / research が呼ばれたら即失敗させる。同期パスは検索してはいけない。 */
const forbidResearch = {
  plan: async () => {
    assert.fail("同期パスで planner を呼んではいけない");
  },
  research: async () => {
    assert.fail("同期パスで検索してはいけない");
  },
};

test("調べた事実があればリプライの根拠として差し込む", async () => {
  const remembered = "- 薬屋のひとりごと 第3期 — 10月2日放送開始";
  const result = await prepareOllamaGrounding(
    "BSKY_AFFIRMATIVE_REPLY",
    replyParams("今期のアニメ何が面白い？"),
    forbidResearch,
    { researchMemory: remembered },
  );
  const contents = JSON.stringify(result.contents);
  assert.match(contents, /grounding_research/);
  assert.match(contents, /薬屋のひとりごと 第3期/);
  // 固有名詞の出所を「投稿か調査ブロック」に限定する。返信ではユーザー自身が書いた語
  // （カード名・作品名）を使えないと会話にならないので、調査ブロックだけには絞らない。
  assert.match(contents, /verbatim either in the user's own post or in the research above/);
  assert.doesNotMatch(contents, /must appear verbatim in the research above/);
  // 材料の語を組み合わせて新しい話を作らせない（評価で人物とカードの関係を取り違えた）。
  assert.match(contents, /材料の一文に書いてあるとおりにだけ言う/);
  // 「1つ触れる」は禁止より後ろに置く（禁止を後ろにすると触れること自体をやめる）。
  assert.ok(contents.indexOf("1つ選び") > contents.indexOf("材料の一文に書いてあるとおり"));
  // 材料に合わせてユーザーの言葉を言い換えさせない。
  assert.match(contents, /材料に合わせて言い換えたり訂正したりしない/);
  assert.ok(contents.indexOf("1つ選び") > contents.indexOf("言い換えたり訂正したり"));
});

test("調べた事実が無ければ、知ったかぶりを禁じるが「知らない」とは言わせない", async () => {
  for (const remembered of [undefined, null, "   "]) {
    const result = await prepareOllamaGrounding(
      "BSKY_AFFIRMATIVE_REPLY",
      replyParams("今期のアニメ何が面白い？"),
      forbidResearch,
      { researchMemory: remembered },
    );
    const contents = JSON.stringify(result.contents);
    assert.match(contents, /Do not invent facts/);
    // その場で調べるようになったので、「知らない」「調べておく」と口に出させない（2026-11-07）。
    assert.match(contents, /Do not say that you do not know it/);
    assert.doesNotMatch(contents, /say so plainly/);
    assert.doesNotMatch(contents, /verbatim/);
  }
});

test("会話では、聞かれたことが分からなければ「分からない」と言わせる（#466）", async () => {
  const result = await prepareOllamaGrounding(
    "BSKY_CONVERSATION",
    replyParams("平均はいくつ？"),
    forbidResearch,
  );
  const contents = JSON.stringify(result.contents);
  assert.match(contents, /Do not invent facts/);
  assert.match(contents, /plainly say you don't know the rest/);
  assert.match(contents, /残りは「分からない」と正直に言うこと/);
  assert.doesNotMatch(contents, /Do not say that you do not know it/);
  assert.match(contents, /「調べておく」とは言わない/);
});

test("会話機能でも同期パスでは検索しない", async () => {
  const result = await prepareOllamaGrounding(
    "BSKY_CONVERSATION",
    replyParams("最近のニュース教えて"),
    forbidResearch,
  );
  assert.doesNotMatch(JSON.stringify(result.config), /googleSearch|urlContext/);
});

test("知ったかぶりの禁止は予算トリムで消えない", async () => {
  // fitOllamaMessages は予算超過時に <grounding_research> を最初に半減→削除する。
  // 指示をそこへ包むと、会話が伸びたときに真っ先に消えてしまう。deferred は
  // 全リプライが通る経路なので、包まずに残ることをここで固定する。
  const result = await prepareOllamaGrounding(
    "BSKY_AFFIRMATIVE_REPLY",
    {
      model: "local-test",
      contents: [
        { role: "user", parts: [{ text: "昔の話".repeat(2_000) }] },
        { role: "model", parts: [{ text: "うんうん".repeat(2_000) }] },
        { role: "user", parts: [{ text: "最新のアニメ教えて" }] },
      ],
      config: { systemInstruction: "ペルソナ", tools: [{ googleSearch: {} }] },
    },
    forbidResearch,
  );

  const { messages } = fitOllamaMessages(toOllamaMessages(result), { budget: 200 });
  const joined = messages.map((message) => message.content).join("\n");
  assert.match(joined, /知ったかぶり/, "トリム後も残る");
});

test("貼られたリンクはその場で読んでから返す", async () => {
  // 語と違い URL は非同期にしない。読んだ結果を根拠として同じターンで使う。
  let researched: { queries: string[]; urls: string[] } | undefined;
  let limits: { maxItems?: number; outputTokens?: number } | undefined;
  const result = await prepareOllamaGrounding(
    "BSKY_AFFIRMATIVE_REPLY",
    replyParams("これ見て https://example.com/a"),
    {
      plan: async () => {
        assert.fail("URL の取得に planner は要らない");
      },
      research: async (input, summaryLimits) => {
        researched = input;
        limits = summaryLimits;
        return "- 記事タイトル — 要約";
      },
    },
    { urls: ["https://example.com/a"] },
  );

  assert.deepEqual(researched, { queries: [], urls: ["https://example.com/a"] });
  // ユーザーが待っている間に走るので、バッチ用（20項目/2048）より絞った上限で要約させる。
  assert.deepEqual(limits, { maxItems: 8, outputTokens: 1024 });
  const contents = JSON.stringify(result.contents);
  assert.match(contents, /grounding_research/);
  assert.match(contents, /記事タイトル/);
});

test("リンクが読めなければ「知らない」経路へ落とす", async () => {
  // 読めなかったのに知ったかぶりをさせない。カードの title / description は
  // プロンプト側に残っているので、リプライ自体は成立する。
  const result = await prepareOllamaGrounding(
    "BSKY_AFFIRMATIVE_REPLY",
    replyParams("これ見て https://example.com/a"),
    {
      research: async () => {
        throw new Error("SPA で本文が取れない");
      },
    },
    { urls: ["https://example.com/a"] },
  );
  assert.match(JSON.stringify(result.contents), /Do not invent facts/);
});

test("リンクと記憶の両方があれば両方を根拠にする", async () => {
  const result = await prepareOllamaGrounding(
    "BSKY_CONVERSATION",
    replyParams("これ見て https://example.com/a"),
    { research: async () => "- リンクの中身" },
    {
      urls: ["https://example.com/a"],
      researchMemory: "- 前に調べた事実",
    },
  );
  const contents = JSON.stringify(result.contents);
  assert.match(contents, /リンクの中身/);
  assert.match(contents, /前に調べた事実/);
});

test("リンクや記憶を渡したときは成功ログを残す", async () => {
  const log = mock.method(console, "log", () => {});
  try {
    await prepareOllamaGrounding(
      "BSKY_AFFIRMATIVE_REPLY",
      replyParams("これ見て https://example.com/a"),
      { research: async () => "- 項目1 — 詳細\n- 項目2 — 詳細\n\nSources:\n- https://example.com/a" },
      { urls: ["https://example.com/a"], researchMemory: "Jev\n概要" },
    );
    const lines = log.mock.calls.map((call) => String(call.arguments[0]));
    const line = lines.find((value) => value.includes("[AI_GROUNDING]"));
    assert.ok(line, "成功時のログが無い");
    assert.match(line, /feature=BSKY_AFFIRMATIVE_REPLY deferred links=1 linkItems=2 linkChars=\d+ memoryChars=6/);
  } finally {
    log.mock.restore();
  }
});

test("根拠が何も無いリプライでは成功ログを出さない", async () => {
  const log = mock.method(console, "log", () => {});
  try {
    await prepareOllamaGrounding("BSKY_AFFIRMATIVE_REPLY", replyParams("おはよう"), forbidResearch);
    assert.ok(log.mock.calls.every((call) => !String(call.arguments[0]).includes("[AI_GROUNDING]")));
  } finally {
    log.mock.restore();
  }
});

test("researchItemCount は出典の行を項目に数えない", () => {
  assert.equal(researchItemCount("- a — b\n- c — d\n\nSources:\n- https://x\n- https://y"), 2);
  assert.equal(researchItemCount(""), 0);
});
