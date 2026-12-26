import { Type } from "@google/genai";
import { generateContentWithRetry } from "./util.js";
import { getRandomItems, UserInfoGemini, SYSTEM_INSTRUCTION, safeFetch } from "@bsky-affirmative-bot/shared-configs";
import {
  generateWorkCandidates,
  pickLuckyMusic,
  pickVerifiedLuckies,
  recentLuckyNames,
  rememberLuckyName,
  type LuckyKind,
  type VerifiedLucky,
} from "./fortuneLuckyWorks.js";

export interface FortuneResult {
  /** 画像へ描く占い本文。セクションごとに改行済み。 */
  fortune: string;
  emojis: string;
}

type LuckyCategory = {
  labelJa: string;
  labelEn: string;
  /**
   * 名称はモデルに書かせず、実在を確かめてからコードが決める（fortuneLuckyWorks.ts）。
   * verified はモデルの候補を Wikipedia で確かめるもの、music は iTunes のジャンル別ランキングから選ぶもの。
   */
  source: { type: "verified"; kind: LuckyKind; genres: string[] } | { type: "music" };
  /** 確認の経路が全部だめだったときだけ使う、従来どおりモデルに名称まで書かせる指示。 */
  fallbackInstruction?: (place: string) => string;
};

// 以前は2つを「あわせもつ」ものを選ばせていた。条件が狭すぎて、モデルが
// 「焼肉のパフェ」のような存在しない組み合わせを作っていたので1つにした。
const category_food = ["和食", "洋食", "中華料理", "エスニック料理", "カレー", "焼肉", "鍋料理", "ラーメン", "スイーツ", "郷土料理", "パン"];
const category_spot = ["観光地", "公共施設", "商業施設", "自然", "歴史的建造物", "テーマパーク", "文化施設", "アウトドアスポット", "温泉地", "神社仏閣", "スポーツ施設", "水族館や動物園"];
const category_game = ["アクション", "アドベンチャー", "RPG", "シミュレーション", "ストラテジー", "パズル", "FPS", "ホラー", "シューティング", "レース"];
const category_anime = ["バトル", "恋愛", "ファンタジー", "日常系", "スポーツ", "SF", "ホラー", "コメディ", "ロボット", "歴史"];
const category_movie = ["アクション", "コメディ", "ドラマ", "ファンタジー", "ホラー", "ミュージカル", "サスペンス", "アニメ", "恋愛"];
const category_animal = ["肉食", "草食", "夜行性", "飛行", "水生", "爬虫類", "哺乳類", "昆虫", "群れで行動", "単独行動", "鳥類", "両生類"];

const LUCKY_CATEGORIES: LuckyCategory[] = [
  {
    labelJa: "ラッキースポット", labelEn: "Lucky Spot",
    source: { type: "verified", kind: "spot", genres: category_spot },
    fallbackInstruction: (place) => `${place}にある${getRandomItems(category_spot, 1)}の中から、実在する場所の具体的な名称を選ぶ`,
  },
  {
    labelJa: "ラッキーフード", labelEn: "Lucky Food",
    source: { type: "verified", kind: "food", genres: category_food },
    fallbackInstruction: () => `${getRandomItems(category_food, 1)}の中から、実在する定番の料理の名称を選ぶ`,
  },
  { labelJa: "ラッキーゲーム", labelEn: "Lucky Game", source: { type: "verified", kind: "game", genres: category_game } },
  { labelJa: "ラッキーアニメ", labelEn: "Lucky Anime", source: { type: "verified", kind: "anime", genres: category_anime } },
  { labelJa: "ラッキームービー", labelEn: "Lucky Movie", source: { type: "verified", kind: "movie", genres: category_movie } },
  { labelJa: "ラッキーミュージック", labelEn: "Lucky Music", source: { type: "music" } },
  {
    labelJa: "ラッキーアニマル", labelEn: "Lucky Animal",
    source: { type: "verified", kind: "animal", genres: category_animal },
    fallbackInstruction: () => `${getRandomItems(category_animal, 1)}の特徴を持つ、実在する動物の種名を選ぶ`,
  },
];

type ChosenLucky = { category: LuckyCategory; fixed?: VerifiedLucky };

