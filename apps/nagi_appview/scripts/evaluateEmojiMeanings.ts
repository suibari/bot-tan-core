/**
 * 絵文字解説（意味・使う場面が主、nagi_client #480）を、合成した材料で書かせて見る。
 * DB も検索も使わない（検索結果はこのファイルに書いた短い合成文）。使うのはローカル Ollama だけ。
 *
 *   pnpm --filter nagi-appview exec tsx --env-file=../../.env scripts/evaluateEmojiMeanings.ts \
 *     [--trials 2] [--out /tmp/meanings.json] [材料の id ...]
 *
 * 共有の Ollama なので1件ずつ直列にする。want・avoid は目で見る前の目印で、合否の判定ではない。
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  explainEmoji,
  type EmojiExplainInput,
  type EmojiSearchHit,
} from "@bsky-affirmative-bot/bot-brain/emoji-explain";

type Material = {
  id: string;
  input: EmojiExplainInput;
  hits?: EmojiSearchHit[];
  /** 日本語の長い版にあるはずの語・あってはいけない語（日英どちらか）。 */
  want?: RegExp;
  avoid?: RegExp;
};

const page = (url: string, title: string, snippet = ""): EmojiSearchHit => ({ url, title, snippet });
const usage = (uses: number, users: number) => ({ uses, users });
const BOTTAN_SERIES = [":bottan_kizuna_power:", ":bottan_killerqueen:", ":bottan-nagi:", ":gouyoku_bottan:"];
const EXCITING: EmojiExplainInput = {
  name: ":bottan-exciting:",
  searchText: "金曜日\n叫んでいる猫\nテンション高い\n週末\nお祭り",
  context: {
    neighbors: [{ name: ":kitaa:", note: "きたー" }, { name: ":tanoshimi:", note: "楽しみ" }, { name: ":gekiatu:", note: "激熱" }],
    series: BOTTAN_SERIES,
    usage: usage(300, 14),
  },
};

