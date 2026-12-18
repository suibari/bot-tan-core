import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import {
  inspectGeneratedImage,
  judgeImageInspection,
  judgeTextInspection,
  normalizeWrittenText,
} from "../src/ai/inspectImage.js";
import { generateImage } from "../src/ai/generateImage.js";

const arm = (shoulder: string, hand: string) => ({
  visible: true,
  shoulder_side: shoulder,
  hand_side: hand,
  crosses_body: shoulder !== hand,
  occluded_by: "nothing",
});
const clean = { right_arm: arm("viewer_right", "viewer_right"), left_arm: arm("viewer_left", "viewer_left"), arm_count: 2, verdict: "ok" };
// 2026-10-01 に投稿された絵を本番の gemma が読んだ結果そのまま。
const swapped = { right_arm: arm("viewer_right", "viewer_left"), left_arm: arm("viewer_left", "viewer_left"), arm_count: 2, verdict: "wrong" };

test("腕の付き方が正しければ合格", () => {
  assert.deepEqual(judgeImageInspection(clean), { ok: true });
});

test("腕の左右逆は不合格で、どの腕かを理由に残す", () => {
  const result = judgeImageInspection(swapped);
  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.reasons[0] : "", /right_arm: viewer_right -> viewer_left/);
});

test("人物が2人いて腕を4本と数えても、verdict が ok なら落とさない", () => {
  assert.equal(judgeImageInspection({ ...clean, arm_count: 4 }).ok, true);
});

test("形の壊れた結果は不合格に倒す", () => {
  for (const parsed of [null, {}, { ...clean, verdict: "maybe" }]) {
    assert.equal(judgeImageInspection(parsed).ok, false);
  }
});

// --- 書かせた文字の検査（#327） ---

const read = (seen: string, verdict = "exact") => ({ seen, verdict });

test("書かせた言葉がそのまま読めれば合格", () => {
  assert.deepEqual(judgeTextInspection(read("すいばりさんへ"), "すいばりさんへ"), { ok: true, texts: ["すいばりさんへ"] });
});

test("空白・記号・全角半角の違いは揃えてから比べる", () => {
  // 改行で2行に分かれた宛名、ハートや☆、全角英字。
  assert.equal(judgeTextInspection(read("すいばり\nさんへ♡"), "すいばりさんへ").ok, true);
  assert.equal(judgeTextInspection(read("ぽぷりぃさんへ"), "ぽぷりぃ☆さんへ").ok, true);
  assert.equal(judgeTextInspection(read("ＴＯ ＸＹＺ"), "To XYZ").ok, true);
  assert.equal(normalizeWrittenText(" Ａ・ｂ！ さん♡へ "), "abさんへ");
});

test("言葉の前後に別の文字が続いていても、言葉が丸ごとあれば合格", () => {
  assert.equal(judgeTextInspection(read("ぽぷりぃさんへと265!", "different"), "ぽぷりぃさんへ").ok, true);
});

test("1文字でも違えば不合格で、写した文字を理由に残す", () => {
  // 2026-12-17 に投稿された崩れ方と同じ形（名前の前半が別の字になる）。
  const broken = judgeTextInspection(read("いかてんちゃんへ", "different"), "ぽてとちゃんへ");
  assert.equal(broken.ok, false);
  assert.match(!broken.ok ? broken.reasons[0] : "", /expected "ぽてとちゃんへ", saw "いかてんちゃんへ" \(different\)/);
  // 濁点・半濁点、小さい仮名の脱落も1文字違いとして落とす（2026-12-18 オーナー決定）。
  assert.equal(judgeTextInspection(read("すいぱりさんへ"), "すいばりさんへ").ok, false);
  assert.equal(judgeTextInspection(read("ぽぷりさんへ"), "ぽぷりぃさんへ").ok, false);
  assert.equal(judgeTextInspection(read("もちもちさん"), "もちもちさんへ").ok, false);
});

