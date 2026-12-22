/**
 * えもじずかんのコメントの文字数の共通テストケース（決定5・決定14、2026-12-22 オーナー決定）。
 *
 * **nagi_client へこのファイルをそのまま写し、クライアントの関数でも全件を通すこと。**
 * サーバー（このパッケージの emojiCommentText.ts）とクライアントの数え方が一致していることは、
 * 両方が同じこの一覧を通ることでだけ確かめる。ケースを足すときは両方に足す。
 *
 * 見分けにくい文字（結合文字・異体字セレクタ・ZWJ・全角空白など）は \u エスケープで書き、
 * 写すときに文字が化けたり正規化されたりしないようにしている。
 */

export type EmojiCommentTextCase = {
  /** 何を確かめるケースか。 */
  name: string;
  text: string;
  /** 正規化した後の書記素の数。 */
  graphemes: number;
  ok: boolean;
  reason?: "empty" | "tooLong" | "tooManyBytes";
};

/** 👨‍👩‍👧‍👦（4人家族。4つの絵文字を ZWJ でつないだ1書記素、UTF-8 で25バイト）。 */
const FAMILY = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";

export const EMOJI_COMMENT_TEXT_CASES: readonly EmojiCommentTextCase[] = [
  { name: "空", text: "", graphemes: 0, ok: false, reason: "empty" },
  { name: "半角空白だけ", text: "   ", graphemes: 0, ok: false, reason: "empty" },
  {
    name: "改行・タブ・全角空白だけ",
    text: "\n\t　\r\n",
    graphemes: 0,
    ok: false,
    reason: "empty",
  },
  { name: "1文字", text: "a", graphemes: 1, ok: true },
  { name: "ちょうど150（日本語）", text: "あ".repeat(150), graphemes: 150, ok: true },
  {
    name: "151（日本語）",
    text: "あ".repeat(151),
    graphemes: 151,
    ok: false,
    reason: "tooLong",
  },
  { name: "ちょうど150（英語）", text: "a".repeat(150), graphemes: 150, ok: true },
  {
    name: "151（英語）",
    text: "a".repeat(151),
    graphemes: 151,
    ok: false,
    reason: "tooLong",
  },
  {
    name: "前後の空白・改行は数えない（中身150）",
    text: `  　${"あ".repeat(150)}\n\n`,
    graphemes: 150,
    ok: true,
  },
  {
    name: "前後を落としても151",
    text: ` ${"あ".repeat(151)} `,
    graphemes: 151,
    ok: false,
    reason: "tooLong",
  },
  { name: "途中の改行は1つで1", text: "line1\nline2", graphemes: 11, ok: true },
  { name: "途中の CRLF は1つで1", text: "a\r\nb", graphemes: 3, ok: true },
  { name: "途中の空白は数える", text: "a  b", graphemes: 4, ok: true },
  { name: "合体絵文字（ZWJ の家族）は1", text: FAMILY, graphemes: 1, ok: true },
  { name: "国旗は1", text: "\u{1F1EF}\u{1F1F5}", graphemes: 1, ok: true },
  { name: "肌の色つきは1", text: "\u{1F44D}\u{1F3FD}", graphemes: 1, ok: true },
  { name: "キーキャップは1", text: "1️⃣", graphemes: 1, ok: true },
  {
    name: "タグ付きの旗（スコットランド）は1",
    text: "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    graphemes: 1,
    ok: true,
  },
  { name: "結合文字の é（NFD）は1", text: "é", graphemes: 1, ok: true },
  { name: "結合文字の が（NFD）は1", text: "が", graphemes: 1, ok: true },
  {
    name: "149文字＋合体絵文字でちょうど150",
    text: `${"a".repeat(149)}${FAMILY}`,
    graphemes: 150,
    ok: true,
  },
  {
    name: "150文字＋肌の色つき絵文字で151",
    text: `${"あ".repeat(150)}\u{1F44D}\u{1F3FD}`,
    graphemes: 151,
    ok: false,
    reason: "tooLong",
  },
  {
    name: "NFD の が 150個は150（NFC で数える）",
    text: "が".repeat(150),
    graphemes: 150,
    ok: true,
  },
  {
    name: "合体絵文字60個は1500バイトちょうどで出せる",
    text: FAMILY.repeat(60),
    graphemes: 60,
    ok: true,
  },
  {
    name: "合体絵文字61個は150書記素以内でも1500バイトを超える",
    text: FAMILY.repeat(61),
    graphemes: 61,
    ok: false,
    reason: "tooManyBytes",
  },
];