function recentKey(category: LuckyCategory): string {
  return category.source.type === "music" ? "music" : category.source.kind;
}

/** 指定のカテゴリについて、実在を確かめた名称を1つずつ決める。決まらなかった枠は undefined。 */
async function resolveLuckies(categories: LuckyCategory[], ja: boolean): Promise<Array<VerifiedLucky | undefined>> {
  const lang = ja ? "ja" : "en";
  const requests = categories.flatMap((category) =>
    category.source.type === "verified"
      ? [{
          kind: category.source.kind,
          genre: getRandomItems(category.source.genres, 1)[0],
          avoid: recentLuckyNames(category.source.kind),
        }]
      : [],
  );
  const candidatesPromise = generateWorkCandidates(requests, ja).catch((error) => {
    console.warn("[WARN][FORTUNE] Lucky candidate generation failed:", error);
    return {} as Awaited<ReturnType<typeof generateWorkCandidates>>;
  });

  const verifiedIndexes = categories.flatMap((category, index) => (category.source.type === "verified" ? [index] : []));
  const verifiedPromise = candidatesPromise.then((candidates) =>
    pickVerifiedLuckies(
      verifiedIndexes.map((index) => {
        const kind = (categories[index].source as { kind: LuckyKind }).kind;
        return { kind, candidates: candidates[kind] ?? [], avoid: recentLuckyNames(kind) };
      }),
      lang,
    ).then((results) => ({ candidates, results })),
  );

  return Promise.all(categories.map(async (category, index) => {
    const source = category.source;
    if (source.type === "music") {
      const fixed = await pickLuckyMusic(ja);
      console.log(`[INFO][FORTUNE] ${category.labelJa}: ${fixed?.name ?? "(none)"}`);
      return fixed;
    }
    const { candidates, results } = await verifiedPromise;
    const { work, rejected } = results[verifiedIndexes.indexOf(index)];
    console.log(
      `[INFO][FORTUNE] ${category.labelJa}: ${work?.name ?? "(none)"} / candidates=${JSON.stringify(candidates[source.kind] ?? [])} rejected=${JSON.stringify(rejected)}`,
    );
    return work;
  }));
}

/**
 * ラッキー項目を3つ決める。
 *
 * 1. ランダムに3カテゴリ選び、まとめて確かめる。
 * 2. 決まらなかった枠は、まだ使っていないカテゴリで1度だけやり直す（音楽は Wikipedia に
 *    依存しないので最優先で回す）。
 * 3. それでも空いた枠は、従来どおりモデルに名称まで書かせる（Wikipedia が落ちているときなど）。
 */
async function chooseLuckies(ja: boolean): Promise<ChosenLucky[]> {
  const picked = [...LUCKY_CATEGORIES].sort(() => Math.random() - 0.5).slice(0, LUCKY_KEYS.length);
  const chosen: Array<ChosenLucky | undefined> = (await resolveLuckies(picked, ja))
    .map((fixed, index) => (fixed ? { category: picked[index], fixed } : undefined));

  const used = new Set(picked);
  const missing = chosen.flatMap((lucky, index) => (lucky ? [] : [index]));
  if (missing.length > 0) {
    const spares = LUCKY_CATEGORIES.filter((category) => !used.has(category))
      .sort((a, b) => Number(b.source.type === "music") - Number(a.source.type === "music") || Math.random() - 0.5)
      .slice(0, missing.length);
    spares.forEach((category) => used.add(category));
    const retried = await resolveLuckies(spares, ja);
    missing.forEach((slot, index) => {
      const category = spares[index];
      const fixed = retried[index];
      if (category && fixed) chosen[slot] = { category, fixed };
    });
  }

  const fallbacks = LUCKY_CATEGORIES.filter((category) => category.fallbackInstruction);
  const result = chosen.map((lucky, index) => {
    if (lucky) return lucky;
    // 他の枠と見出しが重ならないものを選ぶ。
    const taken = new Set(chosen.flatMap((value) => (value ? [value.category] : [])));
    const category = fallbacks.find((value) => !taken.has(value))!;
    chosen[index] = { category };
    console.warn(`[WARN][FORTUNE] ${category.labelJa}: unverified fallback`);
    return chosen[index]!;
  });

  for (const { category, fixed } of result) {
    if (fixed) rememberLuckyName(recentKey(category), fixed.name);
  }
  return result;
}

