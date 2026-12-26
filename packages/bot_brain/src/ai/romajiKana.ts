/**
 * 絵文字の名前（ヘボン式・訓令式の混ざったローマ字）を、ひらがなに機械的に戻す。
 * 絵文字の解説で、LLM が復元した表記の読みが名前と合っているかを確かめるために使う。
 * 辞書は持たないので、英単語（fire、turn など）は読めない。その部分は元のまま残す。
 */
const TABLE: Record<string, string> = {
  kya: "きゃ", kyu: "きゅ", kyo: "きょ", sha: "しゃ", shu: "しゅ", sho: "しょ", sya: "しゃ", syu: "しゅ", syo: "しょ",
  cha: "ちゃ", chu: "ちゅ", cho: "ちょ", tya: "ちゃ", tyu: "ちゅ", tyo: "ちょ", cya: "ちゃ", cyu: "ちゅ", cyo: "ちょ",
  nya: "にゃ", nyu: "にゅ", nyo: "にょ", hya: "ひゃ", hyu: "ひゅ", hyo: "ひょ", mya: "みゃ", myu: "みゅ", myo: "みょ",
  rya: "りゃ", ryu: "りゅ", ryo: "りょ", gya: "ぎゃ", gyu: "ぎゅ", gyo: "ぎょ", ja: "じゃ", ju: "じゅ", jo: "じょ",
  jya: "じゃ", jyu: "じゅ", jyo: "じょ", zya: "じゃ", zyu: "じゅ", zyo: "じょ", bya: "びゃ", byu: "びゅ", byo: "びょ",
  pya: "ぴゃ", pyu: "ぴゅ", pyo: "ぴょ", shi: "し", chi: "ち", tsu: "つ", ji: "じ", fu: "ふ",
  a: "あ", i: "い", u: "う", e: "え", o: "お",
  ka: "か", ki: "き", ku: "く", ke: "け", ko: "こ", sa: "さ", si: "し", su: "す", se: "せ", so: "そ",
  ta: "た", ti: "ち", tu: "つ", te: "て", to: "と", na: "な", ni: "に", nu: "ぬ", ne: "ね", no: "の",
  ha: "は", hi: "ひ", hu: "ふ", he: "へ", ho: "ほ", ma: "ま", mi: "み", mu: "む", me: "め", mo: "も",
  ya: "や", yu: "ゆ", yo: "よ", ra: "ら", ri: "り", ru: "る", re: "れ", ro: "ろ", wa: "わ", wo: "を",
  ga: "が", gi: "ぎ", gu: "ぐ", ge: "げ", go: "ご", za: "ざ", zi: "じ", zu: "ず", ze: "ぜ", zo: "ぞ",
  da: "だ", di: "ぢ", du: "づ", de: "で", do: "ど", ba: "ば", bi: "び", bu: "ぶ", be: "べ", bo: "ぼ",
  pa: "ぱ", pi: "ぴ", pu: "ぷ", pe: "ぺ", po: "ぽ", va: "ば", vi: "び", vu: "ぶ", ve: "べ", vo: "ぼ",
};

/**
 * 語の区切り。ハイフンも区切る（bottan-exciting を1語とみなすと、exciting が読めないために bottan の
 * 読みまで消え、名前との照合が素通りする）。次は区切らない。
 * - 語の終わり（kita-）と、母音の後ろに1音だけ続くハイフン（maipe-su）：長音として使われている。
 * - bot-tan：1つの名前で、分けると「たん」だけが名前の読みとして残る。
 */
const WORD_BREAK = /[_\s]+|(?<!(?:^|[_\s-])bot)(?!(?<=[aiueo])-[^aiueo\W\d_]{0,2}[aiueo](?:[_\s]|$))-(?=[a-z\d])/;

/** 単語ごとに変換し、かなに戻しきれない単語（英単語など）は元のまま残す。 */
export function romajiToHiragana(value: string): string {
  return value
    .toLowerCase()
    .replace(/[-_]?\d+$/, "")
    .split(WORD_BREAK)
    .filter(Boolean)
    .map((word) => {
      const kana = convertWord(word);
      return /[a-z]/.test(kana) ? word : kana;
    })
    .join(" ");
}

function convertWord(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "-") {
      out += "ー";
      i++;
      continue;
    }
    // 促音（kk, tt, tch など）。
    const next = text[i + 1];
    if (ch === next && /[bcdfghjkmpqrstvwxyz]/.test(ch)) {
      out += "っ";
      i++;
      continue;
    }
    if (ch === "t" && next === "c") {
      out += "っ";
      i++;
      continue;
    }
    let matched = false;
    for (const size of [3, 2, 1]) {
      const kana = TABLE[text.slice(i, i + size)];
      if (kana) {
        out += kana;
        i += size;
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (ch === "n" || ch === "m") {
      out += "ん";
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
