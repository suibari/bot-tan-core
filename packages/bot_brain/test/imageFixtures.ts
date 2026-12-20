/**
 * 画像の構造検証（#343）のテスト用フィクスチャ。すべてコード内でバイト列を組み立てる。
 *
 * broken の多くは、`@napi-rs/canvas` 0.1.92 の `loadImage` にそのまま渡すとプロセスごと落ちる
 * （SIGSEGV / abort）ことを 2026-12-20 に子プロセスで確かめた入力。**テストランナーの中で
 * `loadImage` に渡してはいけない**。デコードまで通す確認は imageDecodeChild.ts（子プロセス）で行う。
 */
import { deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";

export type ImageFixture = {
  name: string;
  data: Buffer;
  mimeType: string;
  /** 正常な画像なら、デコード後の寸法。 */
  size?: { width: number; height: number };
};

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

function ihdr(width: number, height: number, bitDepth = 8, colorType = 6): Buffer {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data[8] = bitDepth;
  data[9] = colorType;
  return pngChunk("IHDR", data);
}

/** RGBA の単色画像の圧縮済み走査線（フィルタ0）。 */
function rgbaScanlines(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4).map((_, i) => rgba[i % 4])]);
  return deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
}

function sequence(n: number): Buffer {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(n);
  return data;
}

function fctl(seq: number, width: number, height: number): Buffer {
  const data = Buffer.alloc(26);
  data.writeUInt32BE(seq, 0);
  data.writeUInt32BE(width, 4);
  data.writeUInt32BE(height, 8);
  data.writeUInt16BE(1, 20); // delay 1/10 秒
  data.writeUInt16BE(10, 22);
  return pngChunk("fcTL", data);
}

/** 2フレームの APNG。 */
function apng(width: number, height: number): Buffer {
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(2, 0);
  return Buffer.concat([
    PNG_SIGNATURE,
    ihdr(width, height),
    pngChunk("acTL", actl),
    fctl(0, width, height),
    pngChunk("IDAT", rgbaScanlines(width, height, [255, 0, 0, 255])),
    fctl(1, width, height),
    pngChunk("fdAT", Buffer.concat([sequence(2), rgbaScanlines(width, height, [0, 0, 255, 255])])),
    pngChunk("IEND"),
  ]);
}

function canvasImage(width: number, height: number) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#4488cc";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#ffffff";
  context.fillRect(width * 0.1, height * 0.1, width * 0.3, height * 0.3);
  return canvas;
}

type PngChunk = { type: string; start: number; end: number };

function pngChunks(png: Buffer): PngChunk[] {
  const chunks: PngChunk[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    chunks.push({ type: png.toString("latin1", offset + 4, offset + 8), start: offset, end: offset + 12 + length });
    offset += 12 + length;
  }
  return chunks;
}

/** JPEG のマーカー位置（SOS まで）。 */
function jpegMarkerOffset(jpeg: Buffer, marker: number): number {
  let offset = 2;
  while (offset < jpeg.length) {
    if (jpeg[offset + 1] === marker) return offset;
    offset += 2 + jpeg.readUInt16BE(offset + 2);
  }
  throw new Error(`marker 0x${marker.toString(16)} not found`);
}

type RiffChunk = { type: string; data: Buffer };

function riffChunks(webp: Buffer): RiffChunk[] {
  const chunks: RiffChunk[] = [];
  for (let offset = 12; offset + 8 <= webp.length; ) {
    const size = webp.readUInt32LE(offset + 4);
    chunks.push({ type: webp.toString("latin1", offset, offset + 4), data: webp.subarray(offset + 8, offset + 8 + size) });
    offset += 8 + size + (size & 1);
  }
  return chunks;
}

function riffChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.write(type, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

function riff(chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from("WEBP"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function uint24(value: number): Buffer {
  const data = Buffer.alloc(3);
  data.writeUIntLE(value, 0, 3);
  return data;
}

/** canvas の静止 WebP の VP8 ビットストリームを2フレーム並べたアニメーション WebP。 */
function animatedWebp(still: Buffer, width: number, height: number): Buffer {
  const frameChunks = riffChunks(still).filter((chunk) => ["ALPH", "VP8 ", "VP8L"].includes(chunk.type));
  const hasAlpha = frameChunks.some((chunk) => chunk.type === "ALPH");
  const vp8x = Buffer.concat([Buffer.from([0x02 | (hasAlpha ? 0x10 : 0), 0, 0, 0]), uint24(width - 1), uint24(height - 1)]);
  const anim = Buffer.from([0, 0, 0, 0, 0, 0]);
  const frame = riffChunk(
    "ANMF",
    Buffer.concat([
      uint24(0),
      uint24(0),
      uint24(width - 1),
      uint24(height - 1),
      uint24(100),
      Buffer.from([0]),
      ...frameChunks.map((chunk) => riffChunk(chunk.type, chunk.data)),
    ]),
  );
  return riff([riffChunk("VP8X", vp8x), riffChunk("ANIM", anim), frame, frame]);
}

/** 1x1 の GIF（よく使われる最小形）。 */
const GIF_1X1 = Buffer.from(
  "47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b",
  "hex",
);

/** 2フレームの GIF。 */
function animatedGif(): Buffer {
  const image = GIF_1X1.subarray(19, GIF_1X1.length - 1); // GCE＋画像ブロック
  return Buffer.concat([GIF_1X1.subarray(0, 19), image, image, Buffer.from([0x3b])]);
}

export function validImageFixtures(): ImageFixture[] {
  const canvas = canvasImage(40, 30);
  const png = canvas.toBuffer("image/png");
  const chunks = pngChunks(png);
  const afterIhdr = chunks[0].end;
  const text = pngChunk("tEXt", Buffer.from("Comment\0bot-tan", "latin1"));
  const privateChunk = pngChunk("prVt", Buffer.from("private ancillary"));
  const pngWithExtras = Buffer.concat([
    png.subarray(0, afterIhdr),
    text,
    privateChunk,
    png.subarray(afterIhdr),
    Buffer.from("trailing bytes after IEND"),
  ]);
  const webp = canvas.toBuffer("image/webp", 80);
  return [
    { name: "png", data: png, mimeType: "image/png", size: { width: 40, height: 30 } },
    { name: "png-ancillary-and-trailing", data: pngWithExtras, mimeType: "image/png", size: { width: 40, height: 30 } },
    { name: "apng", data: apng(12, 9), mimeType: "image/png", size: { width: 12, height: 9 } },
    { name: "jpeg", data: canvas.toBuffer("image/jpeg", 90), mimeType: "image/jpeg", size: { width: 40, height: 30 } },
    { name: "webp", data: webp, mimeType: "image/webp", size: { width: 40, height: 30 } },
    { name: "webp-animated", data: animatedWebp(webp, 40, 30), mimeType: "image/webp", size: { width: 40, height: 30 } },
    { name: "gif", data: GIF_1X1, mimeType: "image/gif", size: { width: 1, height: 1 } },
    { name: "gif-animated", data: animatedGif(), mimeType: "image/gif", size: { width: 1, height: 1 } },
  ];
}

export function brokenImageFixtures(): ImageFixture[] {
  const canvas = canvasImage(40, 30);
  const png = canvas.toBuffer("image/png");
  const pngParts = pngChunks(png);
  const firstIdat = pngParts.find((chunk) => chunk.type === "IDAT")!;
  const badCrc = Buffer.from(png);
  badCrc[firstIdat.end - 1] ^= 0xff;

  const jpeg = canvas.toBuffer("image/jpeg", 90);
  const sos = jpegMarkerOffset(jpeg, 0xda);
  // ハフマン表の番号を範囲外（0〜3 の外）にする。libjpeg-turbo の JERR_DHT_INDEX で、ここも落ちる。
  const badHuffman = Buffer.from(jpeg);
  badHuffman[jpegMarkerOffset(jpeg, 0xc4) + 4] = 0x05;

  const webp = canvas.toBuffer("image/webp", 80);
  const vp8x = webp.indexOf("VP8X");
  const canvasMismatch = Buffer.from(webp);
  if (vp8x >= 0) canvasMismatch.writeUIntLE(canvasMismatch.readUIntLE(vp8x + 12, 3) + 1, vp8x + 12, 3);

  const hugeGif = Buffer.from(GIF_1X1);
  hugeGif.writeUInt16LE(65535, 6);
  hugeGif.writeUInt16LE(65535, 8);

  const heicFtyp = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from("ftypheic\0\0\0\0mif1heic", "latin1"),
    Buffer.alloc(1024),
  ]);

  const broken: ImageFixture[] = [
    // #343 の再現例: 署名だけ正しい PNG
    { name: "png-signature-then-zeros", data: Buffer.concat([PNG_SIGNATURE, Buffer.alloc(16)]), mimeType: "image/png" },
    { name: "png-truncated-in-ihdr", data: png.subarray(0, 20), mimeType: "image/png" },
    { name: "png-truncated-before-idat", data: png.subarray(0, firstIdat.start), mimeType: "image/png" },
    { name: "png-truncated-in-idat", data: png.subarray(0, firstIdat.start + 20), mimeType: "image/png" },
    { name: "png-missing-iend", data: png.subarray(0, png.length - 12), mimeType: "image/png" },
    { name: "png-no-idat", data: Buffer.concat([PNG_SIGNATURE, ihdr(10, 10), pngChunk("IEND")]), mimeType: "image/png" },
    { name: "png-bad-crc", data: badCrc, mimeType: "image/png" },
    {
      name: "png-zero-width",
      data: Buffer.concat([PNG_SIGNATURE, ihdr(0, 10), pngChunk("IDAT", deflateSync(Buffer.alloc(10))), pngChunk("IEND")]),
      mimeType: "image/png",
    },
    {
      name: "png-invalid-bit-depth",
      data: Buffer.concat([PNG_SIGNATURE, ihdr(10, 10, 3, 2), pngChunk("IDAT", deflateSync(Buffer.alloc(10))), pngChunk("IEND")]),
      mimeType: "image/png",
    },
    {
      name: "png-huge",
      data: Buffer.concat([PNG_SIGNATURE, ihdr(30000, 30000), pngChunk("IDAT", deflateSync(Buffer.alloc(10))), pngChunk("IEND")]),
      mimeType: "image/png",
    },
    { name: "jpeg-signature-then-zeros", data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(16)]), mimeType: "image/jpeg" },
    { name: "jpeg-truncated-before-sos", data: jpeg.subarray(0, sos), mimeType: "image/jpeg" },
    { name: "jpeg-truncated-in-scan", data: jpeg.subarray(0, Math.floor((sos + jpeg.length) / 2)), mimeType: "image/jpeg" },
    { name: "jpeg-bad-huffman-table-index", data: badHuffman, mimeType: "image/jpeg" },
    {
      name: "webp-signature-then-zeros",
      data: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(16)]),
      mimeType: "image/webp",
    },
    { name: "webp-truncated", data: webp.subarray(0, Math.floor(webp.length / 2)), mimeType: "image/webp" },
    { name: "gif-signature-then-zeros", data: Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(16)]), mimeType: "image/gif" },
    { name: "gif-huge", data: hugeGif, mimeType: "image/gif" },
    { name: "heic", data: heicFtyp, mimeType: "image/heic" },
  ];
  if (vp8x >= 0) broken.push({ name: "webp-canvas-size-mismatch", data: canvasMismatch, mimeType: "image/webp" });
  return broken;
}
