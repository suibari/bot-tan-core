import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCreativeStage,
  buildVisionRequestBody,
  confusion,
  inspectExif,
  multimodalPrompt,
  parseCategory,
  r1,
  r2,
  r3,
  ruleVerdict,
  type BlobMeta,
  type ImagePost,
} from "../creativeImages/core.mts";
import { imagePostsQuery } from "../homeDigest/extract.mts";
import { assertNoDateParams } from "../evaluateHomeDigest.mts";
import { predictions } from "../evaluateCreativeImages.mts";

/**
 * #423 画像付き投稿の創作物判定の評価。評価の正しさに効くところ（段階の順番・規則の固定・
 * 精度の数え方・Ollama の options・プロンプトの並び・抽出の除外）を固定する。例文はすべて合成。
 */

let seq = 0;
const imagePost = (text: string, extra: Partial<ImagePost> = {}): ImagePost => ({
  id: ++seq,
  uri: `at://did:a/com.suibari.nagi.post/${seq}`,
  did: "did:a",
  own: false,
  text,
  tags: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  replyToOther: false,
  images: [{ cid: `cid${seq}`, mime: "image/webp", alt: "", width: 1000, height: 800 }],
  ...extra,
});

test("語の規則: 強い語は創作物、作った・完成のような弱い語は食べ物や空の語があれば打ち消す。絵文字は絵にしない", () => {
  assert.equal(ruleVerdict("らくがきしました").creative, true);
  assert.equal(ruleVerdict("新しい #illustration").creative, true);
  assert.equal(ruleVerdict("プラモ完成！").creative, true);
  assert.equal(ruleVerdict("チャーハン作った、ごはん最高").creative, false);
  assert.equal(ruleVerdict("絵文字を追加しました").creative, false);
  assert.equal(ruleVerdict("今日の空がきれい").creative, false);
  assert.equal(ruleVerdict("ゲームで装備を作った").creative, true, "弱い語は打ち消す語が無ければ当たる（誤検出として数える）");
});

test("R1 は本文とタグ、R2 は alt だけを見る", () => {
  const byTag = imagePost("見て", { tags: ["イラスト"] });
  const byAlt = imagePost("見て", { images: [{ cid: "x", mime: "image/webp", alt: "手描きのイラスト" }] });
  assert.equal(r1(byTag).creative, true);
  assert.equal(r2(byTag).creative, false);
  assert.equal(r1(byAlt).creative, false);
  assert.equal(r2(byAlt).creative, true);
});

const jpegWithMake = () => {
  // TIFF（II）: IFD0 に Make（0x010F）を1つだけ持つ最小の EXIF。
  const tiff = Buffer.alloc(26);
  tiff.write("II", 0, "latin1");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x010f, 10);
  const app1 = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(app1.length + 2, 2);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), header, app1, Buffer.from([0xff, 0xda, 0, 2])]);
};

