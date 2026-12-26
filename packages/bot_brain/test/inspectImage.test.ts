import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createCanvas } from "@napi-rs/canvas";
import {
  imageInspectionRedraws,
  inspectGeneratedImage,
  isRequestedWriting,
  judgeImageInspection,
  judgeStrayText,
  judgeTextInspection,
  normalizeWrittenText,
  strayCharacters,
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

// --- 謎の文字の検査（#327） ---

const noStrayWithPhrase = { phrase_on: "card", other_writings: [] };
const noStray = { where: "none", has_writing: false };
const writing = (...texts: string[]) => ({
  phrase_on: "card",
  other_writings: texts.map((text) => ({ text, on: "poster" })),
});

test("宛名の無い絵: 文字が無いと答えれば合格、あると答えれば不合格", () => {
  assert.deepEqual(judgeStrayText(noStray), { ok: true });
  const stray = judgeStrayText({ where: "speech bubble", has_writing: true });
  assert.equal(stray.ok, false);
  assert.match(!stray.ok ? stray.reasons[0] : "", /stray text on speech bubble/);
  for (const parsed of [null, {}, { where: "none" }, { has_writing: "no" }]) {
    assert.equal(judgeStrayText(parsed).ok, false);
  }
});

test("宛名のある絵: 宛名以外の文字があれば不合格。読めない字（???）も文字として数える", () => {
  assert.deepEqual(judgeStrayText(noStrayWithPhrase, "テストさんへ"), { ok: true });
  // 謎の文字の多くは gemma に読めず「???」と写される。数えないと見逃しの大半がこれになる。
  const unreadable = judgeStrayText(writing("???"), "テストさんへ");
  assert.equal(unreadable.ok, false);
  assert.match(!unreadable.ok ? unreadable.reasons[0] : "", /stray text: "\?\?\?" on poster/);
  assert.equal(judgeStrayText(writing("No.66"), "テストさんへ").ok, false);
  assert.equal(judgeStrayText(writing("と265!"), "テストさんへ").ok, false);
});

test("宛名のある絵: 宛名そのもの（崩れて写ったもの・切れ端）は謎の文字として数えない", () => {
  for (const text of ["テストさんへ", "テスト\nさんへ", "テストさん", "テ?トさんへ", "ﾃｽﾄさんへ", "♡", "★"]) {
    assert.equal(judgeStrayText(writing(text), "テストさんへ").ok, true, text);
  }
  // 宛名より長いもの・字の重ならないものは数える。
  assert.equal(judgeStrayText(writing("テストさんへの手紙をどうぞ"), "テストさんへ").ok, false);
  assert.equal(judgeStrayText(writing("SONY"), "テストさんへ").ok, false);
});

test("宛名のある絵: 形の壊れた結果は不合格に倒す", () => {
  for (const parsed of [null, {}, { phrase_on: "card" }, { other_writings: "none" }]) {
    assert.equal(judgeStrayText(parsed, "テストさんへ").ok, false);
  }
});

test("謎の文字の揃え方は ? を残し、ほかの記号と空白を除く", () => {
  assert.equal(strayCharacters(" ? ? ♡ ★ "), "??");
  assert.equal(strayCharacters("Ｎｏ．６６"), "no66");
  assert.equal(isRequestedWriting("???", "テストさんへ"), false);
  assert.equal(isRequestedWriting("さんへ", "テストさんへ"), true);
  assert.equal(isRequestedWriting("", "テストさんへ"), false);
});

const ENV_KEYS = [
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
  "IMAGEGEN_BASE_URL",
  "IMAGEGEN_INSPECT",
  "IMAGEGEN_INSPECT_TEXT",
  "IMAGEGEN_INSPECT_STRAY",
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

const system = (body: any) => String(body.messages[0].content);
const isArmsRequest = (body: any) => system(body).includes("arms attached to the wrong side");
const isTextRequest = (body: any) => system(body).includes("You proofread the writing");
const isStrayRequest = (body: any) => system(body).includes("You look for unwanted writing");
/** 謎の文字の検査に「無い」と答える。宛名のある絵とない絵で形が違う。 */
const noStrayReply = (body: any) => (system(body).includes("phrase_on") ? noStrayWithPhrase : noStray);
const ollamaEnv = { OLLAMA_BASE_URL: "http://ollama.test:11434/v1", OLLAMA_MODEL: "test-model" };

test("検査は整形した画像を送り、num_ctx を送らず temperature を載せる。失敗は不合格", async (t) => {
  withEnv(t, ollamaEnv);
  const bodies: any[] = [];
  let fail = false;
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (fail) throw new Error("ollama down");
    return ollamaReply(isStrayRequest(body) ? noStrayReply(body) : clean);
  });

  assert.deepEqual(await inspectGeneratedImage(image), { ok: true });
  // 腕の繋がりは全体を見ないと分からないので、タイルは送らず全体像1枚だけ。
  const arms = bodies[0];
  assert.equal(isArmsRequest(arms), true);
  assert.equal(arms.messages[1].images.length, 1);
  assert.notEqual(arms.messages[1].images[0], png.toString("base64"));
  for (const body of bodies) {
    assert.equal("num_ctx" in body.options, false);
    assert.equal(typeof body.options.temperature, "number");
    assert.equal(typeof body.options.num_predict, "number");
  }

  fail = true;
  const failed = await inspectGeneratedImage(image);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.inspectionFailed, true);
});

