import { resolveAiRoute } from "@bsky-affirmative-bot/shared-configs";
import { ollamaChat, type OllamaChatOptions, type OllamaMessage } from "../ollamaChat.js";
import { withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";

/*
 * おるすばんbotたん（#423）の1件ごとの1文。「昨日の夜、〇〇さんが〜って言ってたよ！」の形で、
 * 投稿の中身を伝聞で伝える（2026-12-24 オーナー決定。試作 v4 をそのまま本実装にした）。
 *
 * 事実の誤りは致命的なので、モデルの文をそのまま信じない。
 * - 時刻（さっき・昨日の夜…）と名前はコードが決める。文の頭に固定し、表示のたびに作り直す。
 * - 1文・40字以内の短い投稿は、モデルを通さずそのまま「」で引用する。
 * - それ以外はモデルが書き、機械の確かめ（mechanicalProblems）と根拠の照合（verify）を通ったものだけを使う。
 *   通らなければ1回だけ書き直させ、それでも駄目なら要約なし（今の形＝本文の書き出しだけ）にする。
 * - 重い話は具体を書かず、一般的な言葉だけにする（2026-12-24 オーナー決定。引用もしない）。
 */

type ChatFn = (messages: OllamaMessage[], options: OllamaChatOptions) => Promise<string>;

export type DigestSummaryPost = {
  text: string;
  at: Date;
  /** 返信先の本文。意味を取るためだけに渡す。 */
  parentText?: string | null;
  links: { title: string; host: string; description?: string }[];
  images: number;
};
export type DigestSummaryInput = { authorName: string; posts: DigestSummaryPost[]; heavy: boolean };
/** body は名前の直後から（「が〜って言ってたよ！」）。時刻と名前は表示のたびに digestSummarySentence が付ける。 */
export type DigestSummary = { body: string; ending: string; mode: "quote" | "generated" };

/** 他人の投稿を材料にするので、ローカル以外へは送らない。 */
export function isHomeDigestSummaryRouteLocal(): boolean {
  return resolveAiRoute("NAGI_HOME_DIGEST_SUMMARY").provider === "ollama";
}

const defaultChat: ChatFn = (messages, options) => ollamaChat("NAGI_HOME_DIGEST_SUMMARY", messages, options);

// ---------- 名前と時刻 ----------

/** 「〇〇＠Nagi垢」「🎼〇〇」の飾りを外す。外して空になれば元のまま。 */
export function cleanName(name: string): string {
  const out = name
    .replace(/[@＠].*$/u, "")
    .replace(/^[\p{Extended_Pictographic}\p{Emoji_Component}\s]+/u, "")
    .trim();
  return out || name.trim();
}

const JST_OFFSET_MS = 9 * 3600_000;
const dayIndex = (d: Date) => Math.floor((d.getTime() + JST_OFFSET_MS) / 86_400_000);
function partOfDay(d: Date): string {
  const h = new Date(d.getTime() + JST_OFFSET_MS).getUTCHours();
  if (h < 5) return "夜中";
  if (h < 10) return "朝";
  if (h < 14) return "お昼";
  if (h < 17) return "午後";
  if (h < 19) return "夕方";
  return "夜";
}
function dayPrefix(d: Date, now: Date): string {
  const diff = dayIndex(now) - dayIndex(d);
  if (diff <= 0) return partOfDay(d) === "朝" ? "今朝" : `今日の${partOfDay(d)}`;
  if (diff === 1) return `昨日の${partOfDay(d)}`;
  if (diff === 2) return `おとといの${partOfDay(d)}`;
  return `${diff}日前`;
}
/** 「さっき」「昨日の夜」「おとといのお昼から午後にかけて」など（日本時間）。 */
export function timePhrase(start: Date, end: Date, now: Date): string {
  if (now.getTime() - end.getTime() < 3600_000 && end.getTime() - start.getTime() < 3600_000) return "さっき";
  const a = dayPrefix(start, now);
  const b = dayPrefix(end, now);
  if (a === b) return a;
  if (dayIndex(start) === dayIndex(end)) return `${a}から${partOfDay(end)}にかけて`;
  return `${a}から${b}にかけて`;
}
const prefixOf = (time: string, name: string) => `${time}、${cleanName(name)}さん`;

/** 表示する1文。時刻は表示する時点から数える。 */
export function digestSummarySentence(
  summary: Pick<DigestSummary, "body">,
  context: { authorName: string; start: Date; end: Date; now: Date },
): string {
  return `${prefixOf(timePhrase(context.start, context.end, context.now), context.authorName)}${summary.body}`;
}

// ---------- 伝聞の言い方（1つの要約の中で同じものを使わない） ----------

const ENDINGS: { key: string; re: RegExp; example: string; question?: boolean }[] = [
  { key: "言ってた", re: /(って|と)言ってたよ$/u, example: "〜って言ってたよ" },
  { key: "書いてた", re: /(って|を|と|のことを)書いてたよ$/u, example: "〜を書いてたよ／〜って書いてたよ" },
  { key: "だって", re: /(なん)?だって(よ)?$/u, example: "〜なんだって／〜したんだって" },
  { key: "らしい", re: /らしいよ$/u, example: "〜らしいよ" },
  { key: "みたい", re: /みたい(だよ)?$/u, example: "〜みたい／〜したみたいだよ" },
  { key: "つぶやいてた", re: /(って|と|を)つぶやいてたよ$/u, example: "〜ってつぶやいてたよ" },
  { key: "話してた", re: /(って|の)?話(を)?してたよ$/u, example: "〜の話をしてたよ" },
  { key: "教えてくれた", re: /教えてくれたよ$/u, example: "〜を教えてくれたよ" },
  { key: "報告してた", re: /報告してたよ$/u, example: "〜を報告してたよ" },
  { key: "貼ってた", re: /(を)?(貼|は)ってたよ$/u, example: "〜のお知らせを貼ってたよ（リンクのとき）" },
  { key: "シェアしてた", re: /(を)?シェアしてたよ$/u, example: "〜の記事をシェアしてたよ（リンクのとき）" },
  { key: "聞いてた", re: /(って|を|か)聞いてたよ$/u, example: "〜って聞いてたよ（質問のとき）", question: true },
  { key: "募集してた", re: /(を)?(募集|探)してたよ$/u, example: "〜を探してたよ（質問のとき）", question: true },
];
const stripMark = (s: string) => s.replace(/[！!。〜～♪]+$/u, "").trim();
export function endingOf(sentence: string): string | null {
  const core = stripMark(sentence);
  return ENDINGS.find((e) => e.re.test(core))?.key ?? null;
}
/** 文末の伝聞の言い方を外す（根拠の照合には中身だけを渡す）。 */
export function withoutEnding(text: string): string {
  const core = stripMark(text).replace(/^(が|は|、|も)/u, "");
  const hit = ENDINGS.find((e) => e.re.test(core));
  return hit ? core.replace(hit.re, "") : core;
}
const QUOTE_ENDINGS = [
  { key: "言ってた", text: "って言ってたよ" },
  { key: "つぶやいてた", text: "ってつぶやいてたよ" },
  { key: "書いてた", text: "って書いてたよ" },
  { key: "だって", text: "だって" },
  { key: "報告してた", text: "って報告してたよ" },
];

// ---------- 本文と固有名詞 ----------

/** 人に向けた質問（おすすめ・教えて・知ってる人など）。独り言の「〜かな？」は含まない。 */
const ASKING = /教えて(?:ほしい|欲しい|ください|下さい|くれ(?:る|ない|ません)|[!！?？]|\s|$)|おすすめ(?:ある|あり|は|を)|どう思|知ってる人|誰か/;
/** 選び方（select.ts の QUESTION）と同じ。 */
const QUESTION =
  /[?？]\s*$|[?？](?=\s)|教えて(?:ほしい|欲しい|ください|下さい|くれ(?:る|ない|ません)|[!！?？]|\s|$)|おすすめ(?:ある|あり|は|を)|どう(?:思|でしょ|かな)|知ってる人|誰か/;

/** カスタム絵文字（:name:）・URL・ハッシュタグを外し、行を「 / 」でつなぐ。 */
export function cleanText(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, "")
    .replace(/:[a-z0-9_]+:/gi, "")
    .replace(/(^|\s)#\S+/g, "$1")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" / ")
    .replace(/\s+/g, " ")
    .trim();
}
const norm = (s: string) => s.normalize("NFKC").toLowerCase();
const PLACE =
  /[\p{Script=Han}\p{Script=Katakana}ー]{1,8}(?:駅|市|県|町|区|村|公園|神社|寺|城|島|空港|港|温泉|美術館|博物館|水族館|動物園|ホール|ドーム|アリーナ)/gu;
/** 固有名詞らしい語。strong は必ず残す語（『』の作品名・地名の形・ひらがなの無い短い「」）。 */
export function entities(text: string): { word: string; strong: boolean }[] {
  const t = norm(cleanText(text));
  const found = new Map<string, boolean>();
  for (const m of t.matchAll(/『([^』]{2,30})』/gu)) found.set(m[1], true);
  for (const m of t.matchAll(/「([^」]{2,12})」/gu)) if (!/\p{Script=Hiragana}/u.test(m[1])) found.set(m[1], true);
  for (const m of t.matchAll(PLACE)) found.set(m[0], true);
  for (const m of t.matchAll(/[ァ-ヴー・]{3,}/gu)) {
    if (/^ー+$/.test(m[0])) continue;
    const word = m[0].replace(/^・|・$/g, "");
    found.set(word, found.get(word) ?? false);
  }
  for (const m of t.matchAll(/[a-z][a-z0-9.+-]{1,}/g)) found.set(m[0], found.get(m[0]) ?? false);
  return [...found].map(([word, strong]) => ({ word, strong }));
}

function itemSource(input: DigestSummaryInput): string {
  return input.posts
    .map((p) =>
      [cleanText(p.text), p.parentText ?? "", ...p.links.map((l) => `${l.title}（${l.host}） ${l.description ?? ""}`)].join("\n"),
    )
    .join("\n");
}

function postContent(input: DigestSummaryInput): string {
  return input.posts
    .map((p, i) =>
      [
        input.posts.length > 1 ? `投稿${i + 1}:` : "投稿:",
        p.parentText ? `（返信先。要約しない: ${cleanText(p.parentText)}）` : "",
        cleanText(p.text) || "（本文なし）",
        ...p.links.map((l) => `リンク: ${l.title}（${l.host}）${l.description ? ` — ${l.description.slice(0, 120)}` : ""}`),
        p.images ? `（画像${p.images}枚。中身は見えていない）` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}

const isLong = (input: DigestSummaryInput) => input.posts.length === 1 && [...cleanText(input.posts[0].text)].length >= 120;
/** 要約しすぎないよう、長文と連投には長めの枠を取る。重い話は短く。 */
const maxLength = (input: DigestSummaryInput) => (input.heavy ? 60 : input.posts.length > 1 || isLong(input) ? 120 : 90);

/** 1文・40字以内の短い投稿。モデルを通さず、そのまま引用する。 */
export function quotable(input: DigestSummaryInput): string | null {
  if (input.heavy || input.posts.length !== 1) return null;
  const post = input.posts[0];
  if (post.parentText || post.links.length) return null;
  const t = cleanText(post.text).replace(/[。！!…]+$/u, "");
  if (!t || [...t].length > 40 || t.includes(" / ") || /[。！？!?]./u.test(t)) return null;
  return t;
}

// ---------- 機械の確かめ ----------

/** リンク先の種類を言うための一般語。投稿に無くてもよい。 */
const GENERIC_WORDS = new Set(["ニュース", "ページ", "サイト", "リンク", "お知らせ", "ブログ", "記事", "動画", "シェア"]);

/** 当たった理由の一覧。空なら通過。names はモデルに写させた固有名詞（投稿に実在するものだけ）。 */
export function mechanicalProblems(
  sentence: string,
  input: DigestSummaryInput,
  prefix: string,
  avoid: readonly string[],
  names: readonly string[] = [],
): string[] {
  const problems: string[] = [];
  const source = norm(itemSource(input));
  const rest = sentence.slice(prefix.length);
  const body = norm(rest);
  if (!sentence.startsWith(prefix)) problems.push(`「${prefix}」で始まっていない`);
  if ([...sentence].length > maxLength(input)) problems.push(`長すぎる（${[...sentence].length}字）`);
  if (/https?:|@|\p{Extended_Pictographic}/u.test(sentence)) problems.push("URL・@・絵文字");
  let punct = stripMark(sentence);
  const titles = input.posts.flatMap((p) => p.links.map((l) => l.title));
  for (const t of [...names, ...titles].sort((a, b) => b.length - a.length)) punct = punct.split(t).join("");
  if (/[。！!？?](?=.)/u.test(punct)) problems.push("2文以上");
  const ending = endingOf(sentence);
  if (!ending) problems.push("伝聞の言い方で終わっていない");
  else if (avoid.includes(ending)) problems.push(`「${ending}」はこの要約で使用済み`);
  if (!/^(が|は|、|も|って)/u.test(rest)) problems.push("名前の直後が不自然");
  if (/(から|ので|ため)/u.test(body) && !/(から|ので|ため)/u.test(source)) problems.push("投稿に無い理由のつなぎ（から・ので・ため）");
  if (/(つつ|ながら)/u.test(body) && !/(つつ|ながら)/u.test(source)) problems.push("別々の文をつないだ（つつ・ながら）");
  for (const digits of body.match(/\d+/g) ?? []) if (!source.includes(digits)) problems.push(`投稿に無い数字 ${digits}`);
  for (const { word } of entities(rest))
    if (!source.includes(word) && !GENERIC_WORDS.has(word)) problems.push(`投稿に無い語 ${word}`);

  if (input.heavy) {
    // 重い話は具体を書かない。数字・固有名詞・投稿と同じ漢語（病名・場所など）が残っていれば落とす。
    if (/[！!]/u.test(sentence)) problems.push("重い話に「！」");
    if (/\d/.test(body)) problems.push("重い話に数字");
    if (entities(rest).length) problems.push("重い話に固有名詞");
    for (const kanji of body.match(/\p{Script=Han}{2,}/gu) ?? [])
      if (source.includes(kanji)) problems.push(`重い話の具体 ${kanji}`);
    return problems;
  }

  // 要約しすぎ：地名・作品名は全部、固有名詞は2つまで残す。
  const strong = [...new Set(input.posts.flatMap((p) => entities(p.text)).filter((e) => e.strong).map((e) => e.word))];
  if (input.posts.length === 1 && !isLong(input)) {
    for (const word of strong) if (!body.includes(norm(word))) problems.push(`地名・作品名を落とした ${word}`);
  }
  const all = [...new Set([...strong, ...names])];
  const need = Math.min(2, all.length);
  const kept = all.filter((word) => body.includes(norm(word)));
  if (kept.length < need) problems.push(`固有名詞が少ない（${kept.length}/${need}。投稿の固有名詞: ${all.slice(0, 10).join("・")}）`);
  // リンク：リンク先が何かを書いたか。
  for (const link of input.posts.flatMap((p) => p.links)) {
    const strongTitles = entities(link.title).filter((e) => e.strong).map((e) => e.word);
    const chunks = norm(link.title).match(/[\p{Script=Han}\p{Script=Katakana}ー]{3,}/gu) ?? [];
    const ok = strongTitles.length ? strongTitles.some((w) => body.includes(w)) : chunks.some((w) => body.includes(w));
    if (!ok) problems.push(`リンク先（${(strongTitles[0] ?? link.title).slice(0, 24)}）を書いていない`);
  }
  // 質問：質問だと分かるか。長文の独り言の「〜かな？」までは求めない。
  const mustAsk =
    input.posts.some((p) => ASKING.test(p.text)) ||
    (!isLong(input) && input.posts.length === 1 && QUESTION.test(input.posts[0].text));
  if (mustAsk && !(ending === "聞いてた" || ending === "募集してた" || /[?？]|かな|だろう|聞いて|知りたい|探して|募集|教えて/.test(sentence)))
    problems.push("質問だと分からない");
  return problems;
}

/** 根拠の照合。絵文字・記号・空白の違いでは落とさない（文字と数字だけで比べる）。 */
export function missingEvidence(claims: readonly { claim: string; evidence: string }[], source: string): string[] {
  const letters = (t: string) => norm(t).replace(/[^\p{L}\p{N}]/gu, "");
  const src = letters(source);
  return claims.filter((c) => !letters(c.evidence ?? "") || !src.includes(letters(c.evidence))).map((c) => c.claim);
}

// ---------- モデル ----------

const SENTENCE_FORMAT = { type: "object", properties: { sentence: { type: "string" } }, required: ["sentence"] };
const NAMES_FORMAT = { type: "object", properties: { names: { type: "array", items: { type: "string" } } }, required: ["names"] };
const VERIFY_FORMAT = {
  type: "object",
  properties: {
    claims: {
      type: "array",
      items: { type: "object", properties: { claim: { type: "string" }, evidence: { type: "string" } }, required: ["claim", "evidence"] },
    },
    ok: { type: "boolean" },
    problem: { type: "string" },
  },
  required: ["claims", "ok", "problem"],
};

function instructions(input: DigestSummaryInput, prefix: string, avoid: readonly string[], names: readonly string[], correction?: string) {
  const question = input.posts.some((p) => QUESTION.test(p.text));
  const allowed = ENDINGS.filter((e) => !avoid.includes(e.key) && (question || !e.question));
  const common = [
    "あなたは「全肯定botたん」です。ホームを見ていなかった人に、フォローしている人の投稿を伝聞で1文だけ伝えます。",
    `出力は JSON {"sentence": "..."} だけ。`,
    "## 文の形",
    `- 必ず「${prefix}」で書き始め、続けて「が」「は」「、」など自然な形でつなぐ（時刻と名前はこちらで決めたもの。変えない）。`,
    `- 伝聞の言い方で終える。使える言い方: ${allowed.map((e) => e.example).join("／")}。`,
    avoid.length ? `- この要約ではもう「${avoid.join("」「")}」を使ったので、別の言い方にする。` : "",
    `- 語尾は${input.heavy ? "「。」で終え、「！」は付けない" : "「！」か「よ」で明るく終える"}。敬語は使わず、くだけた言い方。`,
    `- 1つの文。${maxLength(input) - 10}字以内。URL・@・絵文字は書かない。`,
  ];
  const content = input.heavy
    ? [
        "## 中身",
        "- つらい話の投稿。具体（症状・病名・病院・人・場所・数）は書かず、「しんどいことがあった」のような一般的な言葉だけで伝える。",
        "- 励まさない・回復を約束しない・美談にしない。",
      ]
    : [
        "## 中身",
        "- 投稿に書いてあることだけを書く。書いていない理由・感想・評価・結果を足さない。「〜から」「〜ので」で理由をつなぐのは、投稿にそう書いてあるときだけ。",
        "- **要約しすぎない**。作品名・商品名・ゲーム名・人名・店名・地名・数字は投稿の表記のまま必ず残す。「アニメ」「ゲーム」「お店」のようにぼかさない。",
        names.length ? `- この投稿の固有名詞: ${names.join("・")}。話題に関わるものはできるだけ入れる。` : "",
        isLong(input) ? "- 長い投稿で話題が複数あるときは、目立つものを2〜3個並べる。1つの話題だけにしない。" : "",
        "- 投稿者本人がしたこと・思ったことは主語を書かない。投稿者以外（家族・子供・友人・作品の登場人物など）が主語のときは、その主語を必ず残す。",
        "- 時制と完了を変えない。「〜したい」「〜する予定」「〜しようかな」「〜したら」を「〜した」にしない。否定・疑問を肯定に変えない。",
        "- 画像の中身は書かない（見えていない）。",
        "- 返信先が添えてあれば、返信の意味を取るためだけに使う。返信先の内容を投稿者の発言にしない。",
        question
          ? "- 投稿は質問や呼びかけを含む。何を聞いているのか・何を探しているのかが分かるように書き、「〜って聞いてたよ」「〜を探してたよ」のように質問だと分かる言い方にする。"
          : "",
        input.posts.some((p) => p.links.length)
          ? "- リンクが付いている。リンク先が何か（リンクのタイトルから分かる範囲で、何のお知らせ・記事・ページか）を必ず書く。タイトルの『』の作品名・固有名詞は表記のまま。リンク先の記事は投稿者が書いたものではないので「記事を書いてた」にせず「〜のお知らせを貼ってたよ」「〜の記事をシェアしてたよ」のようにする。URL は書かない。"
          : "",
        input.posts.length > 1
          ? `- これは同じ人の${input.posts.length}件の連投。話題が複数あれば、目立つものを2〜3個「〜したり、〜したり」のように並べる。1つにまとめすぎない。`
          : "",
      ];
  return [
    ...common,
    ...content,
    careNarrativeRules(true, ["つらい話の投稿でも1文は書く。そのときは具体を書かず「しんどいことがあった」のように一般的な言葉にする。"]),
    ...(correction ? ["## 書き直し", correction] : []),
  ]
    .filter(Boolean)
    .join("\n");
}

/** 投稿の固有名詞をモデルに写させ、投稿に実在するものだけを残す。 */
async function extractNames(input: DigestSummaryInput, chat: ChatFn): Promise<string[]> {
  const raw = await chat(
    [
      {
        role: "system",
        content:
          '投稿とリンクのタイトルから、固有名詞（作品名・ゲーム名・商品名・サービス名・人名・キャラクター名・店名・地名・イベント名）を、表記を変えずにそのまま写して列挙します。一般名詞（ケーキ・アニメ・ゲーム・テレビなど）は入れない。出力は JSON {"names": [...]}。',
      },
      { role: "user", content: postContent(input) },
    ],
    { maxTokens: 200, temperature: 0.1, format: NAMES_FORMAT, timeoutMs: 60_000 },
  );
  const src = norm(itemSource(input));
  const parsed: unknown[] = Array.isArray(JSON.parse(raw)?.names) ? JSON.parse(raw).names : [];
  const names = parsed
    .map((n) => String(n).trim())
    .filter((n) => n.length >= 2 && src.includes(norm(n)) && (n.match(/\p{Script=Hiragana}/gu) ?? []).length < 4);
  return [...new Set(names)].slice(0, 12);
}

async function verify(input: DigestSummaryInput, sentence: string, prefix: string, chat: ChatFn): Promise<{ ok: boolean; problem: string }> {
  const raw = await chat(
    [
      {
        role: "system",
        content: [
          "「要約」が「投稿」に対して正しいかを確かめます。冒頭の時刻・名前と、文末の伝聞の言い方（〜って言ってたよ・〜みたい など）は確かめなくてよい。",
          "要約の中身を1つずつ claims に分け、それぞれ根拠になる投稿（リンクのタイトル・説明を含む）の部分を evidence に**そのまま写して**書きます（言い換え禁止。根拠が無ければ空文字）。",
          "次のどれか1つでも当たれば ok=false にし、problem に短く理由を書きます。",
          "1. 根拠の無い内容がある（理由・結果・感想・同時・因果を足している）",
          "2. 行為者が違う（投稿者以外がしたことを投稿者がしたことにしている、またはその逆）",
          "3. 時制・完了・意図が変わっている（予定・願望・条件を、したことにしている）",
          "4. 否定・疑問が肯定に変わっている",
          "5. 数・固有名詞・作品名・地名が投稿と違う",
          "6. 返信先の内容を投稿者の発言にしている",
          "言い換え・省略・口調の違いは問題にしません。主語が省かれていれば投稿者本人のことです。",
        ].join("\n"),
      },
      { role: "user", content: `${postContent(input)}\n\n要約:\n${withoutEnding(sentence.slice(prefix.length))}` },
    ],
    { maxTokens: 600, temperature: 0.1, format: VERIFY_FORMAT, timeoutMs: 120_000 },
  );
  const parsed = JSON.parse(raw);
  const claims = Array.isArray(parsed?.claims)
    ? parsed.claims.map((c: any) => ({ claim: String(c?.claim ?? ""), evidence: String(c?.evidence ?? "") }))
    : [];
  if (!claims.length) return { ok: false, problem: "根拠を挙げられなかった" };
  const missing = missingEvidence(claims, itemSource(input));
  if (missing.length) return { ok: false, problem: `根拠が投稿に見つからない：${missing.join("／")}` };
  return { ok: parsed.ok === true, problem: String(parsed.problem ?? "") };
}

const MAX_ATTEMPTS = 2;

/**
 * 1件の要約。作れなかったら null（呼び出し側は今の形＝本文の書き出しだけを出す）。
 * avoid はこの要約の中で既に使った言い方。now は文の時刻を決めるのに使う（保存するのは body だけ）。
 * Ollama の不通・壊れた出力は例外。
 */
export async function summarizeDigestItem(
  input: DigestSummaryInput,
  options: { now: Date; avoid: readonly string[]; chat?: ChatFn },
): Promise<DigestSummary | null> {
  if (!input.posts.length) return null;
  const chat = options.chat ?? defaultChat;
  const { avoid } = options;
  const prefix = prefixOf(timePhrase(input.posts[0].at, input.posts.at(-1)!.at, options.now), input.authorName);

  const quote = quotable(input);
  if (quote) {
    const pick = QUESTION.test(quote)
      ? { key: "聞いてた", text: "って聞いてたよ" }
      : (QUOTE_ENDINGS.find((e) => !avoid.includes(e.key)) ?? QUOTE_ENDINGS[0]);
    return { body: `が「${quote}」${pick.text}！`, ending: pick.key, mode: "quote" };
  }

  const names = input.heavy ? [] : await extractNames(input, chat);
  let correction: string | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const sentence = await withNarrativeCareGuard({
      route: "HOME_DIGEST_SUMMARY",
      japanese: true,
      generate: async (care) => {
        const raw = await chat(
          [
            { role: "system", content: instructions(input, prefix, avoid, names, [correction, care].filter(Boolean).join("\n") || undefined) },
            { role: "user", content: postContent(input) },
          ],
          { maxTokens: 200, temperature: 0.5, format: SENTENCE_FORMAT, timeoutMs: 90_000 },
        );
        return String(JSON.parse(raw)?.sentence ?? "").trim();
      },
      mapText: (text: string, fn) => fn(text),
    });
    const problems = mechanicalProblems(sentence, input, prefix, avoid, names);
    // 重い話は一般的な言葉だけなので、根拠の照合はしない（具体が無いことを機械で確かめている）。
    const check = problems.length
      ? { ok: false, problem: problems.join("、") }
      : input.heavy
        ? { ok: true, problem: "" }
        : await verify(input, sentence, prefix, chat);
    if (check.ok) return { body: sentence.slice(prefix.length), ending: endingOf(sentence)!, mode: "generated" };
    const hints = [
      /理由のつなぎ/.test(check.problem) ? "「から」「ので」「ため」は使わず、出来事を「〜して、〜した」のように並べるだけにする。" : "",
      /2文以上/.test(check.problem) ? "文の途中に「。」「！」「？」を入れない。" : "",
      /固有名詞が少ない|落とした/.test(check.problem) ? "挙げた固有名詞を、表記を変えずに文に入れる。" : "",
      /重い話/.test(check.problem) ? "具体を書かず、一般的な言葉だけにする。" : "",
    ].join("");
    correction = `前の案「${sentence}」は、次の理由で使えませんでした：${check.problem}。${hints}投稿に書いてあることだけで書き直すこと。${maxLength(input) - 10}字以内。`;
  }
  return null;
}
