import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  InvalidImageStructureError,
  MAX_IMAGE_PIXELS,
  inspectImageStructure,
} from "../src/ai/imageStructure.js";
import { brokenImageFixtures, validImageFixtures } from "./imageFixtures.js";

// このファイルでは `loadImage` を呼ばない。壊れた画像はテストランナーごと落とすので（#343）、
// 実際のデコード経路は子プロセス（imageDecodeChild.ts）で通す。

test("正常な画像（APNG・補助チャンク・アニメーション WebP / GIF を含む）は構造検証を通る", () => {
  for (const fixture of validImageFixtures()) {
    const structure = inspectImageStructure(fixture.data);
    assert.deepEqual(
      { width: structure.width, height: structure.height },
      fixture.size,
      `${fixture.name} の寸法`,
    );
  }
});

test("壊れた画像・落ちる形式は構造検証で InvalidImageStructureError になる", () => {
  for (const fixture of brokenImageFixtures()) {
    assert.throws(
      () => inspectImageStructure(fixture.data),
      InvalidImageStructureError,
      `${fixture.name} は弾かれること`,
    );
  }
});

test("寸法の上限: 64M 画素を超える画像はデコードしない", () => {
  assert.equal(MAX_IMAGE_PIXELS, 64 * 1024 * 1024);
  const gif = Buffer.from(
    "47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b",
    "hex",
  );
  gif.writeUInt16LE(8192, 6);
  gif.writeUInt16LE(8192, 8);
  assert.equal(inspectImageStructure(gif).width, 8192);
  gif.writeUInt16LE(8193, 8);
  assert.throws(() => inspectImageStructure(gif), /too large/);
});

/**
 * #343 の再発防止。署名だけ正しい途中で切れた PNG などを、本番と同じ decodeImageSafely /
 * prepareModelImages / shrinkImageToBytes へ通し、**プロセスが落ちずに**既存のエラー経路へ
 * 回ることを子プロセスで確かめる。守りを外すと、子が SIGSEGV で終わってこのテストが落ちる。
 */
test("壊れた画像でもデコード経路のプロセスは落ちず、エラー経路へ回る（子プロセスで確認）", () => {
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./imageDecodeChild.ts", import.meta.url))],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      encoding: "utf8",
      timeout: 120_000,
    },
  );
  const lines = child.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const lastStarted = lines.filter((line) => "start" in line).at(-1)?.start;
  assert.equal(
    child.signal,
    null,
    `子プロセスがシグナル ${child.signal} で終わった（最後に試したもの: ${lastStarted}）\n${child.stderr}`,
  );
  assert.equal(child.status, 0, `子プロセスが失敗した（最後に試したもの: ${lastStarted}）\n${child.stderr}`);
  assert.deepEqual(lines.at(-1), { done: true });

  const results = new Map(lines.filter((line) => "kind" in line).map((line) => [line.name, line]));
  for (const fixture of validImageFixtures()) {
    assert.deepEqual(
      results.get(fixture.name),
      { name: fixture.name, kind: "valid", ...fixture.size },
      `${fixture.name} は従来どおりデコードできること`,
    );
  }
  for (const fixture of brokenImageFixtures()) {
    assert.deepEqual(
      results.get(fixture.name),
      {
        name: fixture.name,
        kind: "broken",
        decodeError: "InvalidImageStructureError",
        strictError: "InvalidImageStructureError",
        fallbackToOriginal: true,
        shrunk: false,
      },
      `${fixture.name} はエラーとして扱われること`,
    );
  }
});
