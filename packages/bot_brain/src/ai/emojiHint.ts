/**
 * 絵文字の解説に添えるヒント（運営・報告者の記入）の扱い（nagi_client #480）。
 *
 * ヒントは根拠ではない。使うのは次の4つだけ。
 *   1. 検索語に足す（hintQueryTerms）。
 *   2. 元ネタを特定する指示に「未検証のヒント」として見せる（explainEmoji.ts）。
 *   3. 絵文字の言葉の別の書き方を、裏取りの照合に使う（hintAliases）。
 *      「めいっぱいの祝福をきみに」と「目一杯の祝福を君に」のような表記ゆれだけを認め、作品名は認めない。
 *   4. ヒントに書かれた作品名を、裏取りで調べる候補に加える（namesInHint）。最初の検索の根拠に作品名が
 *      出てこなくても調べられるようにするためで、裏が取れなければ捨てる。
 * ヒントにだけ書かれた名前は、裏が取れるまで「書いてはいけない名前」に入れる（hintNameCandidates）。
 */

import { EMOJI_EXPLANATION_PHRASE_MAX } from "@bsky-affirmative-bot/shared-configs";

/** 検索に足す長さ。長い文をそのまま検索に出さない。 */
const QUERY_TERMS_MAX = 80;
const MAX_ALIASES = 3;
const MAX_SEGMENT = 40;

const isKanji = (char: string) => /[\p{Script=Han}々〆ヶ]/u.test(char);
const isKana = (char: string) => /[ぁ-んー]/.test(char);
const length = (value: string) => [...value].length;

/** URL と @メンションは検索にも照合にも使わない。 */
const plain = (hint: string) =>
  hint
    .normalize("NFKC")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)@\S+/g, " ");

/**
 * 運営が書いた「正しい言葉」。検索語にも使うので、ヒントと同じく URL と @メンションは落とす。
 * 何も残らなければ、書かれなかったものとして扱う。
 */
