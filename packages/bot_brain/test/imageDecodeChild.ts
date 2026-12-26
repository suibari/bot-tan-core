/**
 * imageStructure.test.ts から子プロセスとして起動し、フィクスチャを実際のデコード経路へ通す。
 *
 * 守りが外れていると、ここで `loadImage` がプロセスごと落ちる（#343）。テストランナーを
 * 巻き込まないよう、親は終了コードとシグナルだけを見る。どこで落ちたか分かるように、
 * 1件ごとに試す前に名前を出す。
 */
import {
  decodeImageSafely,
  prepareModelImages,
  shrinkImageToBytes,
} from "../src/ai/imagePreprocess.js";
import { brokenImageFixtures, validImageFixtures } from "./imageFixtures.js";

process.env.AI_IMAGE_TILES = "0";
const log = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);
// 整形に失敗したときの警告は期待どおりの出力なので黙らせる。
console.warn = () => {};

for (const fixture of validImageFixtures()) {
  log({ start: fixture.name });
  const image = await decodeImageSafely(fixture.data);
  log({ name: fixture.name, kind: "valid", width: image.width, height: image.height });
}

for (const fixture of brokenImageFixtures()) {
  log({ start: fixture.name });
  const decodeError = await decodeImageSafely(fixture.data).then(
    () => undefined,
    (error: Error) => error.name,
  );
  const prepared = await prepareModelImages(fixture.data, fixture.mimeType);
  const strictError = await prepareModelImages(fixture.data, fixture.mimeType, { strict: true }).then(
    () => undefined,
    (error: Error) => error.name,
  );
  const shrunk = await shrinkImageToBytes(fixture.data, fixture.mimeType, 1);
  log({
    name: fixture.name,
    kind: "broken",
    decodeError,
    strictError,
    // 既存のエラー経路: 整形できない画像は原本をそのまま1枚として返す。
    fallbackToOriginal:
      prepared.length === 1 && prepared[0].data === fixture.data.toString("base64"),
    shrunk: shrunk !== undefined,
  });
}

log({ done: true });
