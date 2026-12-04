/**
 * Nagi の返事の長さ設定（preferences の replyLength）。
 *
 * 文字数ではなく文数で指示する。Gemma は字数の指定を守らない（generateAffirmativeWord の
 * 長さの経緯を参照）ので、プロンプトの指示に加えて、上限を超えた分を文の切れ目で切る。
 * 未指定は従来どおり（Bluesky など、設定を持たない経路のため）。
 */
export const REPLY_LENGTHS = ['short', 'normal', 'long'] as const;
export type ReplyLength = (typeof REPLY_LENGTHS)[number];

export const isReplyLength = (value: unknown): value is ReplyLength =>
  typeof value === 'string' && (REPLY_LENGTHS as readonly string[]).includes(value);

/** 切り詰めの上限文数。long は今の長さのままにするので切らない。 */
export const REPLY_LENGTH_MAX_SENTENCES: Record<ReplyLength, number | undefined> = {
  short: 2,
  normal: 3,
  long: undefined,
};

/** 文末とみなす記号。「…」は文中の間（えっと…）にも使われるので含めない。 */
const TERMINATORS = new Set(['。', '！', '？', '!', '?', '．']);
/** 文末の記号のあとに続けて同じ文へ含めるもの（閉じ括弧・絵文字・顔文字の記号・空白）。 */
const TRAILING = /[\s」』）)】〕\]～〜♪☆★♡♥…ー\p{Extended_Pictographic}\p{Emoji_Component}️‍]/u;

/**
 * 文に分ける。改行と文末記号を区切りにし、区切りの直後に続く閉じ括弧・絵文字・空白は
 * 前の文へ含める（「すごい！✨」を「すごい！」と「✨」に割らない）。
 * 半角ピリオドは直後が空白か末尾のときだけ文末とする（小数や URL を割らない）。
 */
export function splitSentences(text: string): string[] {
  const chars = [...text];
  const sentences: string[] = [];
  let current = '';
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index];
    current += char;
    const next = chars[index + 1];
    const isPeriodEnd = char === '.' && (next === undefined || /\s/.test(next));
    if (!TERMINATORS.has(char) && !isPeriodEnd && char !== '\n') continue;
    // 「！？」「!!」のように続く文末記号と、後ろの括弧・絵文字・空白をまとめて取り込む。
    while (index + 1 < chars.length) {
      const following = chars[index + 1];
      if (!TERMINATORS.has(following) && !TRAILING.test(following)) break;
      current += following;
      index++;
    }
    if (current.trim()) sentences.push(current);
    current = '';
  }
  if (current.trim()) sentences.push(current);
  return sentences;
}

export const countSentences = (text: string) => splitSentences(text).length;

/** 上限の文数を超えた分を文の切れ目で落とす。文の途中では切らない。 */
export function limitReplyLength(text: string, length: ReplyLength | undefined): string {
  const max = length ? REPLY_LENGTH_MAX_SENTENCES[length] : undefined;
  if (!max) return text;
  const sentences = splitSentences(text);
  if (sentences.length <= max) return text;
  return sentences.slice(0, max).join('').trimEnd();
}

/** 肯定返信の「文量スタイル」を置き換える指示。undefined は従来のスタイルを使う。 */
export function replyLengthStyle(length: ReplyLength | undefined, ja: boolean): string | undefined {
  if (length === 'short') {
    return ja
      ? '必ず1〜2文で短く返してください。いちばん伝えたいことだけに絞り、それ以外は書かないこと。'
      : 'Always reply in 1–2 sentences. Say only the one thing that matters most.';
  }
  if (length === 'normal') {
    return ja
      ? '必ず2〜3文で返してください。言いたいことを絞り、3文を超えないこと。'
      : 'Always reply in 2–3 sentences. Focus on what matters and never exceed 3 sentences.';
  }
  return undefined;
}

/** 会話返信の長さの行を置き換える指示。undefined は従来の行を使う。 */
export function conversationLengthRule(length: ReplyLength | undefined, ja: boolean): string | undefined {
  if (length === 'short') {
    return ja
      ? '- 必ず1〜2文で短く返してください。質問への説明が必要な場合も、要点だけにしてください。'
      : '- Always reply in 1–2 sentences. Even when explaining, give only the key point.';
  }
  if (length === 'normal') {
    return ja
      ? '- 必ず2〜3文で簡潔に返してください。質問への説明が必要な場合も、3文を超えないでください。'
      : '- Always reply in 2–3 sentences. Even when explaining, never exceed 3 sentences.';
  }
  return undefined;
}
