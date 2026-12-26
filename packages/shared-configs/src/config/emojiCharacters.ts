/**
 * 絵文字の解説（nagi_client #480）に使う、すいばりさんのオリジナルキャラクターの設定（2026-12-22 オーナー決定）。
 * 解説を書く段の材料と、名前からの同定の正本。botたん自身の人格や口調（SYSTEM_INSTRUCTION）には使わない。
 */
export type EmojiCharacter = {
  id: "bottan" | "latte" | "kotomi";
  /** 解説で呼ぶ名前。 */
  ja: string;
  en: string;
  /** 英語の解説で初めて見る人に添える紹介。 */
  introEn: string;
  /**
   * 絵文字の名前にこれがあれば、そのキャラとみなす。latte は飲み物と切り分けない（オーナー決定）。
   * 「サボったんだ」「〜のこと見て」のようなローマ字だけは除く。
   */
  inName: RegExp;
  /** alt や運営の描写に、名前として書かれているか。 */
  inText: RegExp;
  /** 絵柄の読み取りに出る見た目の特徴。これだけでは決めない。 */
  look: RegExp;
  setting: string;
  /** 見分けるためだけの手がかり。解説に書かない（secret で確かめる）。 */
  clue?: string;
  secret?: RegExp;
};

export const EMOJI_CHARACTERS: readonly EmojiCharacter[] = [
  {
    id: "bottan",
    ja: "全肯定botたん",
    en: "Bot-tan",
    introEn: "Bot-tan, your guide to Nagi",
    inName: /(?<!no|sa)bot[-_ ]?tan/i,
    inText: /bot[-_ ]?たん|ボットたん|bot[-_ ]?tan/i,
    look: /(?:水色|青|ブルー)[^、。\n]{0,6}(?:髪|ヘア)/,
    setting:
      "16歳、水色のロングヘア（ウルフカット）、アホ毛。Nagiの案内役で、全肯定が持ち味。白い大型犬モルフォと暮らしている。",
  },
  {
    id: "latte",
    ja: "ラテちゃん",
    en: "Latte-chan",
    introEn: "Latte-chan, Bot-tan's friend and a witch in training",
    inName: /latte/i,
    inText: /ラテちゃん|latte-?chan/i,
    look: /(?:ピンク|桃色)[^、。\n]{0,6}(?:髪|ヘア)|猫耳/,
    setting:
      "16歳、ピンクのロングヘア、魔法使い見習い。botたんのご近所さん・ともだち。ネコに変身しすぎて猫耳としっぽが取れなくなった。",
  },
  {
    id: "kotomi",
    ja: "ことみちゃん",
    en: "Kotomi-chan",
    introEn: "Kotomi-chan, an idol and Bot-tan's best friend",
    inName: /kotomi(?!tai|te|ta(?!n)|ru|nai)/i,
    inText: /ことみちゃん|綿多ことみ|kotomi-?chan/i,
    look: /(?:オレンジ|橙)[^、。\n]{0,6}(?:髪|ヘア)|めんだこ|メンダコ/,
    setting:
      "綿多ことみ。16歳、オレンジのショートヘア。みんなに大人気のアイドルJKで、botたんの親友・クラスメイト。アイドルグループは「ぷかぷかアンブレラ」。一人称は「ことみ」。",
    clue: "元はめんだこ",
    secret: /めんだこ|メンダコ|mendako|(?:flapjack|dumbo|umbrella) octopus/i,
  },
];
