import assert from "node:assert/strict";
import test from "node:test";
import type { ScheduledPostRequest } from "@bsky-affirmative-bot/clients";
import { agent } from "../src/agent.js";
import { buildNagiPostRecord } from "../src/nagiPost.js";
import { decorateMonologue, type MonologueEmojiDeps } from "../src/monologueEmojis.js";
import { publishScheduledPost, withMonologueEmojis } from "../src/ScheduledPostFeature.js";

const BOT_DID = "did:plc:bot";
const CHOSEN_URI = "at://did:plc:author/blue.moji.collection.item/nemui-chosen";
const OTHER_URI = "at://did:plc:other/blue.moji.collection.item/nemui-other";
const candidate = {
  name: ":nemui:",
  uri: CHOSEN_URI,
  explanation: { ja: "ねむいときの顔。", en: "A sleepy face." },
};

const monologue = (text = "ねむい☕ あと5分", en = "so sleepy ☕ five more minutes"): ScheduledPostRequest => ({
  kind: "monologue",
  text,
  langs: ["ja"],
  translations: [{ lang: "en", text: en }],
});

function deps(overrides: Partial<MonologueEmojiDeps> = {}) {
  const calls = { suggest: [] as string[], decorate: [] as Array<{ textJa: string; textEn: string }> };
  const value: MonologueEmojiDeps = {
    available: () => true,
    suggest: async (text) => {
      calls.suggest.push(text);
      return [candidate];
    },
    decorate: async (base) => {
      calls.decorate.push(base);
      return {
        ok: true,
        textJa: base.textJa.replace("ねむい", "ねむい:nemui:"),
        textEn: base.textEn.replace("sleepy", "sleepy :nemui:"),
        emojis: [candidate],
      };
    },
    ...overrides,
  };
  return { value, calls };
}

test("カスタム絵文字を入れた回は Unicode の絵文字を外し、日英に同じ :name: を入れる", async () => {
  const { value, calls } = deps();
  const result = await decorateMonologue({ textJa: "ねむい☕ あと5分", textEn: "so sleepy ☕ five more minutes" }, value);
  // 候補探しもモデルも、Unicode の絵文字を外した本文を見る。
  assert.deepEqual(calls.suggest, ["ねむい あと5分"]);
  assert.deepEqual(calls.decorate, [{ textJa: "ねむい あと5分", textEn: "so sleepy five more minutes" }]);
  assert.deepEqual(result, {
    textJa: "ねむい:nemui: あと5分",
    textEn: "so sleepy :nemui: five more minutes",
    emojis: [{ name: ":nemui:", uri: CHOSEN_URI }],
  });
});

test("選ばなかった・検査に落ちた・候補探しやモデルが失敗した・止めているときは飾らない", async () => {
  const texts = { textJa: "ねむい☕", textEn: "sleepy ☕" };
  for (const overrides of [
    { decorate: async () => ({ ok: false as const, reason: "none_chosen" as const }) },
    { decorate: async () => ({ ok: false as const, reason: "text_changed" as const }) },
    { suggest: async () => { throw new Error("appview down"); } },
    { decorate: async () => { throw new Error("ollama down"); } },
  ] satisfies Array<Partial<MonologueEmojiDeps>>) {
    assert.equal(await decorateMonologue(texts, deps(overrides).value), undefined);
  }
  const off = deps({ available: () => false });
  assert.equal(await decorateMonologue(texts, off.value), undefined);
  assert.deepEqual(off.calls.suggest, []);
});

async function captureLogs<T>(run: () => Promise<T>) {
  const logs: unknown[][] = [];
  const { info, warn } = console;
  console.info = (...args: unknown[]) => void logs.push(args);
  console.warn = (...args: unknown[]) => void logs.push(args);
  try {
    return { result: await run(), logs };
  } finally {
    console.info = info;
    console.warn = warn;
  }
}

test("ログには候補の名前を残し、本文と解説は出さない", async () => {
  const texts = { textJa: "ねむい☕ あと5分", textEn: "so sleepy ☕ five more minutes" };
  const other = { name: ":koohii:", uri: OTHER_URI, explanation: { ja: "コーヒーの絵。", en: "A coffee cup." } };
  const suggest = async () => [candidate, other];
  const cases = [
    {
      overrides: { suggest, decorate: async () => ({ ok: false as const, reason: "none_chosen" as const }) },
      expected: { event: "skipped", reason: "none_chosen", candidates: 2, candidateNames: [":nemui:", ":koohii:"] },
    },
    {
      overrides: { suggest },
      expected: { event: "decorated", candidates: 2, candidateNames: [":nemui:", ":koohii:"], emojis: [":nemui:"] },
    },
    {
      overrides: { suggest, decorate: async () => { throw new Error("ollama down"); } },
      expected: { event: "failed", error: "ollama down", candidates: 2, candidateNames: [":nemui:", ":koohii:"] },
    },
    {
      // 候補を取る前に落ちたときは、候補の欄を出さない。
      overrides: { suggest: async () => { throw new Error("appview down"); } },
      expected: { event: "failed", error: "appview down" },
    },
  ] satisfies Array<{ overrides: Partial<MonologueEmojiDeps>; expected: Record<string, unknown> }>;
  for (const { overrides, expected } of cases) {
    const { logs } = await captureLogs(() => decorateMonologue(texts, deps(overrides).value));
    assert.deepEqual(logs, [["[nagi-monologue-emoji]", expected]]);
    const dumped = JSON.stringify(logs);
    for (const leak of ["ねむい", "sleepy", "あと5分", "ねむいときの顔", "コーヒーの絵"]) {
      assert.ok(!dumped.includes(leak), `${expected.event} のログに「${leak}」が出ている`);
    }
  }
});

