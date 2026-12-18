import assert from "node:assert/strict";
import test from "node:test";
import { ollamaTextContextLength } from "@bsky-affirmative-bot/shared-configs";

process.env.DATABASE_URL ??= "postgres://user:pass@localhost:5432/test";
process.env.NAGI_BOT_DID ??= "did:plc:testbot";

const {
  botTranslationPrompt,
  cachedTranslationResult,
  hasTranslationText,
  isNagiPostUri,
  isZenkatsuUri,
  normalizeSeedEntries,
  MAX_TRANSLATION_BATCH_SIZE,
  requestTranslationWithRetry,
  shouldPrewarmEnglish,
  shouldStartEnglishPrewarm,
  SingleFlight,
  splitTranslationChunks,
  TRANSLATION_CHUNK_MAX_CHARS,
  TRANSLATION_MAX_CHUNKS,
  translateInChunks,
  startEnglishPrewarm,
  TRANSLATION_CACHE_VERSION,
  TranslationMissQuota,
  translatablePosts,
  translatableZenkatsuNotes,
  translatePosts,
  translationPrompt,
} = await import("../src/services/translation.js");
const { db, nagiPosts, nagiZenkatsuSubmissions } = await import(
  "@bsky-affirmative-bot/database"
);
const { config } = await import("../src/config.js");

const validUri = "at://did:plc:example/com.suibari.nagi.post/3mtranslation";
const english = { code: "en", name: "English" } as any;
// 呼び出し回数の計上はダッシュボード向けの副作用なので、テストではDBへ触らせない。
const reportCall = () => {};

