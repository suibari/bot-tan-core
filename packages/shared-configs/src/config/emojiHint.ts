/**
 * 絵文字の解説に添える元ネタのヒントの上限（文字）。報告フォーム（reportEmojiExplanation の hint）・
 * Discord の入力欄・運営コマンドで共通（nagi_client #480）。
 */
export const EMOJI_EXPLANATION_HINT_MAX = 500;

/**
 * 作り直しで運営が書く「正しい言葉」の上限（文字）。検索語の先頭に使うので、言葉1つ分に抑える
 * （モデルに決めさせる言葉の上限と同じ）。
 */
export const EMOJI_EXPLANATION_PHRASE_MAX = 40;

/** 作り直しで運営が書く「描写・使う場面」の上限（文字）。解説を書く段にだけ渡す。 */
export const EMOJI_EXPLANATION_DESCRIPTION_MAX = 200;
