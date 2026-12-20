/**
 * `@napi-rs/canvas` の `loadImage` へ渡してよい画像かを、デコード前にバイト列の構造だけで判定する（#343）。
 *
 * **`loadImage`（0.1.92）は、Skia がデコーダを作れない入力でプロセスごと落ちる**。reject も
 * タイムアウトもしないので、呼び出し側の try/catch では防げない。2026-12-20 に子プロセスで確かめた例:
 *
 * | 入力 | 結果 |
 * |---|---|
 * | PNG の署名＋ゼロ16バイト、IHDR の途中・IDAT の手前で切れたもの | SIGSEGV |
 * | PNG の IDAT 無し、IHDR の寸法0・ビット深度や色の種類が規格外 | SIGSEGV |
 * | JPEG の SOF・SOS の手前で切れたもの、SOF の寸法0、DHT の表番号が範囲外 | SIGSEGV |
 * | WebP の VP8 ヘッダの手前、アニメーション WebP の最初のフレームの途中で切れたもの | SIGSEGV |
 * | WebP の VP8X の画面寸法・フラグ・フレーム位置が中身と合わないもの | SIGSEGV |
 * | GIF の署名＋ゼロ | SIGSEGV |
 * | 正常な HEIC（`ftyp heic`） | SIGSEGV |
 * | 寸法が巨大（30000x30000 など）な PNG / JPEG / GIF | SIGSEGV または Skia の abort |
 *
 * 一方、寸法の読める最初のフレームまでそろっていれば、後ろが欠けていても（欠けた部分を塗らずに）
 * デコードされ、落ちなかった。ここでは安全側に倒して、**ファイルの終わりまで構造がそろっていること**
 * と、ヘッダの段階でデコーダ（libpng / libjpeg-turbo / libwebp の demux）が失敗する条件に当たらない
 * ことを求める。弾かれた画像は呼び出し側の既存のエラー経路（prepareModelImages なら原本をそのまま送る）
 * へ回るだけなので、正常な画像の取りこぼしは起きても軽い。
 *
 * 落ちうる入力を試すときは、必ず子プロセスで試すこと（test/imageDecodeChild.ts）。
 */

/** 1枚の画素数の上限。64M 画素（RGBA で 256MB）。実測では 256M 画素の GIF が通り、900M 画素で落ちた。 */
export const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;
/** 1辺の上限。JPEG・GIF の寸法欄（16bit）の上限に合わせる。 */
export const MAX_IMAGE_SIDE = 65_535;

export type ImageStructure = {
  format: "png" | "jpeg" | "gif" | "webp" | "avif";
  /** 寸法を読める形式だけ。AVIF は libavif が自分で検証する（壊れた入力は reject で返る）ので読まない。 */
  width?: number;
  height?: number;
};

export class InvalidImageStructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidImageStructureError";
  }
}

function fail(message: string): never {
  throw new InvalidImageStructureError(message);
}

function checkSize(format: string, width: number, height: number): void {
  if (width < 1 || height < 1) fail(`${format} has no size (${width}x${height})`);
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > MAX_IMAGE_PIXELS) {
    fail(`${format} is too large to decode (${width}x${height})`);
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 色の種類ごとに許されるビット深度（PNG 仕様 11.2.2）。 */
const PNG_BIT_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
const PNG_KNOWN_CRITICAL = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);

/**
 * PNG: 全チャンクの長さと CRC、IHDR で始まり IEND で終わること、IHDR の各欄、IDAT があることを見る。
 * APNG（acTL / fcTL / fdAT）や補助チャンクは CRC が合っていれば通す。IEND の後ろの余りは無視する。
 */