test("IMAGEGEN_INSPECT=0 なら検査しない", async (t) => {
  withEnv(t, { ...ollamaEnv, IMAGEGEN_INSPECT: "0" });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("should not be called");
  });
  assert.equal((await inspectGeneratedImage(image)).ok, true);
  assert.equal(fetchMock.mock.callCount(), 0);
});

/** 文字が読める大きさの絵。タイルに割られる（832x1216 は本番の縦長と同じ）。 */
const tall = { data: createCanvas(832, 1216).toBuffer("image/png"), mimeType: "image/png", width: 832, height: 1216 };

test("書かせた言葉があれば、腕 → 宛名 → 謎の文字の順に別々に見る。全体＋タイルを送り、num_ctx を送らない", async (t) => {
  withEnv(t, ollamaEnv);
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (isTextRequest(body)) return ollamaReply(read("テストさんへ"));
    if (isStrayRequest(body)) return ollamaReply(noStrayReply(body));
    return ollamaReply(clean);
  });

  assert.deepEqual(await inspectGeneratedImage(tall, { words: "テストさんへ" }), { ok: true, texts: ["テストさんへ"] });
  assert.equal(bodies.length, 3);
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

  // 謎の文字は宛名とは別の呼び出しで、頼んだ言葉を伝えて数えさせない。
  const stray = bodies[2];
  assert.equal(isStrayRequest(stray), true);
  assert.match(system(stray), /the phrase "テストさんへ"/);
  assert.deepEqual(stray.format.required, ["phrase_on", "other_writings"]);
  assert.ok(stray.messages[1].images.length > 1);
  assert.equal("num_ctx" in stray.options, false);
  assert.equal(stray.options.temperature, 0);
});

test("書かせた言葉が無い絵でも、腕の後に謎の文字を見る", async (t) => {
  withEnv(t, ollamaEnv);
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    return ollamaReply(isStrayRequest(body) ? noStrayReply(body) : clean);
  });
  assert.deepEqual(await inspectGeneratedImage(tall), { ok: true });
  assert.deepEqual(await inspectGeneratedImage(tall, { words: "" }), { ok: true });
  assert.equal(bodies.length, 4);
  assert.deepEqual(bodies.map((body) => (isArmsRequest(body) ? "arms" : isStrayRequest(body) ? "stray" : "?")), [
    "arms",
    "stray",
    "arms",
    "stray",
  ]);
  assert.doesNotMatch(system(bodies[1]), /phrase/);
  assert.deepEqual(bodies[1].format.required, ["where", "has_writing"]);
});

test("謎の文字があれば不合格。検査が落ちたら inspectionFailed", async (t) => {
  withEnv(t, ollamaEnv);
  let strayReply: unknown = { where: "poster", has_writing: true };
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    if (!isStrayRequest(JSON.parse(init.body))) return ollamaReply(clean);
    if (strayReply instanceof Error) throw strayReply;
    return ollamaReply(strayReply);
  });

  const stray = await inspectGeneratedImage(tall);
  assert.equal(stray.ok, false);
  assert.equal(!stray.ok && stray.inspectionFailed, undefined);

  strayReply = new Error("ollama down");
  const failed = await inspectGeneratedImage(tall);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.inspectionFailed, true);
});

test("腕で落ちた絵は、文字を見ずに不合格", async (t) => {
  withEnv(t, ollamaEnv);
  const fetchMock = t.mock.method(globalThis, "fetch", async () => ollamaReply(swapped));
  assert.equal((await inspectGeneratedImage(tall, { words: "テストさんへ" })).ok, false);
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("宛名が崩れていれば謎の文字は見ずに不合格。宛名の検査が落ちたら inspectionFailed", async (t) => {
  withEnv(t, ollamaEnv);
  let textReply: unknown = read("テストさん", "different");
  let strayCalls = 0;
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    if (isStrayRequest(body)) {
      strayCalls++;
      return ollamaReply(noStrayReply(body));
    }
    if (!isTextRequest(body)) return ollamaReply(clean);
    if (textReply instanceof Error) throw textReply;
    return ollamaReply(textReply);
  });

  const broken = await inspectGeneratedImage(tall, { words: "テストさんへ" });
  assert.equal(broken.ok, false);
  assert.equal(!broken.ok && broken.inspectionFailed, undefined);
  assert.equal(strayCalls, 0);

  textReply = new Error("ollama down");
  const failed = await inspectGeneratedImage(tall, { words: "テストさんへ" });
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.inspectionFailed, true);
});

