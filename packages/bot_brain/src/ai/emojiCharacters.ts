import { EMOJI_CHARACTERS, type EmojiCharacter } from "@bsky-affirmative-bot/shared-configs";
import type { EmojiContext } from "./emojiContext.js";

/**
 * 絵文字に出てくるオリジナルキャラクター（botたん・ラテちゃん・ことみちゃん）の同定（nagi_client #480）。
 * 名前のパターンと、alt・運営の描写に書かれた名前は、コードだけで決める。それ以外はモデルの答えを
 * そのままは信じず、絵柄の特徴と、近傍か同じシリーズの絵文字の両方が合うときだけ認める。
 */

/** 絵文字の名前から決まるキャラ。 */
export const charactersInName = (name: string): EmojiCharacter[] =>
  EMOJI_CHARACTERS.filter((character) => character.inName.test(name));

/** 名前からキャラの部分を除いた残り（「:bottan-igyo:」→「igyo」）。 */
export const withoutCharacterNames = (name: string): string =>
  EMOJI_CHARACTERS.reduce((rest, { inName }) => rest.replace(new RegExp(inName.source, "gi"), "_"), name.replace(/^:|:$/g, ""))
    .replace(/[-_\s]+/g, "_")
    .replace(/^_|_$/g, "");

/** 言葉がキャラの名前だけか（「ぼったん」「ラテ」）。絵文字の言葉ではなく、名前の読みを答えただけのもの。 */
export const isCharacterName = (phrase: string): boolean =>
  /^(?:全肯定)?(?:bot|ボット|ぼっと|ぼっ|ボッ)[-_ ]?(?:たん|タン|tan)$|^(?:ラテ|らて|latte|(?:綿多)?ことみ|コトミ|kotomi)(?:ちゃん|-?chan)?$/i.test(
    phrase.trim(),
  );

export type CharacterClues = {
  name: string;
  /** キャラの名前が書いてあれば信じてよいもの（alt・運営の描写）。 */
  told: readonly (string | null | undefined)[];
  /** 絵柄の読み取り（推測）。 */
  look: string;
  context?: EmojiContext;
  /** モデルが答えたキャラの id。 */
  claimed?: readonly string[];
};

export function identifyCharacters({ name, told, look, context, claimed = [] }: CharacterClues): EmojiCharacter[] {
  const related = [...(context?.neighbors ?? []).map((item) => item.name), ...(context?.series ?? [])];
  return EMOJI_CHARACTERS.filter(
    (character) =>
      character.inName.test(name) ||
      told.some((text) => text && character.inText.test(text)) ||
      (claimed.includes(character.id) &&
        character.look.test(look) &&
        related.some((other) => character.inName.test(other))),
  );
}

/** 書く段に渡す設定。どの絵文字にも渡す（名前にパターンの無い絵文字でも見分けられるように）。 */
export const characterSettingLines = (): string[] => [
  "オリジナルキャラクターの設定（正しい。3人ともNagiの世界の住人）:",
  ...EMOJI_CHARACTERS.map(
    ({ id, ja, setting, clue }) =>
      `- ${id}: ${ja}。${setting}${clue ? `（見分けるためだけの手がかり。どの欄にも書かない: ${clue}）` : ""}`,
  ),
];

/** 同定できなかったキャラの名前。モデルが当てはめて書いた文を外すために使う。 */
export const unidentifiedNames = (identified: readonly EmojiCharacter[]): string[] =>
  EMOJI_CHARACTERS.filter((character) => !identified.includes(character)).flatMap(({ ja, en }) => [
    ja.replace("全肯定", ""),
    en,
  ]);

/**
 * 秘密の設定に触れているか。その絵文字自身がその題材（めんだこの絵文字）で、キャラとして同定していないときだけ許す。
 * 英語では「めんだこ」が ただの octopus に訳されうるので、秘密のあるキャラの絵文字ではそれも止める。
 */
export const mentionsSecret = (
  sentence: string,
  identified: readonly EmojiCharacter[],
  ownTexts: readonly (string | null | undefined)[],
): boolean =>
  EMOJI_CHARACTERS.some(
    (character) =>
      character.secret &&
      (identified.includes(character)
        ? character.secret.test(sentence) || /octopus/i.test(sentence)
        : character.secret.test(sentence) &&
          (character.inText.test(sentence) || !ownTexts.some((text) => text && character.secret!.test(text)))),
  );
