/**
 * えもじずかんのコメントの文字数（docs/emoji-explanation-records.md 7.4節、決定5・決定14）。
 *
 * **このファイルは nagi_client に写しがある。** 2026-12-22 のオーナー決定で、npm パッケージには
 * せず、クライアントとサーバーの両方に同じ関数を置き、共通のテストケース
 * （emojiCommentTextCases.ts）で一致を確かめることにした。数え方を変えるときは、
 * 両方の関数とケースの一覧を同じ変更で直すこと。ずれると「クライアントでは書けたのに
 * AppView が表示しない」コメントが生まれる。
 *
 * 数え方：NFC に正規化し、前後の空白（String.prototype.trim と同じ範囲）を落としてから、
 * Intl.Segmenter の grapheme で数える。合成絵文字は1つで1、改行も1（CRLF は1つで1）。
 * 言語の判定はしない。
 */

/** 書記素の上限。言語を問わず一律（決定5）。Lexicon の maxGraphemes と同じ。 */
export const EMOJI_COMMENT_MAX_GRAPHEMES = 150;
/** UTF-8 のバイト数の上限。Lexicon の maxLength と同じで、レコードに書く本文そのものに掛かる。 */
export const EMOJI_COMMENT_MAX_BYTES = 1500;

export type EmojiCommentTextStatus = {
  /** 数えた書記素の数（正規化した後）。 */
  graphemes: number;
  /** 表示できる長さか。false のときは reason に理由が入る。 */
  ok: boolean;
  /** empty: 空・空白だけ。tooLong: 150書記素を超える。tooManyBytes: 本文が1500バイトを超える。 */
  reason?: "empty" | "tooLong" | "tooManyBytes";
};

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** 数える前の正規化。NFC にして前後の空白を落とす。 */
export function normalizeEmojiCommentText(text: string): string {
  return text.normalize("NFC").trim();
}

/** 正規化した後の書記素の数。 */
export function countEmojiCommentGraphemes(text: string): number {
  let count = 0;
  for (const _ of segmenter.segment(normalizeEmojiCommentText(text))) count += 1;
  return count;
}

/**
 * コメントとして出せる長さか。バイト数は正規化する前の本文（レコードに書く値）で数える。
 * クライアントは書く前にこれで止め、AppView は取り込んだ本文をこれで見て表示を決める。
 */
export function emojiCommentTextStatus(text: string): EmojiCommentTextStatus {
  const graphemes = countEmojiCommentGraphemes(text);
  if (graphemes === 0) return { graphemes, ok: false, reason: "empty" };
  if (graphemes > EMOJI_COMMENT_MAX_GRAPHEMES)
    return { graphemes, ok: false, reason: "tooLong" };
  if (new TextEncoder().encode(text).length > EMOJI_COMMENT_MAX_BYTES)
    return { graphemes, ok: false, reason: "tooManyBytes" };
  return { graphemes, ok: true };
}