test("画像の種類: 先頭のバイトで形式を見分け、JPEG の EXIF からカメラの記録の有無を読む", () => {
  assert.deepEqual(inspectExif(jpegWithMake()), { sniffed: "image/jpeg", exif: true, camera: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual(inspectExif(png), { sniffed: "image/png", exif: false, camera: false });
  assert.equal(inspectExif(Buffer.from([1, 2, 3])).sniffed, undefined);
});

test("R3: PNG でスマホ画面の比率でなく、カメラの記録も無い画像を創作物とみなす", () => {
  const blobs = new Map<string, BlobMeta>([
    ["p", { cid: "p", ok: true, sniffed: "image/png", exif: false, camera: false }],
    ["s", { cid: "s", ok: true, sniffed: "image/png", exif: false, camera: false }],
    ["w", { cid: "w", ok: true, sniffed: "image/webp", exif: false, camera: false }],
  ]);
  const image = (cid: string, width: number, height: number) => ({ cid, mime: "image/png", alt: "", width, height });
  assert.equal(r3(imagePost("", { images: [image("p", 1000, 1200)] }), blobs).creative, true);
  assert.equal(r3(imagePost("", { images: [image("s", 1080, 2400)] }), blobs).creative, false, "スマホ画面の比率");
  assert.equal(r3(imagePost("", { images: [image("w", 1000, 1200)] }), blobs).creative, false, "実際の中身は WebP");
});

test("精度: creative を陽性として数え、unsure と判定の無い投稿は外す", () => {
  const result = confusion(
    { "1": "creative", "2": "creative", "3": "daily", "4": "daily", "5": "unsure", "6": "creative" },
    { "1": true, "2": false, "3": true, "4": false, "5": true },
  );
  assert.deepEqual({ tp: result.tp, fp: result.fp, fn: result.fn, tn: result.tn }, { tp: 1, fp: 1, fn: 1, tn: 1 });
  assert.equal(result.precision, 0.5);
  assert.equal(result.recall, 0.5);
});

test("Ollama の本体に num_ctx を入れず、num_predict と temperature は必ず入れる", () => {
  const body = buildVisionRequestBody("m", [{ role: "user", content: "x", images: ["b64"] }], { type: "object" });
  assert.equal("num_ctx" in body.options, false);
  assert.equal(typeof body.options.num_predict, "number");
  assert.equal(typeof body.options.temperature, "number");
  assert.equal(body.think, false);
});

test("プロンプト: 指示に投稿を混ぜず、投稿（本文・タグ・alt）は別の後ろのメッセージにする", () => {
  const prompt = multimodalPrompt(imagePost("とくべつな本文", { tags: ["タグ"], images: [{ cid: "c", mime: "image/webp", alt: "説明文" }] }));
  assert.ok(!prompt.instruction.includes("とくべつな本文"));
  assert.ok(prompt.post.includes("とくべつな本文") && prompt.post.includes("#タグ") && prompt.post.includes("説明文"));
  assert.deepEqual(parseCategory('{"category":"illustration","ownCreativeWork":true}'), { category: "illustration", ownCreativeWork: true });
  assert.equal(parseCategory('{"category":"unknown"}'), undefined);
});

test("段階の順番: ラベルは判定を回す前だけ。判定はラベルの後、集計は判定の後", () => {
  assert.throws(() => assertCreativeStage(undefined, "label"));
  assertCreativeStage("extracted", "label");
  assert.throws(() => assertCreativeStage("extracted", "run"));
  assertCreativeStage("labeled", "run");
  assert.throws(() => assertCreativeStage("ran", "label"));
  assert.throws(() => assertCreativeStage("labeled", "report"));
});

test("組み合わせ: V は創作のカテゴリ、M は本人の創作物の判断。判定の無い投稿は数えない", () => {
  const a = imagePost("らくがき");
  const b = imagePost("ふつう");
  const runs = {
    model: "m",
    V: { [a.id]: { category: "photo_other" as const, ms: 1, promptTokens: 1 }, [b.id]: { category: "illustration" as const, ms: 1, promptTokens: 1 } },
    M: { [a.id]: { category: "illustration" as const, ownCreativeWork: false, ms: 1, promptTokens: 1 } },
  };
  const result = predictions([a, b], new Map(), runs);
  assert.equal(result.V[String(b.id)], true);
  assert.equal(result["V∧(R1∪R2)"][String(b.id)], false);
  assert.equal(result["M∪R1"][String(a.id)], true);
  assert.equal(String(b.id) in result.M, false);
});

test("抽出クエリ: 本人とホームの人の画像付き投稿だけ。botたん・こっそりのスレッドを外し、Date を渡さない", () => {
  const query = imagePostsQuery({ viewerDid: "did:v", botDid: "did:bot", members: ["did:a"], mutedActors: [], mutedTags: [], hiddenPosts: [] });
  assertNoDateParams(query);
  assert.match(query.text, /not thread_root\.kossori/);
  assert.match(query.text, /p\.did <> \$1/);
  assert.deepEqual(query.params[0], "did:bot");
  assert.deepEqual(query.params[1], ["did:v", "did:a"]);
  assert.doesNotMatch(query.text, /\b(insert|update|delete)\b/i);
  const used = new Set([...query.text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  assert.equal(used.size, query.params.length, "使わないパラメータを渡すと型が決まらず失敗する");
});