// Ollamaネイティブ /api/chat の応答形。OpenAI互換の choices[] ではない。
const successResponse = (text = "Translated text") =>
  new Response(JSON.stringify({ message: { content: text } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

test("rejects only empty translation output and leaves content judgment to the model", () => {
  assert.equal(hasTranslationText(""), false);
  assert.equal(hasTranslationText(" \n\t"), false);
  assert.equal(hasTranslationText("Excellent work!"), true);
  assert.equal(hasTranslationText("x".repeat(100_000)), true);
});

test("uses the TranslateGemma source/target prompt for posts by other users", () => {
  const prompt = translationPrompt(
    { code: "ja", name: "日本語" } as any,
    { code: "en", name: "English" } as any,
    "こんにちは",
  );
  assert.match(prompt, /日本語 \(ja\) to English \(en\) translator/);
  assert.ok(prompt.endsWith("English:\n\n\nこんにちは"));
  // 他人の投稿を botたん口調にすると発言の捏造になるので、ペルソナは絶対に混ぜない。
  assert.ok(!prompt.includes("Bot-tan"));
});

test("both translation prompts keep custom emoji codes and mentions untouched", () => {
  const ja = { code: "ja", name: "日本語" } as any;
  const en = { code: "en", name: "English" } as any;
  const rule =
    "Keep URLs, @mentions, #hashtags, emoji, and custom emoji codes such as :name: exactly as they are.";
  // カスタム絵文字の :name: が訳文で崩れると画像に戻せない（nagi_client #441）。
  assert.ok(translationPrompt(ja, en, "x").includes(rule));
  assert.ok(botTranslationPrompt(ja, en, "x").includes(rule));
});

test("bot-authored posts get a voice-preserving prompt that forbids changing the content", () => {
  const prompt = botTranslationPrompt(
    { code: "en", name: "English" } as any,
    { code: "ja", name: "日本語" } as any,
    "Good morning!",
  );
  assert.match(prompt, /Bot-tan/);
  assert.match(prompt, /NEVER uses keigo/);
  assert.match(prompt, /from English \(en\) into 日本語 \(ja\)/);
  assert.match(prompt, /Do not add, remove, or invent any information/);
  assert.ok(prompt.endsWith("Post:\n\n\nGood morning!"));
});

test("prewarms only new supported non-English posts outside reconciliation", () => {
  assert.equal(shouldPrewarmEnglish(["ja"]), true);
  assert.equal(shouldPrewarmEnglish(["ja-JP"]), true);
  assert.equal(shouldPrewarmEnglish(["en"]), false);
  assert.equal(shouldPrewarmEnglish(["xx"]), false);
  assert.equal(shouldPrewarmEnglish(undefined), false);

  assert.equal(shouldStartEnglishPrewarm(false, false, ["ja"]), true);
  assert.equal(shouldStartEnglishPrewarm(true, false, ["ja"]), false);
  assert.equal(shouldStartEnglishPrewarm(false, true, ["ja"]), false);
  assert.equal(shouldStartEnglishPrewarm(false, false, ["en"]), false);
});

test("background prewarm failures do not propagate to the caller", async () => {
  let attempted = false;
  assert.doesNotThrow(() => {
    startEnglishPrewarm(validUri, async () => {
      attempted = true;
      throw new Error("temporary");
    });
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(attempted, true);
});

test("cache-only results mark misses without generating replacements", () => {
  const missingUri =
    "at://did:plc:example/com.suibari.nagi.post/3mtranslation-missing";
  assert.deepEqual(
    cachedTranslationResult(
      [validUri, missingUri],
      new Map([[validUri, "Cached translation"]]),
    ),
    {
      translations: [{ uri: validUri, text: "Cached translation" }],
      failures: [{ uri: missingUri, code: "not_cached" }],
    },
  );
});

test("cache hits consume no miss quota and the fixed window resets", () => {
  let now = 1_000;
  const quota = new TranslationMissQuota(2, 60_000, () => now);
  assert.equal(quota.take("client", 0), true);
  assert.equal(quota.take("client", 2), true);
  assert.equal(quota.take("client", 1), false);
  now += 60_000;
  assert.equal(quota.take("client", 1), true);
});

test("miss quota reports the time left until its window resets", () => {
  let now = 1_000;
  const quota = new TranslationMissQuota(2, 60_000, () => now);
  assert.equal(quota.retryAfterMs("client"), 0);
  quota.take("client", 2);
  now += 15_000;
  assert.equal(quota.retryAfterMs("client"), 45_000);
  now += 60_000;
  assert.equal(quota.retryAfterMs("client"), 0);
});

test("single-flight shares one task and removes failed requests for retry", async () => {
  const requests = new SingleFlight<string>();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = requests.run("same", async () => {
    calls += 1;
    await gate;
    return "translated";
  });
  const second = requests.run("same", async () => {
    calls += 1;
    return "duplicate";
  });
  assert.equal(first, second);
  release();
  assert.deepEqual(await Promise.all([first, second]), [
    "translated",
    "translated",
  ]);
  assert.equal(calls, 1);

  await assert.rejects(
    requests.run("retry", async () => {
      throw new Error("temporary");
    }),
  );
  assert.equal(
    await requests.run("retry", async () => "recovered"),
    "recovered",
  );
});

test("sends the requested model and temperature, defaulting to the shared Gemma 4 at 0", async () => {
  // 既定はモデル名を焼き付けず設定から取る。ここに文字列を書くと、モデルを載せ替えるたびに
  // テストだけが取り残される（実際 26B から 12B へ移した際に取り残されていた）。
  const defaultModel = config.translationModel;
  // 上書きが効いていることを見たいので、既定とは必ず違う名前を渡す。
  const model = `${defaultModel}-override-for-test`;
  const bodies: any[] = [];
  const urls: string[] = [];
  const fetcher = (async (url: any, init: any) => {
    urls.push(String(url));
    bodies.push(JSON.parse(init.body));
    return successResponse();
  }) as any;
  await requestTranslationWithRetry("prompt", english, { fetcher, reportCall });
  await requestTranslationWithRetry("prompt", english, {
    fetcher,
    reportCall,
    model,
    temperature: 0.3,
  });
  assert.equal(bodies[0].model, defaultModel);
  assert.equal(bodies[0].options.temperature, 0);
  assert.equal(bodies[1].model, model);
  assert.equal(bodies[1].options.temperature, 0.3);
  // ネイティブ /api/chat を使い、思考を切る。OpenAI互換だと think を切れず、訳文の前に
  // reasoning を数百トークン吐いてレイテンシが倍増する。
  // num_ctx は送らない（サーバの OLLAMA_CONTEXT_LENGTH が唯一の源）。
  assert.ok(urls.every((url) => url.endsWith("/api/chat")), urls.join(", "));
  assert.equal(bodies[0].think, false);
  for (const body of bodies) {
    assert.ok(
      !("num_ctx" in body.options),
      "num_ctx はサーバ既定に任せる（送るとrunnerの作り直しを誘発する）",
    );
  }
  // num_predict を省くと Ollama 既定の -1（残りコンテキストまで）になり、プロンプトが
  // num_ctx を埋めた瞬間に訳文が数トークンで切れて、それが正常な訳として保存される。
  assert.equal(typeof bodies[0].options.num_predict, "number");
  assert.ok(bodies[0].options.num_predict > 0);
  assert.ok(
    bodies[0].options.num_predict <= ollamaTextContextLength(),
    "出力枠が num_ctx を超えてはいけない",
  );
});

test("rejects an over-long prompt instead of silently truncating the translation", async () => {
  // 黙って途中で切れた訳文を保存するより「翻訳できません」の方がよい（原文は必ず読める）。
  const sleeps: number[] = [];
  let calls = 0;
  await assert.rejects(
    requestTranslationWithRetry("あ".repeat(ollamaTextContextLength() * 2), english, {
      reportCall,
      fetcher: async () => {
        calls += 1;
        return successResponse();
      },
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
      log: () => undefined,
    }),
    /prompt_too_long/,
  );
  assert.equal(calls, 0, "予算超過はモデルを呼ぶ前に落とす");
  assert.deepEqual(sleeps, [], "retryable=false なので再試行しない");
});

test("retries once after a timeout without holding the retry delay", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const result = await requestTranslationWithRetry("prompt", english, {
    reportCall,
    fetcher: async () => {
      calls += 1;
      if (calls === 1) throw new DOMException("timed out", "TimeoutError");
      return successResponse();
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    log: () => undefined,
  });
  assert.equal(result, "Translated text");
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1_000]);
});

test("retries once after a server error and succeeds", async () => {
  let calls = 0;
  const result = await requestTranslationWithRetry("prompt", english, {
    reportCall,
    fetcher: async () => {
      calls += 1;
      return calls === 1
        ? new Response("", { status: 503 })
        : successResponse();
    },
    sleep: async () => undefined,
    log: () => undefined,
  });
  assert.equal(result, "Translated text");
  assert.equal(calls, 2);
});

test("retries once after an empty response and succeeds", async () => {
  let calls = 0;
  const result = await requestTranslationWithRetry("prompt", english, {
    reportCall,
    fetcher: async () => {
      calls += 1;
      return successResponse(calls === 1 ? " \n" : "Translated text");
    },
    sleep: async () => undefined,
    log: () => undefined,
  });
  assert.equal(result, "Translated text");
  assert.equal(calls, 2);
});

test("returns failure after two temporary upstream errors", async () => {
  let calls = 0;
  await assert.rejects(
    requestTranslationWithRetry("prompt", english, {
      reportCall,
      fetcher: async () => {
        calls += 1;
        return new Response("", { status: 503 });
      },
      sleep: async () => undefined,
      log: () => undefined,
    }),
    (error: any) =>
      error.code === "upstream_unavailable" && error.reason === "http_503",
  );
  assert.equal(calls, 2);
});

test("does not retry a client error", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  await assert.rejects(
    requestTranslationWithRetry("prompt", english, {
      reportCall,
      fetcher: async () => {
        calls += 1;
        return new Response("", { status: 400 });
      },
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
      log: () => undefined,
    }),
    (error: any) =>
      error.code === "upstream_unavailable" && error.reason === "http_400",
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test("validates batch size, URI, and target language before database access", async () => {
  await assert.rejects(
    translatePosts(
      Array(MAX_TRANSLATION_BATCH_SIZE + 1).fill(validUri),
      "en",
      "client",
    ),
    (error: any) => error.status === 400 && error.error === "invalid_request",
  );
  await assert.rejects(
    translatePosts(["https://example.com/post"], "en", "client"),
    (error: any) => error.status === 400 && error.error === "invalid_request",
  );
  await assert.rejects(
    translatePosts([validUri], "xx-invalid", "client"),
    (error: any) => error.status === 400 && error.error === "invalid_request",
  );
});

test("new translation cache generation is version 4", () => {
  assert.equal(TRANSLATION_CACHE_VERSION, 4);
});

test("seed entries keep only supported languages with non-empty text", () => {
  assert.deepEqual(
    normalizeSeedEntries([
      { lang: "en", text: "Good morning!" },
      { lang: "EN-US", text: "duplicate" },
      { lang: "xx", text: "unsupported" },
      { lang: "ja", text: "   " },
      { lang: "ja", text: 42 },
      "not an object",
      null,
    ]),
    [{ lang: "en", text: "Good morning!" }],
  );
  assert.deepEqual(normalizeSeedEntries(undefined), []);
  assert.deepEqual(normalizeSeedEntries("en"), []);
});

test("only Nagi post URIs may be seeded", () => {
  assert.equal(isNagiPostUri(validUri), true);
  assert.equal(
    isNagiPostUri("at://did:plc:example/site.standard.document/3m"),
    true,
  );
  // 3行日記も nagi_posts に載っているので投稿と同じく訳す。
  assert.equal(
    isNagiPostUri("at://did:plc:example/com.suibari.trilinesat.diary/3m"),
    true,
  );
  assert.equal(
    isNagiPostUri("at://did:plc:example/com.suibari.trilinesat.like/3m"),
    false,
  );
  assert.equal(isNagiPostUri("at://did:plc:example/app.bsky.feed.post/3m"), false);
  assert.equal(isNagiPostUri("https://example.com/post"), false);
  assert.equal(isNagiPostUri(undefined), false);
});

test("kossori, missing roots, and deleted or operator-hidden posts are excluded before translation cache lookup", () => {
  // 翻訳 API は未サインインでも叩けるので、他人の PDS に残ったリアクションレコードから
  // こっそり投稿の URI を拾われても、本文（とその訳）を返してはいけない。
  const rendered = db
    .select({ uri: nagiPosts.uri })
    .from(nagiPosts)
    .where(translatablePosts([validUri]))
    .toSQL();
  const text = rendered.sql.replace(/\s+/g, " ");
  assert.ok(text.includes('"nagi"."posts"."deleted_at" is null'), text);
  // 返信の可視性をルートで解決できない場合も伏せる。
  assert.ok(text.includes('then not "nagi"."posts"."kossori"'), text);
  assert.ok(text.includes("else coalesce("), text);
  assert.ok(text.includes("operator_action.action = 'hide'"), text);
  assert.ok(text.includes("thread_root.kossori"), text);
  assert.ok(
    rendered.params.every((param) => !(param instanceof Date)),
    "Date を raw SQL に渡さない",
  );
  assert.deepEqual(rendered.params, [validUri]);
});

const zenkatsuUri = "at://did:plc:example/com.suibari.nagi.zenkatsu/2026-09-19";

test("ゼンカツ提出の URI は翻訳できるが、対訳の投入先にはならない", async () => {
  assert.equal(isZenkatsuUri(zenkatsuUri), true);
  assert.equal(isZenkatsuUri(validUri), false);
  assert.equal(isZenkatsuUri("at://did:plc:example/com.suibari.nagi.cardGet/3m"), false);
  // 投入（authored）は botたんの投稿だけ。ユーザーの意図に本人以外の訳を被せない。
  assert.equal(isNagiPostUri(zenkatsuUri), false);
  // 形の検証は通り、DB へ進む手前の言語検証で落ちる（URI としては受け付けている）。
  await assert.rejects(
    translatePosts([zenkatsuUri], "xx-invalid", "client"),
    (error: any) => error.message === "Unsupported target language",
  );
});

test("判定待ち・却下・削除済みの作者の意図は、キャッシュからも訳さない", () => {
  const rendered = db
    .select({ uri: nagiZenkatsuSubmissions.uri })
    .from(nagiZenkatsuSubmissions)
    .where(translatableZenkatsuNotes([zenkatsuUri]))
    .toSQL();
  const text = rendered.sql.replace(/\s+/g, " ");
  assert.ok(text.includes('"nagi"."zenkatsu_submissions"."deleted_at" is null'), text);
  assert.ok(text.includes('"nagi"."zenkatsu_submissions"."note" is not null'), text);
  assert.ok(
    text.includes('"nagi"."zenkatsu_submissions"."note_moderation_version" is not null'),
    text,
  );
  assert.ok(
    rendered.params.every((param) => !(param instanceof Date)),
    "Date を raw SQL に渡さない",
  );
  assert.deepEqual(rendered.params, [zenkatsuUri]);
});

test("短い原文は分割せず、1回の呼び出しで訳す", async () => {
  const calls: string[] = [];
  const result = await translateInChunks("  Hello.\n\nWorld.  ", async (chunk) => {
    calls.push(chunk);
    return "こんにちは。\n\n世界。";
  });
  assert.deepEqual(calls, ["Hello.\n\nWorld."]);
  assert.equal(result, "こんにちは。\n\n世界。");
});

test("長い原文は段落単位で上限以下に分け、区切りの空行を保ってつなぎ直す", async () => {
  const paragraphs = Array.from(
    { length: 30 },
    (_, index) => `Paragraph ${index}. ${"word ".repeat(80).trim()}`,
  );
  const text = paragraphs.join("\n\n");
  assert.ok(text.length > TRANSLATION_CHUNK_MAX_CHARS * 3);

  const chunks = splitTranslationChunks(text);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= TRANSLATION_CHUNK_MAX_CHARS);
    // 段落の途中では切らない。
    assert.match(chunk.text, /^Paragraph \d+\./);
  }
  // 原文はチャンクと区切りから完全に復元できる。
  assert.equal(chunks.map((chunk) => chunk.text + chunk.separator).join(""), text);

  const result = await translateInChunks(text, async (chunk) => `[${chunk.length}]`);
  assert.equal(
    result,
    chunks.map((chunk) => `[${chunk.text.length}]${chunk.separator}`).join("").trimEnd(),
  );
});

test("上限を超える1段落は、文末で割って上限以下にする", () => {
  const sentence = "This sentence is exactly about fifty chars long. ";
  const text = sentence.repeat(100).trim();
  const chunks = splitTranslationChunks(text, 500);
  assert.ok(chunks.length >= 10);
  for (const chunk of chunks) {
    assert.ok(chunk.text.length <= 500);
    assert.match(chunk.text, /\.$/);
  }
  assert.equal(chunks.map((chunk) => chunk.text + chunk.separator).join(""), text);
});

test("区切りの無い長文も固定長で割り、取りこぼさない", () => {
  const text = "あ".repeat(1_250);
  const chunks = splitTranslationChunks(text, 500);
  assert.deepEqual(
    chunks.map((chunk) => chunk.text.length),
    [500, 500, 250],
  );
  assert.equal(chunks.map((chunk) => chunk.text).join(""), text);
});

test("チャンクの1つが失敗したら、部分訳を返さず全体を失敗にする", async () => {
  const text = ["a".repeat(400), "b".repeat(400), "c".repeat(400)].join("\n\n");
  let calls = 0;
  await assert.rejects(
    translateInChunks(
      text,
      async (chunk) => {
        calls += 1;
        if (chunk.startsWith("b")) throw new Error("timeout");
        return "ok";
      },
      500,
    ),
    /timeout/,
  );
  // 失敗したチャンクより後ろは呼ばない。
  assert.equal(calls, 2);
});

test("1回の翻訳で扱う原文とチャンク数に上限を設ける", async () => {
  const maxChars = 20;
  let calls = 0;
  const translate = async (chunk: string) => {
    calls += 1;
    return chunk;
  };
  const maximum = "あ".repeat(maxChars * TRANSLATION_MAX_CHUNKS);
  assert.equal(await translateInChunks(maximum, translate, maxChars), maximum);
  assert.equal(calls, TRANSLATION_MAX_CHUNKS);
  await assert.rejects(translateInChunks(maximum + "あ", translate, maxChars), /source_too_long/);
  const paragraphs = Array(TRANSLATION_MAX_CHUNKS + 1).fill("一段落の長さは12文字です").join("\n\n");
  assert.ok(paragraphs.length < maximum.length);
  await assert.rejects(translateInChunks(paragraphs, translate, maxChars), /too_many_chunks/);
  assert.equal(calls, TRANSLATION_MAX_CHUNKS);
});

test("チャンク境界で字数上限を超えず補助文字を分割しない", () => {
  for (const source of ["aaaaa.bbb", "aaaa😀bbb"]) {
    const chunks = splitTranslationChunks(source, 5);
    assert.ok(chunks.every(({ text }) => text.length <= 5 && Buffer.from(text).toString() === text));
    assert.equal(chunks.map(({ text, separator }) => text + separator).join(""), source);
  }
});

test("翻訳全体の期限を過ぎたら、次のチャンクを開始せず途中結果を返さない", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    translateInChunks("hello world", async () => {
      calls += 1;
      controller.abort();
      return "こんにちは";
    }, 5, controller.signal),
    /deadline/,
  );
  assert.equal(calls, 1);
});

test("キューで期限切れになったモデル呼び出しは実行しない", async () => {
  let started = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const active = Array.from({ length: config.translationConcurrency }, () =>
    requestTranslationWithRetry("hello", english, {
      reportCall,
      fetcher: async () => {
        started += 1;
        await gate;
        return successResponse();
      },
    }),
  );
  const controller = new AbortController();
  const queued = requestTranslationWithRetry("world", english, {
    reportCall,
    signal: controller.signal,
    fetcher: async () => {
      started += 1;
      return successResponse();
    },
  });
  try {
    controller.abort();
    await assert.rejects(queued, /deadline/);
    assert.equal(started, config.translationConcurrency);
  } finally {
    release();
    await Promise.all(active);
  }
});

test("翻訳全体の期限は実行中のモデル呼び出しにも伝わり、再試行しない", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(requestTranslationWithRetry("hello", english, {
    reportCall,
    signal: controller.signal,
    fetcher: async (_input, init) => {
      calls += 1;
      controller.abort();
      assert.ok(init?.signal?.aborted);
      throw init.signal.reason;
    },
  }), /deadline/);
  assert.equal(calls, 1);
});

test("出力トークン上限で打ち切られたチャンクは受け付けない", async () => {
  await assert.rejects(requestTranslationWithRetry("hello", english, {
    reportCall,
    log: () => {},
    fetcher: async () => Response.json({
      message: { content: "Part of the translation" },
      done_reason: "length",
    }),
  }), /truncated_output/);
});
