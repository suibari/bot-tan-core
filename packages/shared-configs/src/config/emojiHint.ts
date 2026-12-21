/**
 * 絵文字の解説に添える元ネタのヒントの上限（文字）。報告フォーム（reportEmojiExplanation の hint）・
 * Discord の入力欄・運営コマンドで共通（nagi_client #480）。
 */
export const EMOJI_EXPLANATION_HINT_MAX = 500;

/** 「言葉」の欄の上限（文字）。これより長い部分は別の書き方として照合しない（bot_brain の emojiHint.ts の MAX_SEGMENT）。 */
export const EMOJI_EXPLANATION_WORDS_MAX = 40;

/**
 * 「言葉」（元の表記）と「元ネタ」の2欄を、1本のヒントにまとめる。言葉は「」で囲む。解説の生成側は、囲んだ
 * 部分を絵文字の言葉の別の書き方の候補として照合する（表記ゆれと認めたものだけ。根拠にはしない）。
 */
export function composeExplanationHint({ words = "", origin = "" }: { words?: string; origin?: string }): string {
  // 囲みの途中で切れないよう、言葉の中のかぎ括弧・引用符と改行は空白にする。
  const spelled = words.replace(/[「」『』"“”《》【】\s]+/g, " ").trim();
  return `${origin.trim()}${spelled ? `「${spelled}」` : ""}`;
}

/** まとめたヒントを2欄に戻す（入力欄の初期値）。末尾の「」が言葉で、無ければ全部を元ネタとして扱う。 */
export function splitExplanationHint(hint: string): { words: string; origin: string } {
  const match = /^([\s\S]*)「([^「」]+)」$/.exec(hint.trim());
  return match && match[2].length <= EMOJI_EXPLANATION_WORDS_MAX
    ? { words: match[2], origin: match[1].trim() }
    : { words: "", origin: hint.trim() };
}