test("verdict が exact でも、写した文字が違えば不合格", () => {
  assert.equal(judgeTextInspection(read("くまハパさんへ", "exact"), "くまパパさんへ").ok, false);
});

test("形の壊れた校正結果は不合格に倒す", () => {
  for (const parsed of [null, {}, { seen: 1, verdict: "exact" }, { verdict: "exact" }]) {
    assert.equal(judgeTextInspection(parsed, "テストさんへ").ok, false);
  }
});

const ENV_KEYS = [
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
  "IMAGEGEN_BASE_URL",
  "IMAGEGEN_INSPECT",
  "IMAGEGEN_INSPECT_TEXT",
  "IMAGEGEN_INSPECT_REDRAWS",
  "IMAGEGEN_ENGINE",
  "AI_IMAGE_TILES",
  "AI_ROUTE_BSKY_IMAGE",
];

function withEnv(t: TestContext, env: Record<string, string | undefined>): void {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) if (value !== undefined) process.env[key] = value;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const png = createCanvas(64, 64).toBuffer("image/png");
const image = { data: png, mimeType: "image/png", width: 64, height: 64 };
const ollamaReply = (content: unknown) =>
  new Response(JSON.stringify({ message: { content: JSON.stringify(content) } }));

test("検査は整形した画像を送り、num_ctx を送らず temperature を載せる。失敗は不合格", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" });
  let body: any;
  let fail = false;
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    body = JSON.parse(init.body);
    if (fail) throw new Error("ollama down");
    return ollamaReply(clean);
  });

  assert.deepEqual(await inspectGeneratedImage(image), { ok: true });
  // 腕の繋がりは全体を見ないと分からないので、タイルは送らず全体像1枚だけ。
  assert.equal(body.messages[1].images.length, 1);
  assert.notEqual(body.messages[1].images[0], png.toString("base64"));
  assert.equal("num_ctx" in body.options, false);
  assert.equal(typeof body.options.temperature, "number");
  assert.equal(typeof body.options.num_predict, "number");

  fail = true;
  const failed = await inspectGeneratedImage(image);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.inspectionFailed, true);
});

test("IMAGEGEN_INSPECT=0 なら検査しない", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model", IMAGEGEN_INSPECT: "0" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("should not be called");
  });
  assert.equal((await inspectGeneratedImage(image)).ok, true);
  assert.equal(fetchMock.mock.callCount(), 0);
});

const isArmsRequest = (body: any) => String(body.messages[0].content).includes("arms attached to the wrong side");
const isTextRequest = (body: any) => String(body.messages[0].content).includes("You proofread the writing");

/** 文字が読める大きさの絵。タイルに割られる（832x1216 は本番の縦長と同じ）。 */
const tall = { data: createCanvas(832, 1216).toBuffer("image/png"), mimeType: "image/png", width: 832, height: 1216 };

test("書かせた言葉があれば、腕の後に文字も見る。言葉を渡し、全体＋タイルを送り、num_ctx を送らない", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" });
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return ollamaReply(isTextRequest(body) ? read("テストさんへ") : clean);
  });

  assert.deepEqual(await inspectGeneratedImage(tall, { words: "テストさんへ" }), { ok: true, texts: ["テストさんへ"] });
  assert.equal(bodies.length, 2);
  assert.equal(isArmsRequest(bodies[0]), true);
  assert.equal(bodies[0].messages[1].images.length, 1);

  const text = bodies[1];
  assert.equal(isTextRequest(text), true);
  assert.match(text.messages[1].content, /Intended phrase: "テストさんへ"/);
  // 小さい文字はタイルでしか読めないので、全体に続けてタイルも送る。
  assert.ok(text.messages[1].images.length > 1);
  assert.equal("num_ctx" in text.options, false);
  assert.equal(text.options.temperature, 0);
  assert.equal(typeof text.options.num_predict, "number");
  assert.deepEqual(text.format.required, ["seen", "verdict"]);
});

