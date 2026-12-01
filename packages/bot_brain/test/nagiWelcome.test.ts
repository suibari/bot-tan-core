import assert from "node:assert/strict";
import test from "node:test";
import { buildNagiWelcomePrompt, parseNagiWelcomeResponse } from "../src/ai/generateNagiWelcome.js";
import { UnsourcedUrlError } from "../src/ai/urlGuard.js";

const ja = { name: "すいばり", langName: "日本語" };
const json = (text: string) => JSON.stringify({ text });

test("プロンプトには名前と、繰り返さないための返信を載せる", () => {
  const prompt = buildNagiWelcomePrompt({ ...ja, reply: "すてきな\n写真だね！" });
  assert.match(prompt, /「すいばり」が、SNS「Nagi」に\*\*初めて\*\*投稿/);
  assert.match(prompt, /名前は一字も変えずに/);
  assert.match(prompt, /あと、/);
  assert.ok(prompt.trimEnd().endsWith("すてきな 写真だね！"));
  const en = buildNagiWelcomePrompt({ name: "Alice", langName: "English", reply: "Nice!" });
  assert.match(en, /English で1〜2文|Englishで1〜2文/);
  assert.match(en, /"Also,"/);
});

test("名前入りの短いひと言は通す。空白はまとめる", () => {
  assert.equal(
    parseNagiWelcomeResponse(json(" あと、すいばり、Nagiに来てくれて\nありがとう！これからもよろしくね🌸 "), ja),
    "あと、すいばり、Nagiに来てくれて ありがとう！これからもよろしくね🌸",
  );
  assert.equal(
    parseNagiWelcomeResponse("```json\n" + json("Also, Alice, welcome to Nagi! So happy you're here.") + "\n```", {
      name: "Alice",
      langName: "English",
    }),
    "Also, Alice, welcome to Nagi! So happy you're here.",
  );
});

test("名前を崩した・長すぎる・敬語・タグ・URL・壊れたJSONは弾く", () => {
  assert.throws(() => parseNagiWelcomeResponse(json("あと、すいちゃん、来てくれてありがとう！"), ja), /name/);
  assert.throws(() => parseNagiWelcomeResponse(json(`あと、すいばり、${"あ".repeat(80)}`), ja), /too long/);
  assert.throws(() => parseNagiWelcomeResponse(json("あと、すいばり、来てくれてありがとうございます！"), ja), /keigo/);
  assert.throws(() => parseNagiWelcomeResponse(json("あと、すいばり、ようこそだよ #Nagi"), ja), /hashtag/);
  assert.throws(
    () => parseNagiWelcomeResponse(json("あと、すいばり、https://nagi.example/ にようこそだよ"), ja),
    UnsourcedUrlError,
  );
  assert.throws(() => parseNagiWelcomeResponse(json(""), ja), /empty/);
  assert.throws(() => parseNagiWelcomeResponse("not json", ja), /invalid JSON/);
  assert.throws(
    () => parseNagiWelcomeResponse(json("Also, すいばり, welcome to Nagi!"), ja),
    /not Japanese/,
  );
});