test("ひとりごと以外では飾り付けを呼ばない。英訳の無いひとりごとも飾らない", async () => {
  let calls = 0;
  const decorate = async () => {
    calls += 1;
    return undefined;
  };
  for (const kind of ["morning", "whimsical", "good-night"] as const) {
    const request = { ...monologue(), kind };
    assert.equal((await withMonologueEmojis(request, decorate)).request, request);
  }
  assert.equal(calls, 0);
  const noEnglish = { ...monologue(), translations: [] };
  assert.equal((await withMonologueEmojis(noEnglish, decorate)).request, noEnglish);
  assert.equal(calls, 0);
  await withMonologueEmojis(monologue(), decorate);
  assert.equal(calls, 1);
});

/** PDS と AppView の境界をスタブにして、投稿されるレコードと翻訳の投入を拾う。 */
function stubBoundaries(t: test.TestContext) {
  process.env.NAGI_BOT_DID = BOT_DID;
  const seen = { record: undefined as any, aliases: [] as any[], translations: [] as any[] };
  t.mock.method(globalThis, "fetch", async (input: any, init: any) => {
    const target = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (target.endsWith("/internal/emoji/resolve-aliases")) {
      seen.aliases.push(...body.aliases);
      return Response.json({
        aliases: body.aliases.map(({ name, preferredUri }: any) => {
          // AppView と同じく、preferredUri があればその絵文字、無ければ同名の新しいほう。
          const uri = preferredUri ?? OTHER_URI;
          return {
            name,
            emoji: {
              uri,
              cid: uri === CHOSEN_URI ? "bafychosen" : "bafyother",
              did: uri.split("/")[2],
              name,
              url: "/api/emoji-asset/test",
              mediaType: "image/png",
            },
          };
        }),
      });
    }
    if (target.endsWith("/internal/translations")) {
      seen.translations.push(body);
      return Response.json({});
    }
    if (target.endsWith("/internal/bot-records/ensure")) return Response.json({});
    return new Response("unexpected", { status: 500 });
  });
  t.mock.method(agent.api.com.atproto.repo, "createRecord", async (params: any) => {
    seen.record = params.record;
    return { data: { uri: `at://${BOT_DID}/com.suibari.nagi.post/new`, cid: "new-cid" } };
  });
  return seen;
}

const bluemojiRefs = (record: any) =>
  (record.facets ?? []).flatMap((facet: any) =>
    facet.features.filter((f: any) => f.$type === "com.suibari.nagi.richtext#bluemoji").map((f: any) => f.ref.uri),
  );

test("飾れたひとりごとは、選んだ URI の絵文字に解決し、英訳にも同じ :name: を入れて投入する", async (t) => {
  const seen = stubBoundaries(t);
  await publishScheduledPost(monologue(), {
    decorateMonologue: async (texts) => decorateMonologue(texts, deps().value),
  });
  assert.equal(seen.record.text, "ねむい:nemui: あと5分");
  assert.deepEqual(seen.aliases, [{ name: ":nemui:", preferredUri: CHOSEN_URI }]);
  assert.deepEqual(bluemojiRefs(seen.record), [CHOSEN_URI]);
  // 解決の優先候補はレコードに残さない。
  assert.equal("preferredEmojis" in seen.record, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen.translations, [
    { uri: `at://${BOT_DID}/com.suibari.nagi.post/new`, translations: [{ lang: "en", text: "so sleepy :nemui: five more minutes" }] },
  ]);
});

test("飾れなかったひとりごとは、元の本文（Unicode の絵文字つき）で出す", async (t) => {
  const seen = stubBoundaries(t);
  await publishScheduledPost(monologue(), { decorateMonologue: async () => undefined });
  assert.equal(seen.record.text, "ねむい☕ あと5分");
  assert.deepEqual(seen.aliases, []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.translations[0].translations[0].text, "so sleepy ☕ five more minutes");
});

test("preferredEmojis が無ければ、同名の解決は今までどおり", async () => {
  let requested: any;
  await buildNagiPostRecord({ text: "ねむい:nemui:", label: "TEST" }, async (aliases) => {
    requested = aliases;
    return [];
  });
  assert.deepEqual(requested, [{ name: ":nemui:" }]);
});