test("書かせた言葉が無い絵は、従来どおり腕だけを見る", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => ollamaReply(clean));
  assert.deepEqual(await inspectGeneratedImage(tall), { ok: true });
  assert.deepEqual(await inspectGeneratedImage(tall, { words: "" }), { ok: true });
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("腕で落ちた絵は、文字を見ずに不合格", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => ollamaReply(swapped));
  assert.equal((await inspectGeneratedImage(tall, { words: "テストさんへ" })).ok, false);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("文字が崩れていれば不合格。文字の検査が落ちたら inspectionFailed", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" });
  let textReply: unknown = read("テストさん", "different");
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    if (!isTextRequest(JSON.parse(init.body))) return ollamaReply(clean);
    if (textReply instanceof Error) throw textReply;
    return ollamaReply(textReply);
  });

  const broken = await inspectGeneratedImage(tall, { words: "テストさんへ" });
  assert.equal(broken.ok, false);
  assert.equal(!broken.ok && broken.inspectionFailed, undefined);

  textReply = new Error("ollama down");
  const failed = await inspectGeneratedImage(tall, { words: "テストさんへ" });
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.inspectionFailed, true);
});

test("IMAGEGEN_INSPECT_TEXT=0 なら文字の検査だけ止まり、腕は見る", async (t) => {
  withEnv(t, { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model", IMAGEGEN_INSPECT_TEXT: "0" });
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    bodies.push(JSON.parse(init.body));
    return ollamaReply(clean);
  });
  assert.deepEqual(await inspectGeneratedImage(tall, { words: "テストさんへ" }), { ok: true });
  assert.equal(bodies.length, 1);
  assert.equal(isArmsRequest(bodies[0]), true);
});

/** シーン変換・生成サイドカー・検査を URL と system プロンプトで振り分ける。 */
function mockPipeline(t: TestContext, inspections: unknown[], texts: unknown[] = []) {
  const counts = { generate: 0, inspect: 0, text: 0 };
  t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
    if (String(url).endsWith("/generate")) {
      counts.generate++;
      return new Response(JSON.stringify({ image_b64: png.toString("base64"), mime_type: "image/png", width: 64, height: 64 }));
    }
    const body = JSON.parse(init.body);
    if (isArmsRequest(body)) {
      const result = inspections[counts.inspect++];
      if (result instanceof Error) throw result;
      return ollamaReply(result);
    }
    if (isTextRequest(body)) {
      const result = texts[counts.text++];
      if (result instanceof Error) throw result;
      return ollamaReply(result);
    }
    return ollamaReply({
      pose: ["sitting"],
      expression: ["smile"],
      action: ["reading book"],
      setting: ["indoors", "living room"],
      objects: ["book", "cup"],
      companions: [],
      framing: "upper-body",
      outdoor: false,
    });
  });
  return counts;
}

const pipelineEnv = {
  OLLAMA_BASE_URL: "http://ollama.test:11434/v1",
  OLLAMA_MODEL: "test-model",
  IMAGEGEN_BASE_URL: "http://imagegen.test:7998",
};

test("不合格なら描き直し、通った絵を返す", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [swapped, clean]);
  assert.ok(await generateImage("今日は本を読んだよ"));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0 });
});

test("描き直しても通らなければ絵を添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [swapped, swapped]);
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0 });
});

const gift = {
  words: "テストさんへ",
  sentence: 'Bot-tan holds out a handwritten letter with both hands, and the letter clearly reads "テストさんへ".',
};

test("書かせた言葉が崩れていれば描き直し、読めた絵を返す", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean], [read("テストさん", "different"), read("テストさんへ")]);
  assert.ok(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", writing: gift }));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 2 });
});

test("描き直しても文字が崩れていれば、絵を添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean], [read("いかてんさんへ", "different"), read("テスト", "different")]);
  assert.equal(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", writing: gift }), null);
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 2 });
});

test("検査そのものが落ちたら描き直さず、絵も添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [new Error("ollama down")]);
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  assert.deepEqual(counts, { generate: 1, inspect: 1, text: 0 });
});