function inspectPng(buffer: Buffer): ImageStructure {
  let offset = 8;
  let header: { width: number; height: number } | undefined;
  let sawIdat = false;
  while (true) {
    if (offset + 12 > buffer.length) fail("PNG is truncated (no IEND)");
    const length = buffer.readUInt32BE(offset);
    if (length > 0x7fffffff) fail("PNG chunk length is out of range");
    const end = offset + 12 + length;
    if (end > buffer.length) fail("PNG is truncated inside a chunk");
    const typeBytes = buffer.subarray(offset + 4, offset + 8);
    if (!typeBytes.every((b) => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) {
      fail("PNG chunk type is not ASCII letters");
    }
    const type = typeBytes.toString("latin1");
    if (crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) {
      fail(`PNG ${type} chunk has a bad CRC`);
    }
    const data = buffer.subarray(offset + 8, offset + 8 + length);

    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) fail("PNG does not start with IHDR");
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      const bitDepth = data[8];
      const colorType = data[9];
      if (!PNG_BIT_DEPTHS[colorType]?.includes(bitDepth)) {
        fail(`PNG has an invalid colour type / bit depth (${colorType}/${bitDepth})`);
      }
      if (data[10] !== 0 || data[11] !== 0 || data[12] > 1) fail("PNG has an invalid IHDR method");
      checkSize("PNG", width, height);
      header = { width, height };
    } else if (type === "IHDR") {
      fail("PNG has a second IHDR");
    } else if (type === "IDAT") {
      sawIdat = true;
    } else if (type === "IEND") {
      if (!sawIdat) fail("PNG has no IDAT");
      return { format: "png", ...header! };
    } else if ((typeBytes[0] & 0x20) === 0 && !PNG_KNOWN_CRITICAL.has(type)) {
      // 先頭が大文字のチャンクは「読めなければデコードしてはいけない」もの。libpng はここで失敗する。
      fail(`PNG has an unknown critical chunk ${type}`);
    }
    offset = end;
  }
}

/** JPEG の SOF のうち Skia（libjpeg-turbo）で開けるもの: ベースライン・拡張・プログレッシブ。 */
const JPEG_SUPPORTED_SOF = new Set([0xc0, 0xc1, 0xc2]);
/** libjpeg-turbo が `read_markers` で読めるマーカー（それ以外は JERR_UNKNOWN_MARKER などで失敗する）。 */
function isKnownJpegMarker(marker: number): boolean {
  return (
    JPEG_SUPPORTED_SOF.has(marker) ||
    marker === 0xc4 || // DHT
    marker === 0xda || // SOS
    marker === 0xdb || // DQT
    marker === 0xdc || // DNL
    marker === 0xdd || // DRI
    (marker >= 0xe0 && marker <= 0xef) || // APPn
    marker === 0xfe // COM
  );
}

/**
 * ハフマン表が libjpeg-turbo の `jpeg_make_d_derived_tbl` を通るかを見る。
 * 符号語が長さごとの枠に収まること（全部 1 の符号語は使えない）、DC 表の値が 0〜15 であること。
 */
function checkJpegHuffmanTable(counts: Buffer, values: Buffer, isDc: boolean): void {
  let code = 0;
  for (let length = 1; length <= 16; length++) {
    code += counts[length - 1];
    if (code >= 2 ** length) fail("JPEG has an invalid Huffman table");
    code *= 2;
  }
  if (isDc && values.some((value) => value > 15)) fail("JPEG has an invalid DC Huffman table");
}

/**
 * JPEG: SOI から EOI までマーカーを辿る。libjpeg-turbo がヘッダの段階で失敗する条件（Skia はここで
 * デコーダを作れず、`loadImage` が落ちる）をなぞる:
 *
 * - 知らないマーカー、算術符号・可逆・階層型の SOF、SOF が2つ、SOS が SOF より前
 * - SOF の精度・寸法・成分数・サンプリング係数・量子化表の番号
 * - DQT / DHT / DRI の長さと表の番号、ハフマン表の符号の枠
 * - SOS の成分が SOF に無い・重複、使う量子化表が未定義、MCU のブロック数の上限、プログレッシブの欄
 *
 * スキャンが1つ以上あり、EOI まで届くことも求める。EOI の後ろの余り（カメラの付加情報など）は無視する。
 */