const LUCKY_KEYS = ["lucky_1", "lucky_2", "lucky_3"] as const;

export type FortuneSections = {
  advice: string;
  action: string;
  luckies: Array<{ label: string; name: string; reason: string }>;
};

/** モデルが本文に混ぜた改行・空行を1行へ畳む。レイアウトの改行はこちらで決める。 */
function oneLine(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s*\n+\s*/g, " ").trim() : "";
}

/**
 * 占い結果を画像へ描く本文にする。
 *
 * 以前は本文を1本の文字列でモデルに書かせていたので、ラッキー項目が段落に埋もれたり
 * 1行に詰められたりと、日によって見た目が揃わなかった。項目ごとに受け取り、
 * 見出し・改行はコードで固定する。
 */
export function formatFortuneText(sections: FortuneSections, langStr: string): string {
  const ja = langStr === "日本語";
  const heading = (label: string) => (ja ? `【${label}】` : `[${label}]`);
  const blocks: string[] = [];

  if (sections.advice) blocks.push(`${heading(ja ? "今日の運勢" : "Today's Fortune")}\n${sections.advice}`);
  if (sections.action) blocks.push(`${heading(ja ? "ラッキーアクション" : "Lucky Action")}\n${sections.action}`);
  for (const lucky of sections.luckies) {
    if (!lucky.name) continue;
    blocks.push(`${heading(lucky.label)} ${lucky.name}${lucky.reason ? `\n${lucky.reason}` : ""}`);
  }

  return blocks.join("\n\n");
}

export type FortuneOptions = {
  /**
   * ラッキーアクションの動作候補に混ぜる「投稿する」の言い方。既定は Bluesky 向け。
   * Fediverse 版は相手のサーバのソフトに合わせて渡す（Misskey ならノート、など）。
   */
  postAction?: string;
};

export const DEFAULT_FORTUNE_POST_ACTION = "Blueskyにポストする";