test("IMAGEGEN_INSPECT_TEXT=0 / IMAGEGEN_INSPECT_STRAY=0 で、それぞれの検査だけ止まる", async (t) => {
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (isTextRequest(body)) return ollamaReply(read("テストさんへ"));
    return ollamaReply(isStrayRequest(body) ? noStrayReply(body) : clean);
  });
  const kinds = () =>
    bodies.splice(0).map((body) => (isArmsRequest(body) ? "arms" : isTextRequest(body) ? "text" : "stray"));

  withEnv(t, { ...ollamaEnv, IMAGEGEN_INSPECT_TEXT: "0" });
  assert.deepEqual(await inspectGeneratedImage(tall, { words: "テストさんへ" }), { ok: true });
  assert.deepEqual(kinds(), ["arms", "stray"]);

  process.env.IMAGEGEN_INSPECT_TEXT = "1";
  process.env.IMAGEGEN_INSPECT_STRAY = "0";
  assert.deepEqual(await inspectGeneratedImage(tall, { words: "テストさんへ" }), { ok: true, texts: ["テストさんへ"] });
  assert.deepEqual(kinds(), ["arms", "text"]);
});

/** シーン変換・生成サイドカー・検査を URL と system プロンプトで振り分ける。謎の文字は既定で「無い」と答える。 */
function mockPipeline(t: TestContext, inspections: unknown[], texts: unknown[] = [], strays: unknown[] = []) {
  const counts = { generate: 0, inspect: 0, text: 0, stray: 0 };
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
    if (isStrayRequest(body)) {
      const result = strays[counts.stray++] ?? noStrayReply(body);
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
  ...ollamaEnv,
  IMAGEGEN_BASE_URL: "http://imagegen.test:7998",
};

test("不合格なら描き直し、通った絵を返す", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [swapped, clean]);
  assert.ok(await generateImage("今日は本を読んだよ"));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0, stray: 1 });
});

test("描き直しても通らなければ絵を添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [swapped, swapped, swapped]);
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  // 既定は描き直し2回なので、3枚描いて3枚とも落ちたら諦める。
  assert.deepEqual(counts, { generate: 3, inspect: 3, text: 0, stray: 0 });
});

test("謎の文字があれば描き直し、無い絵を返す。描き直しても出れば絵を添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean, clean, clean, clean], [], [
    { where: "poster", has_writing: true },
    noStray,
    { where: "sign", has_writing: true },
    { where: "speech bubble", has_writing: true },
    { where: "book cover", has_writing: true },
  ]);
  assert.ok(await generateImage("今日は本を読んだよ"));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0, stray: 2 });
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  assert.deepEqual(counts, { generate: 5, inspect: 5, text: 0, stray: 5 });
});

const gift = {
  words: "テストさんへ",
  sentence: 'Bot-tan holds out a handwritten letter with both hands, and the letter clearly reads "テストさんへ".',
};

test("書かせた言葉が崩れていれば描き直し、読めた絵を返す", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean], [read("テストさん", "different"), read("テストさんへ")]);
  assert.ok(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", writing: gift }));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 2, stray: 1 });
});

test("宛名は正しくても謎の文字があれば描き直す。宛名は謎の文字として数えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean], [read("テストさんへ"), read("テストさんへ")], [
    writing("テストさんへ", "???"),
    writing("テストさんへ"),
  ]);
  assert.ok(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", writing: gift }));
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 2, stray: 2 });
});

test("描き直しても文字が崩れていれば、絵を添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [clean, clean, clean], [
    read("いかてんさんへ", "different"),
    read("テスト", "different"),
    read("テストさへ", "different"),
  ]);
  assert.equal(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", writing: gift }), null);
  assert.deepEqual(counts, { generate: 3, inspect: 3, text: 3, stray: 0 });
});

test("描き直しは腕・宛名・謎の文字で共通の1本の回数で、既定2回。0〜2に収める", async (t) => {
  withEnv(t, {});
  assert.equal(imageInspectionRedraws(), 2);
  for (const [raw, expected] of [["0", 0], ["1", 1], ["2", 2], ["5", 2], ["-1", 2], ["abc", 2], [" ", 2]] as const) {
    process.env.IMAGEGEN_INSPECT_REDRAWS = raw;
    assert.equal(imageInspectionRedraws(), expected, raw);
  }
});