function inspectJpeg(buffer: Buffer): ImageStructure {
  let offset = 2;
  let frame:
    | {
        width: number;
        height: number;
        progressive: boolean;
        components: Map<number, { blocks: number; quantTable: number }>;
      }
    | undefined;
  const quantTables = new Set<number>();
  let scans = 0;
  while (true) {
    if (offset >= buffer.length) fail("JPEG is truncated (no EOI)");
    if (buffer[offset] !== 0xff) fail("JPEG marker is missing");
    // マーカーの前の 0xFF は詰め物として何個でも置ける。
    while (offset < buffer.length && buffer[offset] === 0xff) offset++;
    if (offset >= buffer.length) fail("JPEG is truncated (no EOI)");
    const marker = buffer[offset++];

    if (marker === 0xd9) {
      if (!frame) fail("JPEG has no SOF");
      if (scans === 0) fail("JPEG has no SOS");
      return { format: "jpeg", width: frame.width, height: frame.height };
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue; // 長さを持たない
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && !JPEG_SUPPORTED_SOF.has(marker)) {
      fail(`JPEG uses an unsupported SOF (0x${marker.toString(16)})`);
    }
    if (!isKnownJpegMarker(marker)) fail(`JPEG has an unexpected marker (0x${marker.toString(16)})`);

    if (offset + 2 > buffer.length) fail("JPEG is truncated in a segment length");
    const length = buffer.readUInt16BE(offset);
    if (length < 2) fail("JPEG segment length is too small");
    const end = offset + length;
    if (end > buffer.length) fail("JPEG is truncated inside a segment");
    const data = buffer.subarray(offset + 2, end);
    offset = end;

    if (JPEG_SUPPORTED_SOF.has(marker)) {
      if (frame) fail("JPEG has more than one SOF");
      if (data.length < 6) fail("JPEG SOF is too short");
      const precision = data[0];
      const height = data.readUInt16BE(1);
      const width = data.readUInt16BE(3);
      const count = data[5];
      if (precision !== 8) fail(`JPEG has an unsupported precision (${precision})`);
      if (![1, 3, 4].includes(count)) fail(`JPEG has an unsupported component count (${count})`);
      if (data.length !== 6 + count * 3) fail("JPEG SOF length does not match its components");
      const components = new Map<number, { blocks: number; quantTable: number }>();
      for (let i = 0; i < count; i++) {
        const id = data[6 + i * 3];
        const horizontal = data[7 + i * 3] >> 4;
        const vertical = data[7 + i * 3] & 0x0f;
        const quantTable = data[8 + i * 3];
        if (components.has(id)) fail("JPEG has duplicate component ids");
        if (horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4) {
          fail("JPEG has an invalid sampling factor");
        }
        if (quantTable > 3) fail("JPEG has an invalid quantisation table index");
        components.set(id, { blocks: horizontal * vertical, quantTable });
      }
      checkSize("JPEG", width, height);
      frame = { width, height, progressive: marker === 0xc2, components };
      continue;
    }

    if (marker === 0xdb) {
      let at = 0;
      while (at < data.length) {
        const precision = data[at] >> 4;
        const table = data[at] & 0x0f;
        if (precision > 1 || table > 3) fail("JPEG DQT is malformed");
        at += 1 + 64 * (precision + 1);
        if (at > data.length) fail("JPEG DQT is truncated");
        quantTables.add(table);
      }
      if (data.length === 0) fail("JPEG DQT is empty");
      continue;
    }

    if (marker === 0xc4) {
      let at = 0;
      while (at < data.length) {
        const index = data[at];
        if ((index & 0xef) > 3) fail("JPEG DHT has an invalid table index");
        if (at + 17 > data.length) fail("JPEG DHT is truncated");
        const counts = data.subarray(at + 1, at + 17);
        const total = counts.reduce((sum, value) => sum + value, 0);
        if (total > 256) fail("JPEG DHT has too many symbols");
        if (at + 17 + total > data.length) fail("JPEG DHT is truncated");
        checkJpegHuffmanTable(counts, data.subarray(at + 17, at + 17 + total), (index & 0x10) === 0);
        at += 17 + total;
      }
      if (data.length === 0) fail("JPEG DHT is empty");
      continue;
    }

    if (marker === 0xdd) {
      if (data.length !== 2) fail("JPEG DRI has a bad length");
      continue;
    }

    if (marker === 0xda) {
      if (!frame) fail("JPEG has SOS before SOF");
      const count = data[0];
      if (!(count >= 1 && count <= 4) || data.length !== 4 + count * 2) fail("JPEG SOS is malformed");
      const seen = new Set<number>();
      let blocks = 0;
      for (let i = 0; i < count; i++) {
        const id = data[1 + i * 2];
        const tables = data[2 + i * 2];
        const component = frame.components.get(id);
        if (!component || seen.has(id)) fail("JPEG SOS refers to an unknown component");
        seen.add(id);
        if ((tables >> 4) > 3 || (tables & 0x0f) > 3) fail("JPEG SOS has an invalid Huffman table index");
        if (!quantTables.has(component.quantTable)) fail("JPEG uses an undefined quantisation table");
        blocks += count === 1 ? 1 : component.blocks;
      }
      if (blocks > 10) fail("JPEG sampling factors are too large for an interleaved scan");
      const spectralStart = data[1 + count * 2];
      const spectralEnd = data[2 + count * 2];
      const approximationHigh = data[3 + count * 2] >> 4;
      const approximationLow = data[3 + count * 2] & 0x0f;
      if (frame.progressive) {
        const bad =
          (spectralStart === 0
            ? spectralEnd !== 0
            : spectralStart > spectralEnd || spectralEnd > 63 || count !== 1) ||
          (approximationHigh !== 0 && approximationLow !== approximationHigh - 1) ||
          approximationLow > 13;
        if (bad) fail("JPEG has invalid progressive scan parameters");
      } else if (spectralStart !== 0 || spectralEnd !== 63 || approximationHigh !== 0 || approximationLow !== 0) {
        fail("JPEG has invalid sequential scan parameters");
      }
      scans++;
      // 圧縮データ: 0xFF 00（詰め物）と RST は読み飛ばし、次のマーカーで止まる。
      while (true) {
        if (offset + 1 >= buffer.length) fail("JPEG is truncated inside scan data");
        if (buffer[offset] !== 0xff) {
          offset++;
          continue;
        }
        const next = buffer[offset + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (next === 0xff) {
          offset++;
          continue;
        }
        break;
      }
    }
  }
}

/** GIF の拡張・画像の副ブロック列（長さ1バイト＋中身、長さ0で終わり）を読み飛ばす。 */
function skipGifSubBlocks(buffer: Buffer, offset: number): number {
  while (true) {
    if (offset >= buffer.length) fail("GIF is truncated inside a data block");
    const size = buffer[offset];
    offset += 1 + size;
    if (size === 0) return offset;
  }
}

/**
 * GIF: 論理画面記述子と色表、拡張ブロックと画像ブロックを順に辿る。画像が1枚以上あり、
 * 各画像の寸法が正しいことを見る。終端（0x3B）が無くても、画像の切れ目でファイルが終わっていれば通す
 * （終端を書かないエンコーダがある）。
 */
function inspectGif(buffer: Buffer): ImageStructure {
  if (buffer.length < 13) fail("GIF is truncated in the screen descriptor");
  const screenWidth = buffer.readUInt16LE(6);
  const screenHeight = buffer.readUInt16LE(8);
  const screenFlags = buffer[10];
  let offset = 13;
  if (screenFlags & 0x80) offset += 3 * 2 ** ((screenFlags & 0x07) + 1);

  let firstFrame: { width: number; height: number } | undefined;
  const result = (): ImageStructure => {
    if (!firstFrame) fail("GIF has no image");
    // 論理画面が 0x0 のときは Skia が最初の画像の寸法を使う。
    const width = screenWidth || firstFrame.width;
    const height = screenHeight || firstFrame.height;
    checkSize("GIF", width, height);
    return { format: "gif", width, height };
  };

  while (true) {
    if (offset > buffer.length) fail("GIF is truncated");
    if (offset === buffer.length) {
      if (firstFrame) return result();
      fail("GIF is truncated before its first image");
    }
    const introducer = buffer[offset];
    if (introducer === 0x3b) return result();
    if (introducer === 0x21) {
      if (offset + 2 > buffer.length) fail("GIF is truncated in an extension");
      offset = skipGifSubBlocks(buffer, offset + 2);
      continue;
    }
    if (introducer !== 0x2c) fail(`GIF has an unknown block (0x${introducer.toString(16)})`);
    if (offset + 10 > buffer.length) fail("GIF is truncated in an image descriptor");
    const left = buffer.readUInt16LE(offset + 1);
    const top = buffer.readUInt16LE(offset + 3);
    const width = buffer.readUInt16LE(offset + 5);
    const height = buffer.readUInt16LE(offset + 7);
    const flags = buffer[offset + 9];
    checkSize("GIF frame", width, height);
    checkSize("GIF frame extent", left + width, top + height);
    offset += 10;
    if (flags & 0x80) offset += 3 * 2 ** ((flags & 0x07) + 1);
    if (offset >= buffer.length) fail("GIF is truncated before image data");
    const minCodeSize = buffer[offset];
    if (minCodeSize < 1 || minCodeSize > 11) fail("GIF has an invalid LZW code size");
    offset = skipGifSubBlocks(buffer, offset + 1);
    firstFrame ??= { width, height };
  }
}

type RiffChunk = { type: string; data: Buffer };

/** RIFF のチャンク列を読む。どのチャンクも親の範囲に収まっていなければならない（奇数長は1バイト詰める）。 */
function readRiffChunks(data: Buffer, label: string): RiffChunk[] {
  const chunks: RiffChunk[] = [];
  let offset = 0;
  while (offset < data.length) {
    if (offset + 8 > data.length) fail(`${label} is truncated in a chunk header`);
    const type = data.toString("latin1", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end > data.length) fail(`${label} is truncated inside ${type}`);
    chunks.push({ type, data: data.subarray(offset + 8, end) });
    offset = end + (size & 1);
  }
  return chunks;
}

/**
 * VP8 / VP8L のビットストリームの頭を確かめ、寸法を返す。libwebp の `VP8GetInfo` / `VP8LGetInfo` と同じ条件。
 */
function inspectWebpBitstream(chunk: RiffChunk): { width: number; height: number } {
  if (chunk.type === "VP8 ") {
    const d = chunk.data;
    if (d.length < 10) fail("WebP VP8 chunk is too short");
    const bits = d[0] | (d[1] << 8) | (d[2] << 16);
    if (bits & 0x01) fail("WebP VP8 does not start with a key frame");
    if (((bits >> 1) & 7) > 3) fail("WebP VP8 has an unknown profile");
    if (!((bits >> 4) & 1)) fail("WebP VP8 first frame is invisible");
    if (bits >>> 5 >= d.length) fail("WebP VP8 partition size is inconsistent");
    if (d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a) fail("WebP VP8 start code is missing");
    return { width: d.readUInt16LE(6) & 0x3fff, height: d.readUInt16LE(8) & 0x3fff };
  }
  if (chunk.type === "VP8L") {
    const d = chunk.data;
    if (d.length < 5) fail("WebP VP8L chunk is too short");
    if (d[0] !== 0x2f) fail("WebP VP8L signature is missing");
    const bits = d.readUInt32LE(1);
    if (bits >>> 29 !== 0) fail("WebP VP8L has an unknown version");
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  fail(`WebP has no image bitstream (${chunk.type})`);
}

/**
 * 1枚分の中身（任意の ALPH ＋ VP8 / VP8L）を確かめ、寸法を返す。libwebp の demux と同じく、
 * ALPH は VP8 より前に1つだけ、VP8L とは組まない、ビットストリームは1つだけ。
 */
function inspectWebpFrame(chunks: RiffChunk[], label: string): { width: number; height: number } {
  let alpha = false;
  let size: { width: number; height: number } | undefined;
  for (const chunk of chunks) {
    if (chunk.type === "ALPH") {
      if (alpha || size) fail(`${label} has a misplaced ALPH chunk`);
      alpha = true;
    } else if (chunk.type === "VP8 " || chunk.type === "VP8L") {
      if (size) fail(`${label} has more than one bitstream`);
      if (alpha && chunk.type === "VP8L") fail(`${label} has ALPH with VP8L`);
      size = inspectWebpBitstream(chunk);
    }
  }
  if (!size) fail(`${label} has no VP8/VP8L chunk`);
  checkSize(label, size.width, size.height);
  return size;
}

/** VP8X の欄で意味が決まっているビット（ICC・アルファ・EXIF・XMP・アニメーション）。ほかが立つと demux が失敗する。 */
const WEBP_VALID_FLAGS = 0x3e;

/**
 * WebP: RIFF の長さとチャンク列が範囲に収まること、画像のビットストリームの頭が正しいことを見る。
 * VP8X（拡張形式）は libwebp の demux の検証（`IsValidExtendedFormat`）をなぞり、静止画なら寸法が画面と
 * 一致すること、アニメーションなら ANIM の後に ANMF が続き、各フレームが画面に収まることを確かめる。
 */
function inspectWebp(buffer: Buffer): ImageStructure {
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize < 4 || 8 + riffSize > buffer.length) fail("WebP is truncated (RIFF size exceeds the data)");
  const chunks = readRiffChunks(buffer.subarray(12, 8 + riffSize), "WebP");
  const first = chunks[0];
  if (!first) fail("WebP has no chunks");
  if (first.type !== "VP8X") return { format: "webp", ...inspectWebpFrame([first], "WebP") };

  if (first.data.length < 10) fail("WebP VP8X chunk is too short");
  const flags = first.data[0];
  if (flags & ~WEBP_VALID_FLAGS) fail("WebP VP8X has unknown flags");
  const width = first.data.readUIntLE(4, 3) + 1;
  const height = first.data.readUIntLE(7, 3) + 1;
  checkSize("WebP", width, height);
  const rest = chunks.slice(1);
  const isImageChunk = (chunk: RiffChunk) =>
    chunk.type === "ALPH" || chunk.type === "VP8 " || chunk.type === "VP8L";

  if (flags & 0x02) {
    if (rest.some(isImageChunk)) fail("animated WebP has a still image chunk");
    const animIndex = rest.findIndex((chunk) => chunk.type === "ANIM");
    if (animIndex < 0) fail("animated WebP has no ANIM chunk");
    if (rest[animIndex].data.length < 6) fail("WebP ANIM chunk is too short");
    const frames = rest.filter((chunk) => chunk.type === "ANMF");
    if (frames.length === 0) fail("animated WebP has no frames");
    if (rest.findIndex((chunk) => chunk.type === "ANMF") < animIndex) fail("WebP ANMF comes before ANIM");
    for (const frame of frames) {
      if (frame.data.length < 16) fail("WebP ANMF chunk is too short");
      const x = frame.data.readUIntLE(0, 3) * 2;
      const y = frame.data.readUIntLE(3, 3) * 2;
      const frameWidth = frame.data.readUIntLE(6, 3) + 1;
      const frameHeight = frame.data.readUIntLE(9, 3) + 1;
      if (x + frameWidth > width || y + frameHeight > height) fail("WebP frame is outside the canvas");
      const size = inspectWebpFrame(readRiffChunks(frame.data.subarray(16), "WebP frame"), "WebP frame");
      if (size.width !== frameWidth || size.height !== frameHeight) {
        fail("WebP frame size does not match its bitstream");
      }
    }
  } else {
    if (rest.some((chunk) => chunk.type === "ANIM" || chunk.type === "ANMF")) {
      fail("still WebP has animation chunks");
    }
    const size = inspectWebpFrame(rest, "WebP");
    if (size.width !== width || size.height !== height) fail("WebP image size does not match the canvas");
  }
  return { format: "webp", width, height };
}

/**
 * ISO-BMFF: AVIF だけを通す。`@napi-rs/canvas` は ftyp の銘柄に avif / avis があれば libavif で開き、
 * 壊れていれば reject で返す。それ以外（HEIC など）は Skia へ回り、正常な HEIC でもプロセスが落ちる。
 */
function inspectIsoBmff(buffer: Buffer): ImageStructure {
  const size = buffer.readUInt32BE(0);
  if (size < 16 || size > buffer.length || size % 4 !== 0) fail("ISO-BMFF ftyp box is malformed");
  const brands = [buffer.toString("latin1", 8, 12)];
  for (let offset = 16; offset + 4 <= size; offset += 4) brands.push(buffer.toString("latin1", offset, offset + 4));
  if (!brands.some((brand) => brand === "avif" || brand === "avis")) {
    fail(`ISO-BMFF image is not AVIF (brands: ${brands.join(",")})`);
  }
  return { format: "avif" };
}

/**
 * `loadImage` に渡してよい構造かを確かめる。渡せなければ `InvalidImageStructureError` を投げる。
 * 形式は拡張子や Content-Type ではなく実バイトで判定する（PDS の mimeType は投稿側の申告なので当てにならない）。
 */
export function inspectImageStructure(buffer: Buffer): ImageStructure {
  if (buffer.length < 12) fail("unrecognised image signature");
  if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(buffer);
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return inspectJpeg(buffer);
  if (/^GIF8[79]a$/.test(buffer.toString("latin1", 0, 6))) return inspectGif(buffer);
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") {
    return inspectWebp(buffer);
  }
  if (buffer.toString("latin1", 4, 8) === "ftyp") return inspectIsoBmff(buffer);
  fail("unrecognised image signature");
}