export function confirmedPhrase(value: string | undefined): string | undefined {
  const text = (value ?? "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/(?:^|\s)[@＠]\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^「([^「」]+)」$/, "$1")
    .trim();
  return [...text].slice(0, EMOJI_EXPLANATION_PHRASE_MAX).join("") || undefined;
}

/** ヒントを括弧・句読点・空白・区切り記号で切った部分。 */
export function hintSegments(hint: string): string[] {
  const text = plain(hint);
  // 括弧の中はひとまとまりの言葉（空白や読点を含む台詞・題名）として先に取る。
  const quoted = [...text.matchAll(/[「『"“《【]([^「」『』"“”《》【】]+)[」』"”》】]/g)].map((match) => match[1]);
  const split = text.split(/[\s「」『』"“”《》【】()、。,，.!?:;/／・|=＝→~〜]+/);
  return [...new Set([...quoted, ...split].map((item) => item.trim()).filter(Boolean))].filter(
    (item) => length(item) <= MAX_SEGMENT,
  );
}

/** 検索語に足す言葉。記号を落とし、語の切れ目で短く切る。 */
export function hintQueryTerms(hint: string): string {
  const words = plain(hint)
    .replace(/[「」『』"“”《》【】()、。,，!?:;/／|=＝→]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let out = "";
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (length(next) > QUERY_TERMS_MAX) break;
    out = next;
  }
  return out || [...(words[0] ?? "")].slice(0, QUERY_TERMS_MAX).join("");
}

/**
 * 2つの言葉が、漢字とかなの書き分けだけの違いか。1字ずつ突き合わせ、同じ字はそのまま、漢字1字は
 * 相手のかな1〜4字に当てる。全体を当てきれたときの、同じだった字の数を返す（当てきれなければ -1）。
 * 引数は正規化（normalizeForMatch）した文字列。
 */
export function alignSpelling(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(-1));
  best[0][0] = 0;
  const reach = (i: number, j: number, value: number) => {
    if (value > best[i][j]) best[i][j] = value;
  };
  for (let i = 0; i <= a.length; i++)
    for (let j = 0; j <= b.length; j++) {
      const same = best[i][j];
      if (same < 0) continue;
      if (i < a.length && j < b.length && a[i] === b[j]) reach(i + 1, j + 1, same + 1);
      if (i < a.length && isKanji(a[i]))
        for (let n = 1; n <= 4 && j + n <= b.length && isKana(b[j + n - 1]); n++) reach(i + 1, j + n, same);
      if (j < b.length && isKanji(b[j]))
        for (let n = 1; n <= 4 && i + n <= a.length && isKana(a[i + n - 1]); n++) reach(i + n, j + 1, same);
    }
  return best[a.length][b.length];
}

/** 漢字とかなの書き分けだけが違う、同じ言葉か（同じ字が3つ以上・candidate の4割以上）。引数は正規化した文字列。 */
export function isSpellingVariant(candidate: string, text: string): boolean {
  const same = alignSpelling(candidate, text);
  return same >= 3 && same / length(candidate) >= 0.4;
}

/**
 * ヒントのうち、絵文字の言葉の別の書き方とみなせる部分。絵文字自身の言葉（表記・alt・画像の文字）と
 * 漢字とかなの書き分けだけが違い、同じ字が3つ以上・全体の4割以上あるものだけを認める。
 * 漢字だけの作品名は、どんな読みにも当てられてしまうので、この条件で外れる。
 */
export function hintAliases(
  hint: string,
  phrase: string,
  ownTexts: readonly string[],
  normalize: (value: string) => string,
): string[] {
  const target = normalize(phrase);
  const own = [...new Set([target, ...ownTexts.map(normalize)])].filter((text) => length(text) >= 3);
  const aliases = new Map<string, string>();
  for (const segment of hintSegments(hint)) {
    const candidate = normalize(segment);
    if (!candidate || candidate === target || aliases.has(candidate)) continue;
    if (own.some((text) => isSpellingVariant(candidate, text))) aliases.set(candidate, segment);
  }
  return [...aliases.values()].slice(0, MAX_ALIASES);
}

/** 作品名ではない、解説にふつうに出てくる語。これだけのヒントを「書いてはいけない名前」にしない。 */
const GENERIC =
  /アニメ|漫画|マンガ|まんが|ゲーム|映画|ドラマ|小説|テレビ|番組|インターネット|ネット|スラング|ミーム|掲示板|キャッチコピー|コピー|キャラクター|キャラ|主人公|セリフ|せりふ|台詞|名言|名場面|決め台詞|フレーズ|タイトル|題名|歌詞|主題歌|作品|最終回|最終話|最終|最後|元ネタ|由来|表記|正しい|言葉|意味|絵文字|人気|有名|場面|シーン|英語|日本語|ことわざ|流行語|顔文字|アスキーアート|解説|説明/g;

const isGeneric = (value: string) => length(value.replace(GENERIC, "").replace(/[ぁ-んー\s]/g, "")) < 2;

/** モデルがヒントから抜き出した名前のうち、ヒントにそのまま書かれているもの。 */
export function namesInHint(
  hint: string,
  named: readonly string[],
  normalize: (value: string) => string,
): string[] {
  const whole = normalize(plain(hint));
  return named.filter((name) => length(normalize(name)) >= 2 && whole.includes(normalize(name)) && !isGeneric(name));
}

/**
 * ヒントに書かれた、名前かもしれない言葉。裏が取れるまで解説に書かせない。
 * named はモデルがヒントから抜き出した名前（ヒントにそのまま書かれているものだけを採る）。
 */
export function hintNameCandidates(
  hint: string,
  named: readonly string[],
  normalize: (value: string) => string,
): string[] {
  const fromModel = namesInHint(hint, named, normalize);
  const fromText = hintSegments(hint).filter((segment) => length(normalize(segment)) >= 3);
  const seen = new Set<string>();
  return [...fromModel, ...fromText].filter((name) => {
    const key = normalize(name);
    if (seen.has(key) || isGeneric(name)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 言葉が、裏の取れた名前とふつうの語だけでできているか（「水星の魔女の最終話」）。
 * 裏の取れた題名に続けて書ける言い方まで禁じないために見る。
 */
export function coveredByNames(value: string, verified: readonly string[]): boolean {
  let rest = value.normalize("NFKC");
  for (const name of verified) {
    const target = name.normalize("NFKC");
    let common = "";
    for (let i = 0; i < rest.length; i++)
      for (let j = i + common.length + 1; j <= rest.length && target.includes(rest.slice(i, j)); j++)
        common = rest.slice(i, j);
    if (length(common) >= 3) rest = rest.replace(common, "");
  }
  return rest !== value.normalize("NFKC") && isGeneric(rest);
}