test("描き直しを1回に戻せば、2枚で諦める", async (t) => {
  withEnv(t, { ...pipelineEnv, IMAGEGEN_INSPECT_REDRAWS: "1" });
  const counts = mockPipeline(t, [swapped, swapped, swapped]);
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0, stray: 0 });
});

test("検査そのものが落ちたら描き直さず、絵も添えない", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [new Error("ollama down")]);
  assert.equal(await generateImage("今日は本を読んだよ"), null);
  assert.deepEqual(counts, { generate: 1, inspect: 1, text: 0, stray: 0 });
});

// --- 呼び出し元が渡す描き直しの上限と締め切り（気まぐれの場面絵、#345） ---

test("maxRedraws は env より少なくするときだけ効く（既定2 → 1回で2枚、env 0 なら1枚）", async (t) => {
  withEnv(t, pipelineEnv);
  const counts = mockPipeline(t, [swapped, swapped, swapped]);
  assert.equal(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", maxRedraws: 1 }), null);
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0, stray: 0 });

  process.env.IMAGEGEN_INSPECT_REDRAWS = "0";
  assert.equal(await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", maxRedraws: 1 }), null);
  assert.deepEqual(counts, { generate: 3, inspect: 3, text: 0, stray: 0 });
});

/** Date.now を偽の時計にし、サイドカーの1枚ごとに drawMs だけ進める。 */
function fakeDrawClock(t: TestContext, drawMs: number) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  return {
    now: () => now,
    /** mockPipeline の後に呼ぶ（その fetch を包む）。 */
    advanceOnGenerate() {
      const inner = globalThis.fetch;
      t.mock.method(globalThis, "fetch", async (url: any, init: any) => {
        if (String(url).endsWith("/generate")) now += drawMs;
        return inner(url, init);
      });
    },
  };
}

test("締め切りまでに1枚描く時間が無ければ、サイドカーを叩かない", async (t) => {
  withEnv(t, pipelineEnv);
  const clock = fakeDrawClock(t, 60_000);
  const counts = mockPipeline(t, [clean]);
  clock.advanceOnGenerate();
  const result = await generateImage("今日は本を読んだよ", undefined, {
    purpose: "picture", deadline: clock.now() + 80_000, minAttemptMs: 90_000,
  });
  assert.equal(result, null);
  assert.equal(counts.generate, 0);
});

test("1枚目が不合格でも、残り時間が足りなければ描き直さない（0回で打ち切る）", async (t) => {
  withEnv(t, pipelineEnv);
  const clock = fakeDrawClock(t, 60_000);
  const counts = mockPipeline(t, [swapped, clean]);
  clock.advanceOnGenerate();
  const result = await generateImage("今日は本を読んだよ", undefined, {
    purpose: "picture", maxRedraws: 1, deadline: clock.now() + 140_000, minAttemptMs: 90_000,
  });
  assert.equal(result, null);
  assert.deepEqual(counts, { generate: 1, inspect: 1, text: 0, stray: 0 });
});

test("残り時間があれば描き直しは1回まで行い、通った絵を返す", async (t) => {
  withEnv(t, pipelineEnv);
  const clock = fakeDrawClock(t, 60_000);
  const counts = mockPipeline(t, [swapped, clean]);
  clock.advanceOnGenerate();
  const result = await generateImage("今日は本を読んだよ", undefined, {
    purpose: "picture", maxRedraws: 1, deadline: clock.now() + 300_000, minAttemptMs: 90_000,
  });
  assert.ok(result);
  assert.deepEqual(counts, { generate: 2, inspect: 2, text: 0, stray: 1 });
});

test("締め切りを過ぎてから描き上がった絵は、検査に通っても返さない", async (t) => {
  withEnv(t, pipelineEnv);
  const clock = fakeDrawClock(t, 200_000);
  mockPipeline(t, [clean]);
  clock.advanceOnGenerate();
  const result = await generateImage("今日は本を読んだよ", undefined, {
    purpose: "picture", deadline: clock.now() + 150_000, minAttemptMs: 90_000,
  });
  assert.equal(result, null);
});

test("サイドカーへのリクエストは残り時間で切る（既定より短いときだけ）", async (t) => {
  withEnv(t, pipelineEnv);
  const clock = fakeDrawClock(t, 0);
  mockPipeline(t, [clean]);
  const timeouts: number[] = [];
  const realTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    return realTimeout.call(AbortSignal, ms);
  });
  await generateImage("今日は本を読んだよ", undefined, { purpose: "picture", deadline: clock.now() + 120_000 });
  await generateImage("今日は本を読んだよ", undefined, { purpose: "picture" });
  // 既定は MOSS 300秒。締め切りがあれば残りの120秒で切り、無ければ既定のまま。
  assert.ok(timeouts.includes(120_000), JSON.stringify(timeouts));
  assert.ok(timeouts.includes(300_000), JSON.stringify(timeouts));
});