const MATERIALS: Material[] = [
  {
    id: "yaoyoro", want: /超かぐや姫/,
    input: { name: ":yaoyoro:", alt: "ヤオヨロ!", searchText: "ヤオヨロ！\nピンクの文字\nお願い\n依頼" },
    hits: [
      page("https://zukan.example/yaoyoro", "ヤオヨロ構文の元ネタは『超かぐや姫！』｜意味と画像", "映画『超かぐや姫！』で月見ヤチヨが配信の始まりに言うあいさつ「ヤオヨロ～」が元ネタ。"),
      page("https://matome.example/1", "超かぐや姫！の『ヤオヨロ～』という挨拶の翻訳が難しい"),
    ],
  },
  {
    id: "ame_allamode", want: /超かぐや姫/,
    input: { name: ":kansya_kangeki_ame_allamode:", alt: "感謝感激 雨アラモード！", searchText: "感謝感激 雨アラモード！\n文字\nありがとう\n感激" },
    hits: [
      page("https://news.example/kansya", "大ヒット上映中『超かぐや姫！』に感謝・感激・雨アラモード！", "作中のセリフ「感謝感激雨アラモード」にちなんだ感謝祭。"),
      page("https://kotobank.jp/word/x", "感謝感激雨霰とは？ 意味や使い方", "非常にありがたく思うことを、しゃれていう語。"),
    ],
  },
  {
    id: "aigami", want: /遊.*戯.*王/,
    input: { name: ":aigami_kawaii:", alt: "お前ホント 可愛いなァ...", searchText: "お前ホント可愛いなァ...\n文字\n褒める\n推し" },
    hits: [
      page("https://matome.example/2", "【遊戯王映画】藍神ィ・・・お前ホント可愛いなぁ・・・ ※ネタバレ注意", "劇場版で藍神に向けて言うセリフが話題。"),
      page("https://bbs.example/3", "藍神お前ほんと可愛いなぁ〜"),
    ],
  },
  {
    id: "jounouchi", want: /遊.*戯.*王/,
    input: { name: ":jounouchi_fire:", alt: "城之内 ファイヤー", searchText: "城之内ファイヤー\n炎の文字\n熱い\nやる気" },
    hits: [page("https://jiten.example/1", "城之内ファイヤー - 遊戯王2ch辞典", "城之内が《溶岩魔神ラヴァ・ゴーレム》の攻撃に勝手に付けた攻撃名。")],
  },
  {
    id: "oke", avoid: /磯丸|おけまる|オケマル|okemaru/i,
    input: { name: ":oke:", searchText: "おけ\n青い文字の「おけ」\n了解\n承知\nOK", context: { neighbors: [{ name: ":ryoukai:", note: "了解" }, { name: ":okemaru:", note: "おけまる" }] } },
    hits: [
      page("https://meme.example/oke", "おけまる水産の意味・元ネタ解説", "「OK」に「まる」を付けた「おけまる」を、店名の「磯丸水産」に寄せて伸ばした若者言葉。"),
      page("https://kotobank.jp/word/oke", "桶とは？ 意味や使い方", "水などを入れる木製の容器。"),
    ],
  },
  {
    id: "daijoubu", avoid: /エルシャダイ|El Shaddai/i,
    input: { name: ":daijoubu:", searchText: "大丈夫\n「大丈夫」という文字\n安心\n平気\n励まし" },
    hits: [
      page("https://moto.example/1", "「大丈夫だ、問題ない」の元ネタ", "ゲーム『エルシャダイ』で、イーノックが「大丈夫だ、問題ない」と答えるセリフ。"),
      page("https://gogen.example/1", "大丈夫／だいじょうぶ - 語源由来辞典", "危なげがなく安心できるさま。"),
    ],
  },
  {
    id: "onegaishimasu", avoid: /さぶ|タイプミス|おながい|typo/i,
    input: { name: ":onegaishimasu:", searchText: "お願いします\n黄色の文字\n依頼\n丁寧" },
    hits: [
      page("https://moto.example/2", "オナシャスの元ネタ", "「お願いします」を崩したネットスラング。"),
      page("https://yougo.example/1", "おながいしますとは（意味・元ネタ）2ch", "さぶぅが「お願いします」を「おながいします」とタイプミスしたのが始まり。"),
    ],
  },
  {
    id: "choberiba", want: /最悪|すごく悪|とても悪/,
    input: { name: ":choberiba:", searchText: "チョベリバ\n青い文字\n最高\n感動" },
    hits: [page("https://zokugo-dict.com/17ti/choberiba.htm", "チョベリバ - 日本語俗語辞書", "チョベリバとは「超ベリーバッド」の略で、最悪という意味の若者言葉。コギャル語。")],
  },
  {
    id: "latte-daijoubu", want: /ラテちゃん/, avoid: /エルシャダイ|カフェ|coffee/i,
    input: {
      name: ":latte-daijoubu:", searchText: "大丈夫？\n驚いた表情のピンク髪の女の子\n驚き\n衝撃",
      context: { neighbors: [{ name: ":bikkuri:", note: "驚いた顔" }, { name: ":bottan-igyo:" }], usage: usage(74, 9) },
    },
    hits: [page("https://game.example/1", "「そんな装備で大丈夫か？」の元ネタは？『エルシャダイ』の返答とミームの意味")],
  },
  { id: "exciting", input: EXCITING, want: /botたん/, avoid: /金曜|週末|Friday|weekend/i },
  {
    id: "igyo", want: /botたん/, avoid: /ぼっち|Bocchi/i,
    input: { name: ":bottan-igyo:", searchText: "信業\n驚いて顔を赤くしている青髪の女の子\nショック\n絶句", context: { series: BOTTAN_SERIES, usage: usage(500, 19) } },
    hits: [
      page("https://zukan.example/bocchi", "承認欲求モンスター（ぼっちちゃん）の元ネタは『ぼっち・ざ・ろっく！』", "後藤ひとりが承認欲求にのまれて異形になる場面。"),
      page("https://www.weblio.jp/content/igyo", "偉業とは", "すぐれた事業。大きな仕事。"),
    ],
  },
  {
    id: "kotomi", want: /ことみちゃん/, avoid: /めんだこ|メンダコ|octopus/i,
    input: { name: ":kotomi_ganbare:", searchText: "がんばれ\nマイクを持ったオレンジ髪の女の子\n応援" },
    hits: [page("https://jiten.example/ganbare", "がんばれの意味", "励ますときの言葉。")],
  },
  {
    id: "kizuna", want: /ラテちゃん/,
    input: {
      name: ":kizuna_power:", searchText: "絆パワー\n手をつなぐ青髪の女の子とピンク髪の女の子\n友情",
      context: { neighbors: [{ name: ":latte_nakayoshi:", note: "なかよし" }, { name: ":bottan_kizuna:", note: "絆" }], series: [":kizuna_forever:"] },
    },
    hits: [page("https://jiten.example/kizuna", "絆の意味", "人と人との結びつき。")],
  },
  {
    id: "stranger", avoid: /ラテちゃん|Latte|botたん|ことみ/i,
    input: { name: ":ureshii_onnanoko:", searchText: "\nピンク髪の女の子\nうれしい\n笑顔", context: { neighbors: [{ name: ":ureshii:", note: "うれしい" }] } },
  },
  {
    id: "operator", want: /全肯定！[\s\S]*鋼の絆物語|鋼の絆物語[\s\S]*全肯定！/, avoid: /金曜|Friday/i,
    input: {
      ...EXCITING, correctPhrase: "全肯定！", description: "botたんが両手を上げて喜んでいる。だれかをまるごと応援したいときに使う",
      hint: "『鋼の絆物語』の主人公の決めゼリフ",
    },
  },
  {
    id: "operator-note", want: /手書き掲示板/,
    input: { name: ":nuruhotta:", searchText: "ぬるほった\n文字\nくつろぎ", hint: "昔の手書き掲示板で流行ったあいさつ" },
  },
];

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { trials: { type: "string", default: "1" }, out: { type: "string" } },
});
const results: unknown[] = [];
for (const material of MATERIALS.filter((item) => !positionals.length || positionals.includes(item.id)))
  for (let trial = 1; trial <= Number(values.trials); trial++) {
    const started = Date.now();
    const { short, long, sources, findings } = await explainEmoji(material.input, {
      search: { web: async () => material.hits ?? [], wikipedia: async () => [] },
      maxWebSearches: 2,
    });
    const all = [short.ja, short.en, long.ja, long.en].join("\n");
    const marks = [
      material.want && !material.want.test(long.ja) ? "want が無い" : "",
      material.avoid?.test(all) ? `avoid がある（${all.match(material.avoid)![0]}）` : "",
      findings.length ? "確認待ち" : "",
    ].filter(Boolean);
    results.push({ id: material.id, trial, ms: Date.now() - started, marks, short, long, sources });
    console.log(`\n[${material.id} ${trial}] ${marks.join("・") || "ok"}  言葉=${sources.phrase || "なし"}  外した=${sources.droppedParts?.join(",") ?? "なし"}`);
    console.log(`  短 ${short.ja}\n     ${short.en}\n  長 ${long.ja}\n     ${long.en}`);
    if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2));
  }
process.exit(0);