export async function generateFortuneResult(
  userinfo: UserInfoGemini,
  options: FortuneOptions = {},
): Promise<FortuneResult> {
  const ja = userinfo.langStr === "日本語";
  const maxLength = ja ?
    "文字数の目安: advice は150文字以内、lucky_action は80文字以内、各ラッキー項目の reason は60文字以内。" :
    "Length guide: advice up to 300 characters, lucky_action up to 160 characters, each lucky reason up to 120 characters.";

  const place_language = ja ? "日本" : "世界";
  const part_language = `**${userinfo.langStr}で出力してください**。`;
  const category_main = ["日常", "冒険", "リラックス", "自己成長", "絆", "笑い", "チャレンジ", "創造性", "感謝", "スピード", "バランス", "決断", "整理整頓", "推し活", "恋愛"];
  const category_action_place = ["公共交通機関", "コンビニ", "公園", "カフェ", "スーパーマーケット", "いつもと違う道", "会社や学校", "ショッピングモール"];
  const category_action_attr = ["赤色", "青色", "緑色", "白色", "黒色", "暖かみのある", "恋愛にまつわるもの", "歴史にまつわるもの", "ホラーにまつわるもの", "混んでいる", "空いている", "かわいい", "全肯定botたんっぽい"];
  const category_action_act = ["食べる", "写真を撮る", "音を聞く", "手に取る", "歩く", "匂いをかぐ", "座る", "空を見上げる", "絵を描く", "メモやブログを書く", options.postAction ?? DEFAULT_FORTUNE_POST_ACTION, "勉強する"];
  const category_action_subject = ["経験したことないもの", "期間や季節の限定品", "動いているもの", "最初に目に入ったもの", "ちょっと苦手なもの", "昨日見た夢", "最近の目標", "最近の推し"];

  // 3カテゴリはコードで選ぶ。見出しをモデルに書かせると表記が揺れる。
  const luckies = await chooseLuckies(ja);
  const part_luckies = luckies
    .map(({ category, fixed }, index) =>
      fixed
        ? `* ${LUCKY_KEYS[index]} は「${category.labelJa}」で、「${fixed.name}」に決まっている。name には「${fixed.name}」をそのまま書き、reason に、今日の占いのテーマとこの作品がどう結び付くかを書く。参考情報は事実の確認用で、説明文としてそのまま写さないこと。参考情報と矛盾すること・参考情報に無い設定や場面は書かない。参考情報: ${fixed.summary}`
        : `* ${LUCKY_KEYS[index]} は「${category.labelJa}」。${category.fallbackInstruction?.(place_language) ?? "実在するものを選ぶ"}こと。name に名称、reason に選んだ理由を書く。`,
    )
    .join("\n");

  const prompt =
`占いをしてください。
${part_language}
占い結果を以下の条件に基づいて、項目ごとに生成してください。
${maxLength}
どの項目にも改行や空行は入れないでください。
占い結果に、「最高」などの最上級表現を使わないこと。
* advice: 占いテーマは${getRandomItems(category_main, 2)}です。2つのテーマを合わせたアドバイスをしてください。
* lucky_action: ${getRandomItems(category_action_attr, 1)}の${getRandomItems(category_action_place, 1)}の場所で、${getRandomItems(category_action_subject, 1)}を${getRandomItems(category_action_act, 1)}する指示を出してください。自然な文章にしてください。
${part_luckies}
悪い内容が一切含まれないようにしてください。

emojis: この占い結果を総括（サマリー）する絵文字を【必ずちょうど3つ】考えてください。

以下がユーザ名です。
-----
ユーザ名: ${userinfo.follower.displayName}`;

  const contents: any[] = [prompt];

  if (userinfo?.image) {
    for (const img of userinfo.image) {
      try {
        const response = await safeFetch(img.image_url);
        if (!response.ok) {
          console.warn(`[WARN] Failed to fetch image: ${img.image_url} (Status: ${response.status})`);
          continue;
        }
        const imageArrayBuffer = await response.arrayBuffer();
        const base64ImageData = Buffer.from(imageArrayBuffer).toString("base64");
        contents.push({
          inlineData: {
            mimeType: img.mimeType,
            data: base64ImageData,
          }
        });
      } catch (e) {
        console.warn(`[WARN] Error fetching image: ${img.image_url}`, e);
        continue;
      }
    }
  }

  const luckySchema = {
    type: Type.OBJECT,
    properties: {
      name: { type: Type.STRING, description: "名称" },
      reason: { type: Type.STRING, description: "選んだ理由（改行なし）" },
    },
    required: ["name", "reason"],
  };

  const response = await generateContentWithRetry({
    feature: "BSKY_FORTUNE",
    contents,
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          advice: { type: Type.STRING, description: "2つのテーマを合わせたアドバイス（改行なし）" },
          lucky_action: { type: Type.STRING, description: "ラッキーアクション（改行なし）" },
          lucky_1: luckySchema,
          lucky_2: luckySchema,
          lucky_3: luckySchema,
          emojis: {
            type: Type.STRING,
            description: "絵文字3つのみ（スペースや区切り文字等は含めず、例: 🔮✨🍀）"
          },
        },
        required: ["advice", "lucky_action", ...LUCKY_KEYS, "emojis"]
      }
    }
  }, 3, userinfo);

  try {
    const responseText = response.text || "{}";
    const json = JSON.parse(responseText.replace(/\[.*?\]/gs, ''));
    const fortune = formatFortuneText({
      advice: oneLine(json.advice),
      action: oneLine(json.lucky_action),
      luckies: luckies.map(({ category, fixed }, index) => ({
        label: ja ? category.labelJa : category.labelEn,
        // 作品系は確かめた名称を使う。モデルが書き換えていても採らない。
        name: fixed?.name ?? oneLine(json[LUCKY_KEYS[index]]?.name),
        reason: oneLine(json[LUCKY_KEYS[index]]?.reason),
      })),
    }, userinfo.langStr ?? "");
    return {
      fortune,
      emojis: oneLine(json.emojis) || "🔮✨🍀",
    };
  } catch (e) {
    console.error("[ERROR] Failed to parse Structured Outputs JSON in generateFortuneResult:", e);
    return {
      fortune: response.text || "",
      emojis: "🔮✨🍀",
    };
  }
}
