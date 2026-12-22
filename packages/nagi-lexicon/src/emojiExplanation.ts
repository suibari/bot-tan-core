import { createHash } from "node:crypto";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** 26文字 = 130ビット。sha256 の先頭を使う。 */
export const EMOJI_EXPLANATION_RKEY_LENGTH = 26;

/** RFC 4648 の base32（小文字・パディングなし）。 */
function base32(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

/**
 * 絵文字の解説レコード（com.suibari.nagi.emojiExplanation）の rkey。
 * 絵文字の AT-URI を sha256 し、base32（小文字）の先頭26文字にする（docs/emoji-explanation-records.md 3節）。
 * 同じ絵文字には常に同じ rkey になる（画像を差し替えても、作り直しても変わらない）。
 * 絵文字の rkey だけだと作者が違うと重なり、did をつなげると did:web の `%` が rkey に使えないので、ハッシュにする。
 */
export function emojiExplanationRkey(emojiUri: string): string {
  return base32(createHash("sha256").update(emojiUri, "utf8").digest()).slice(
    0,
    EMOJI_EXPLANATION_RKEY_LENGTH,
  );
}
