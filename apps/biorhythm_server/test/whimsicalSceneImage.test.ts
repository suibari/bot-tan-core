import assert from "node:assert/strict";
import test from "node:test";
import {
  WHIMSICAL_IMAGE_MAX_REDRAWS,
  WHIMSICAL_IMAGE_MIN_ATTEMPT_MS,
  WHIMSICAL_IMAGE_WAIT_MS,
  buildWhimsicalImages,
  whimsicalImageSource,
  whimsicalSceneAlt,
  type WhimsicalImageDeps,
} from "../src/whimsicalSceneImage.js";

// AI・DB・サイドカーは呼ばない。順序・枠・締め切りの契約だけを見る。

const spriteImage = {
  dataBase64: "c3ByaXRl", mimeType: "image/png", width: 1200, height: 675, alt: "いまの全肯定botたんのドット絵。本を読んでいる",
};
const drawn = { data: Buffer.from("scene"), mimeType: "image/png", width: 1024, height: 1024 };
const input = {
  pendingSprite: { id: 42, enqueuedAt: 1_000_000 },
  textJa: "雨の音を聞きながら、のんびり本を読んでるよ。みんなは何してる？",
  currentActivity: "窓際で本を読んでいる",
  state: { status: "Relax", schoolNap: false },
};

/** 偽の時計と呼び出し記録。spriteMs・generateMs だけ時計を進める（実際には待たない）。 */
function fakeDeps(options: {
  available?: boolean;
  spriteMs?: number;
  generateMs?: number;
  claim?: { status: string; day: string } | Error;
  generated?: typeof drawn | null;
  sprite?: typeof spriteImage | undefined;
} = {}) {
  let now = 2_000_000;
  const calls: string[] = [];
  const generateOptions: Parameters<WhimsicalImageDeps["generate"]>[1][] = [];
  const sources: string[] = [];
  const deps: WhimsicalImageDeps = {
    now: () => now,
    available: () => {
      calls.push("available");
      return options.available ?? true;
    },
    sprite: async (pending) => {
      calls.push(`sprite:start:${pending?.id}`);
      now += options.spriteMs ?? 60_000;
      calls.push("sprite:end");
      return "sprite" in options ? options.sprite : spriteImage;
    },
    claim: async (sourceUri) => {
      calls.push("claim");
      assert.match(sourceUri, /^whimsical:/);
      if (options.claim instanceof Error) throw options.claim;
      return options.claim ?? { status: "claimed", day: "2026-12-20" };
    },
    release: async (_sourceUri, day) => {
      calls.push(`release:${day}`);
    },
    generate: async (source, generateOption) => {
      calls.push("generate:start");
      sources.push(source);
      generateOptions.push(generateOption);
      now += options.generateMs ?? 70_000;
      calls.push("generate:end");
      return options.generated === undefined ? drawn : options.generated;
    },
  };
  return { deps, calls, generateOptions, sources, start: now };
}

test("毎回描く: ドット絵の待ちが終わってから枠を取り、場面絵を描く", async () => {
  const { deps, calls, generateOptions, sources, start } = fakeDeps();
  const result = await buildWhimsicalImages(input, deps);
  assert.deepEqual(calls, [
    "sprite:start:42", "sprite:end", "available", "claim", "generate:start", "generate:end",
  ]);
  assert.deepEqual(result.sprite, spriteImage);
  assert.deepEqual(result.scene, {
    dataBase64: drawn.data.toString("base64"),
    mimeType: "image/png",
    width: 1024,
    height: 1024,
    alt: whimsicalSceneAlt(input.textJa),
  });
  assert.match(result.scene!.alt, /^全肯定botたんの気まぐれのひとコマ。雨の音を聞きながら/);
  // 締め切りは絵待ちの開始から300秒。描き直しは1回、服の材料はそのまま渡す
  assert.equal(generateOptions[0].deadline, start + WHIMSICAL_IMAGE_WAIT_MS);
  assert.equal(generateOptions[0].maxRedraws, 1);
  assert.equal(WHIMSICAL_IMAGE_MAX_REDRAWS, 1);
  assert.equal(generateOptions[0].minAttemptMs, WHIMSICAL_IMAGE_MIN_ATTEMPT_MS);
  assert.deepEqual(generateOptions[0].state, input.state);
  assert.equal(sources[0], whimsicalImageSource(input.textJa, input.currentActivity));
  assert.match(sources[0], /いましていること\n窓際で本を読んでいる/);
  assert.match(sources[0], /気まぐれポスト\n雨の音を聞きながら/);
});

test("毎回描く: 何度呼んでも、そのたびに枠を取って描く（間引かない）", async () => {
  for (let i = 0; i < 5; i++) {
    const { deps, calls } = fakeDeps();
    const result = await buildWhimsicalImages(input, deps);
    assert.ok(calls.includes("generate:start"));
    assert.ok(result.scene);
  }
});

test("画像生成が使えない環境（サイドカー未設定）では枠も取らず、ドット絵だけ", async () => {
  const { deps, calls } = fakeDeps({ available: false });
  const result = await buildWhimsicalImages(input, deps);
  assert.deepEqual(calls, ["sprite:start:42", "sprite:end", "available"]);
  assert.deepEqual(result, { sprite: spriteImage });
});

for (const [label, claim] of [
  ["上限", { status: "limited", day: "2026-12-20" }],
  ["無効", { status: "disabled", day: "2026-12-20" }],
  ["DB が見えない", new Error("db down")],
] as const) {
  test(`枠が取れない（${label}）なら描かず、ドット絵だけで出す`, async () => {
    const { deps, calls } = fakeDeps({ claim });
    const result = await buildWhimsicalImages(input, deps);
    assert.ok(calls.includes("claim"));
    assert.ok(!calls.includes("generate:start"));
    assert.ok(!calls.some((call) => call.startsWith("release")));
    assert.deepEqual(result, { sprite: spriteImage });
  });
}

test("描けなかった（生成失敗・検査不合格）ら枠を返し、場面絵なしで出す", async () => {
  const { deps, calls } = fakeDeps({ generated: null });
  const result = await buildWhimsicalImages(input, deps);
  assert.deepEqual(calls.slice(-2), ["generate:end", "release:2026-12-20"]);
  assert.deepEqual(result, { sprite: spriteImage });
});

test("絵待ちが合計300秒を超えたら、描けた場面絵も付けず枠を返す（投稿は止めない）", async () => {
  // ドット絵150秒＋場面絵160秒 = 310秒
  const { deps, calls } = fakeDeps({ spriteMs: 150_000, generateMs: 160_000 });
  const result = await buildWhimsicalImages(input, deps);
  assert.ok(calls.includes("release:2026-12-20"));
  assert.deepEqual(result, { sprite: spriteImage });
});

test("ドット絵の待ちで1枚描く時間が残っていなければ、枠も取らない", async () => {
  // 300 - 220 = 80秒 < 90秒
  const { deps, calls } = fakeDeps({ spriteMs: 220_000 });
  const result = await buildWhimsicalImages(input, deps);
  assert.ok(!calls.includes("claim"));
  assert.deepEqual(result, { sprite: spriteImage });
});

test("ドット絵が間に合わなくても、場面絵は Nagi 用に描ける", async () => {
  const { deps } = fakeDeps({ sprite: undefined });
  const result = await buildWhimsicalImages(input, deps);
  assert.equal(result.sprite, undefined);
  assert.ok(result.scene);
});
