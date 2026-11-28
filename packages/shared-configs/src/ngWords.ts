/**
 * フィルター対象となるNGワードのリスト
 */
export const NG_WORDS = [
  // 寄付系のワード
  "donate",
  "donation",
  "donating",
  "gofund.me",
  "paypal.me",
  // 広告
  "ご案内状況",
  // bot投稿
  "【AUTO】",
  // 暴力系のワード
  "kill",
  "die",
  "death",
  "hurt",
  "harm",
  "murder",
  "suicide",
  "stab",
  "shoot",
  // 攻撃的なワード
  "hate",
  "disgusting",
  "trash",
  "garbage",
  "ugly",
  // 暴言
  "shut up",
  "stfu",
  "fuck off",
  "go away",
  "stop replying",
];

/**
 * テキストにNGワードが含まれているか判定する（大文字小文字区別なし、部分一致）
 * @param text 対象のテキスト
 * @returns 含まれていれば true
 */
export function hasNGWord(text?: string | null): boolean {
  if (!text) return false;
  const lowerText = text.toLowerCase();
  return NG_WORDS.some(word => lowerText.includes(word.toLowerCase()));
}
