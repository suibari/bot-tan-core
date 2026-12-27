import { ollamaChat } from "../ollamaChat.js";
import type { CharacterRequest, ResolvedCharacter } from "./characterLookup.js";
import { CLOTHING_TAG_PATTERN, parseSceneCues, type BotOutfit, type SceneCues } from "./botOutfit.js";
import {
  MOSS_BOT_TAN,
  MOSS_BOT_TAN_OUTFITS,
  MOSS_COMPANIONS,
  MOSS_MORPHO,
} from "@bsky-affirmative-bot/shared-configs";

/**
 * botたんのイラスト生成プロンプトを組み立てる層。
 *
 * ## 何を LLM に出させ、何を出させないか
 * LLM に出させるのは **シーンだけ**（姿勢・表情・行為・場所・時間帯・小物・同伴者）。
 * キャラクターの外見はこのファイルの定数で、コード側が必ず前後に連結する。
 *
 * 材料になるのはおやすみポストの本文と、その日の行動履歴
 * （`ScheduledPostCoordinator.ts` の `buildGoodNightImage` が組み立てる）。本文だけを渡すと
 * 「これから就寝します」という枠が主題に見えて、毎日「夜・寝室・目を閉じた botたん」が
 * 出てくる。`SCENE_SYSTEM` 側でも枠が主題でないことを明示している。
 *
 * 理由は2つ。
 *  * 外見を毎回 LLM に書かせると語が揺れ、揺れがそのままキャラ崩れになる
 *  * 拡散モデルは1文の中で「どの属性がどのキャラのものか」を束縛できない。
 *    タグの出どころを1箇所に固定しておかないと、後述の領域プロンプトも組めない
 *
 * 凍結前の generateImage.ts がキャラ特徴をハードコードの英語プロンプトで持ち、
 * 末尾の Scene だけを差し替えていたのと同じ構造をそのまま保っている。
 *
 * ## 数値の出どころ
 * タグ・画風・サンプラ設定はすべて bot-tan-imagegen の PoC（2026-09-06）で実測して
 * 決めたもの。根拠は同リポジトリの RESULTS.md にある。ここを勘で書き換えると、
 * 「背景が出ない」「素人の絵にならない」といった形で静かに劣化する。
 */

// ---------------------------------------------------------------------------
// キャラクター
// ---------------------------------------------------------------------------

type Character = { core: string; outfit: string; accessory: string };

/**
 * 設定画（img/bot-tan-concept.png）から起こしたタグ。
 *
 * **`cloud hair ornament` は入れない。** 設定画には雲のヘアピンがあるが、タグにすると
 * 髪飾りではなく **背景に雲を生やす**。公園も夕焼けも空と雲の絵に化けた（外したら直る
 * ことを同一シードで確認）。蝶だけに絞る。
 *
 * 人数タグ（1girl / 2girls）は core に入れない。呼び出し側が人数を決めるので、
 * 入れると 1girl が二重になる。
 */
const BOT_TAN: Character = {
  // `sidelocks` と `hair between eyes` は設定画の「サイドバング」。顔の左右を長い横髪が
  // 縁取り、前髪の一部が目の間へ落ちる形で、これが無いと横髪の情報を持たない絵が出る。
  // 設定画の「レイヤーカット」は入れない。`wolf cut` は新しめのタグで Animagine XL 4.0
  // での効きが未検証、外すと髪型ごと崩れる。上の2つで足りるかを先に見る。
  core:
    "light blue hair, very long hair, sidelocks, hair between eyes, ahoge, " +
    "thick eyebrows, jitome, half-closed eyes, blue eyes",
  outfit:
    "school uniform, mint green sweater, long sleeves, white collared shirt, blue neck ribbon, blue pleated skirt, white socks, brown loafers",
  accessory: "butterfly hair ornament",
};

/** 設定画には「天」の漢字が入った赤ヘアピンがあるが、拡散モデルに漢字は描けない。狙わない。 */
const LATTE_CHAN: Character = {
  core: "pink hair, very long hair, cat ears, cat tail, white tail, green eyes",
  outfit: "maid, maid headdress, maid apron",
  accessory: "red ribbon, red hair ornament",
};

/**
 * 設定画（bot-tan-com の src/assets/characters/kotomi.png）から起こしたタグ。
 *
 * 衣装は設定画の私服＝アイドル衣装で固定する。ラテちゃんがシーンによらずメイド服なのと
 * 同じ「署名的な1着」の作法で、制服にすると botたんとの差が髪色だけになり、領域を割っても
 * 2人の見分けが弱くなる。
 *
 * **メンダコのヒレ耳とタコ目は、このタグ（SDXL、予備の経路）には入れない。** `tentacle` 系の
 * タグは booru 空間で意味が汚れていて狙うと事故る（`head fins` も安定しない）。
 * ヒレ耳は本番の MOSS 側にだけ、自然文で入れてある（shared-configs の mossCharacters.ts。
 * 2026-12-27、同一シードの比較で決めた）。横長の瞳孔も `rectangular pupils` の効きが
 * 薄い。必要になったら `slit pupils` を同一シードで比較してから足すこと。
 * 赤いメンダコのぬいぐるみはシーン依存の小物なので、固定の accessory には置かない。
 */
const KOTOMI_CHAN: Character = {
  core: "orange hair, short hair, green eyes",
  outfit:
    "pink shirt, puffy short sleeves, frilled sleeves, black skirt, frilled skirt, black footwear",
  accessory: "corset",
};

/**
 * 蝶の髪飾り（`butterfly hair ornament`）に引っ張られて、背中に羽が生えることがある
 * （2026-10-22 のひとりごとのドライランで、私服のカフェの絵に出た）。botたん1人の絵でだけ足す。
 * ユーザーが頼んだ妖精の絵などを消さないため、既存キャラの絵には足さない。
 */
const BOT_TAN_WING_NEGATIVE = "wings, fairy wings, butterfly wings, insect wings";

/** サモエド犬。1girl と競合しないのでキャラ混線を起こさない（領域も割らない）。 */
const MORPHO_TAGS = "samoyed, white dog, dog";

const CHARACTERS = {
  "bot-tan": BOT_TAN,
  "latte-chan": LATTE_CHAN,
  "kotomi-chan": KOTOMI_CHAN,
} as const;

export type ImageCompanion = "morpho" | "latte-chan" | "kotomi-chan";

/** 領域を割る必要がある同伴者（＝女の子）。モルフォは犬なので入らない。 */
const GIRL_COMPANIONS = ["latte-chan", "kotomi-chan"] as const;

/** LLM が返した companions を検証するための集合。SCENE_SCHEMA の enum と揃えること。 */
const COMPANION_NAMES: ReadonlySet<string> = new Set<ImageCompanion>([
  "morpho",
  ...GIRL_COMPANIONS,
]);

// ---------------------------------------------------------------------------
// 画風
// ---------------------------------------------------------------------------

const BASE_NEGATIVE =
  "lowres, bad anatomy, bad hands, text, error, missing finger, extra digits, fewer digits, " +
  "cropped, worst quality, low quality, signature, watermark, username, blurry";

/**
 * 頭身が低くなる（頭が大きくデフォルメ寄りになる）のを止める。
 * 凍結前の Gemini プロンプトが `Be careful not to lose balance between the body and face`
 * と書いていた懸念が、ローカルでもそのまま出た。拡散モデルにその手の指示は効かないので
 * ネガティブで殴るのが一番効いた。
 */
const CHIBI_NEGATIVE = "chibi, deformed, sd character, child, big head";

/**
 * 寝具を画面から追い出す。**正のタグを落とすだけでは足りない。**
 * 材料がおやすみポスト本文である以上、`indoors, night` だけでもベッドのある部屋へ寄る。
 *
 * `closed eyes` はここへ入れない。botたんの署名である `jitome, half-closed eyes` と
 * 綱引きになり、目つきごと変わる。閉じた目は正のタグから落とすだけにとどめる
 * （`SLEEP_PATTERN`）。
 */
const SLEEP_NEGATIVE =
  "sleeping, bed, on bed, pillow, blanket, futon, pajamas, nightgown, zzz";

export type ImageStyle = "suibari" | "anime";

type StyleSpec = {
  /** プロンプトの先頭に置く合図の語。後ろに置くとベースモデルの絵柄に負ける。 */
  leading?: string;
  /** 末尾に置く品質タグ。 */
  quality: string;
  negative: string;
  /**
   * この画風に不可欠な LoRA（サイドカーの models/loras/ にあるファイル名）。
   * **画風と LoRA は不可分**なので、env ではなくここに置く。合図の語だけ投げて
   * LoRA を当て忘れると、画風の出ない中途半端な絵が黙って出てくる。
   */
  loras?: Array<[string, number]>;
};

const STYLES: Record<ImageStyle, StyleSpec> = {
  /**
   * すいばりさんの画風（本人の絵43枚で学習した LoRA）。bot-tan-imagegen の
   * fixtures/promptConfig.json の styles.suibari と同じ。weight 0.5 は calendar の壁紙で
   * 0〜0.7 を比べて本人が選んだ値（0.6 以上はポーズや服が崩れ始める）。
   *
   * 2026-10-28 まではクレヨンの日記風（crayon-diary）が既定だったが、使わないと決めて外した。
   */
  suibari: {
    leading: "suibari style",
    quality: "masterpiece, high score, great score",
    negative: `${BASE_NEGATIVE}, low score, bad score, average score, ${CHIBI_NEGATIVE}, ${SLEEP_NEGATIVE}`,
    loras: [["suibari-style-v1.safetensors", 0.5]],
  },
  /** 通常のアニメ塗り。切り戻し用に残してある。 */
  anime: {
    quality: "masterpiece, high score, great score, absurdres",
    negative: `${BASE_NEGATIVE}, low score, bad score, average score, ${CHIBI_NEGATIVE}, ${SLEEP_NEGATIVE}`,
  },
};

/**
 * 既存キャラを描くときだけ足すネガティブ。キャラタグは学習元の絵の傾向ごと呼び出すので、
 * 島風なら `safe` を入れていても腰の下着が描かれた（2026-09-16、同一シードで確認）。
 * botたんの絵は PoC で詰めたネガティブのまま変えない。
 */
const CHARACTER_NEGATIVE = "nsfw, explicit, panties, underwear, navel, midriff, cleavage, highleg";

/** 屋外は背景タグを足さないと空や単色へ逃げる。 */
const SCENERY_TAGS = "scenery, detailed background";

// ---------------------------------------------------------------------------
// LLM が起こすシーン
// ---------------------------------------------------------------------------

export type ImageScenePlan = {
  pose: string[];
  expression: string[];
  action: string[];
  setting: string[];
  objects: string[];
  /** 列挙。自由文にさせない（外見記述の混入と、領域割りの破綻を防ぐ）。 */
  companions: ImageCompanion[];
  framing: "upper-body" | "full-body";
  outdoor: boolean;
  /**
   * 既存作品のキャラクター（お絵描きだけ）。名前は投稿の原文のままで、タグへの解決は
   * characterLookup.ts が Danbooru で行う。LLM にタグを書かせると知らないキャラほど嘘になる。
   */
  characters: CharacterRequest[];
  /** botたんを絵に入れるか。おやすみの絵は常に true。キャラが解決できなければ buildImagePrompt が戻す。 */
  botTan: boolean;
  /** 服を選ぶ手がかり（botOutfit.ts）。服のタグそのものは LLM に書かせない。 */
  cues?: SceneCues;
  /** MOSS-Image 用の英文（planImageScene の prose: true のときだけ）。 */
  prose?: ImageSceneProse;
};

/**
 * MOSS-Image に渡す英文。MOSS のテキストエンコーダは Qwen3.5 で、booru タグより文を読む。
 * 小物は場面の文に埋めると LoRA で消えやすいので、1つずつ独立した文にさせる
 * （bot-tan-imagegen の RESULTS.md「小物を独立した一文にする」で 2/8 → 8/8）。
 */
export type ImageSceneProse = {
  sentence: string;
  props: string[];
  background: string;
  /** 依頼文が絵の中に書いてほしいと頼んだ言葉。頼まれていなければ空。使うかは呼び出し側が決める。 */
  text: string;
};

/** 1回の絵に描く既存キャラの上限。MAX_FIGURES を超えるぶんは描けない。 */
const MAX_CHARACTER_REQUESTS = 2;

/** botたんたち自身を既存キャラとして引かせない。Danbooru には同名の別人が居る。 */
const OWN_CHARACTER_PATTERN = /bot\s*-?\s*たん|bot-?tan|botたん|ラテ|latte|ことみ|kotomi|モルフォ|morpho/i;

const SCENE_SCHEMA = {
  type: "object",
  properties: {
    pose: { type: "array", items: { type: "string" } },
    expression: { type: "array", items: { type: "string" } },
    action: { type: "array", items: { type: "string" } },
    setting: { type: "array", items: { type: "string" } },
    objects: { type: "array", items: { type: "string" } },
    companions: {
      type: "array",
      items: { type: "string", enum: ["morpho", "latte-chan", "kotomi-chan"] },
    },
    framing: { type: "string", enum: ["upper-body", "full-body"] },
    outdoor: { type: "boolean" },
    // 服を選ぶ手がかり（botOutfit.ts）。服のタグそのものは書かせない。
    place: { type: "string", enum: ["school", "home", "outing"] },
    swimming: { type: "boolean" },
    bathing: { type: "boolean" },
    clothing: { type: "string", enum: ["not stated", "school uniform", "casual clothes", "pajamas"] },
  },
  required: [
    "pose", "expression", "action", "setting", "objects", "companions", "framing", "outdoor",
    "place", "swimming", "bathing", "clothing",
  ],
};

/** お絵描き用。既存キャラの名前と、botたんを入れるかを足す。 */
const PICTURE_SCENE_SCHEMA = {
  ...SCENE_SCHEMA,
  properties: {
    ...SCENE_SCHEMA.properties,
    characters: {
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, series: { type: "string" } },
        required: ["name", "series"],
      },
    },
    bot_tan: { type: "boolean" },
  },
  required: [...SCENE_SCHEMA.required, "characters", "bot_tan"],
};

/** おやすみの絵とお絵描きで共通の規則。外見・名前を書かせないのはどちらでも同じ。 */
const SCENE_RULES = `Rules:
* In pose, expression, action, setting and objects, output ONLY lowercase Danbooru tags, 1-3 words each.
* NEVER describe the character's appearance (hair color, hair length, eyebrows, eye shape, clothing, accessories). Those are fixed elsewhere. Describing them corrupts the character.
* In those tag fields, NEVER output character names, series names, real people, or the tags "text", "watermark", "signature".
* pose: body posture. e.g. lying down, on back, sitting, kneeling, arms up, leaning forward
* expression: face only. e.g. smile, open mouth, blush, closed eyes, surprised
* action: what she is doing. e.g. watching television, holding cup, running, reading book
* setting: place, time of day, weather. e.g. indoors, bedroom, night, on floor, outdoors, park, sunset, rain
* objects: props visible in the scene. e.g. television, mug, bento, notebook, umbrella
* companions: "morpho" only if a white Samoyed dog is present, "latte-chan" only if the pink-haired cat-eared maid friend is present, "kotomi-chan" only if the orange-haired short-haired classmate is present. Empty otherwise.
* framing: "full-body" if the whole body and the place matter, "upper-body" for a close moment.
* outdoor: true only if the scene is outside.
* place: where she is. "school" (classroom, school library, schoolyard, club room), "home" (her room, kitchen, bath at home), or "outing" (anywhere else). In a dream, the place in the dream.
* swimming: true only if she is swimming or playing in the water at the sea, a beach or a pool (海水浴, プール, 泳ぐ). Walking on a beach is false.
* bathing: true only if she is in the bath right now: soaking in a bathtub, a hot spring or a public bath, or taking a shower (お風呂に入る, 湯船, 温泉, 銭湯, シャワー). After the bath (お風呂上がり) is false.
* clothing: "school uniform", "casual clothes" or "pajamas" only if the text clearly says what she is wearing or changing into (制服, 私服, パジャマ). If she has just taken a bath (お風呂上がり, お風呂に入った), she is in "pajamas". Otherwise "not stated". Never put clothing in the tag fields.
* Prefer 2-5 tags per field. Use an empty array if nothing applies.
* Posture tags matter most: if she is on the floor, say so.
* Nobody else is drawn except the listed companions and characters. When she comforts, thanks or talks to the reader or someone not in the picture, draw her alone facing the viewer (looking at viewer, reaching out, smile). When she is alone in the picture, NEVER output tags that need another person, such as next to, side by side, together, hand on shoulder, patting head or sharing.`;

const SCENE_SYSTEM = `You turn a Japanese description of an anime character's day into Danbooru-style English tags for an anime image generator.

${SCENE_RULES}
* The text is a bedtime greeting written at the end of the day. Going to bed, falling asleep and the greeting itself are NEVER the subject. Draw a moment from the day it recalls.
* When the text tells a dream, draw what happens INSIDE the dream as a real scene: she is awake and doing it, eyes open. Do not draw her sleeping while she dreams it.
* NEVER output these tags, whatever the text says: sleeping, asleep, sleepy, closed eyes, bed, bedroom, pillow, blanket, futon, pajamas, zzz.
* Pick the single most vivid moment. Do not try to describe the whole day.`;

/**
 * お絵描き（Bluesky のリクエスト / Nagi の贈り物）用。材料は「描いてほしい絵」の短い記述。
 *
 * **既存作品のキャラを頼まれたら、そのキャラを描く。** 以前は botたんを必ず入れていたので、
 * 「艦これの島風描いて」でも botたんだけの絵が返っていた。名前は characters に原文のまま
 * 出させ、タグへの解決は characterLookup.ts に任せる。
 *
 * キャラの指名が無い絵（猫、ケーキ、海）は従来どおり botたんを入れる。プロンプトの組み立て
 * （buildImagePrompt）は人物のいる絵を前提に調整してあり、人物なしの絵は PoC で試していない。
 *
 * **語り手の一人称はキャラ名ではない。** 占いの絵の題材はペルソナのまま「わたしが〜」と
 * 書かれることがあり、それを characters に出すと Danbooru の別名「わたし」から
 * 『人類は衰退しました』の主人公に解決されていた。一方で作品名を添えてその「わたし」を
 * 頼まれることもあるので、コードで語を弾かず、作品名が書かれているときだけ拾わせる。
 *
 * おやすみの規則（就寝は主題ではない、夢の中を描く）はここへ入れない。材料が就寝のあいさつ
 * ではないので、入れると関係のない制約でシーンが歪む。寝具のタグは normalizeScenePlan が
 * どちらでも落とす。
 */
const PICTURE_SCENE_SYSTEM = `You turn a short Japanese description of a picture into Danbooru-style English tags for an anime image generator.

${SCENE_RULES}
* characters: characters from existing anime, manga, games, VTubers or other works that the description asks to draw (e.g. a KanColle ship girl, Hatsune Miku). At most ${MAX_CHARACTER_REQUESTS}.
  - name: the character's name exactly as written in the description, in its original language. Do not translate or romanize it.
  - series: the work's name as written in the description. If it is not written but you are sure which work it is, write the work's common Japanese name. Otherwise an empty string.
  - NEVER list bot-tan (botたん), latte-chan, kotomi-chan or morpho here, and never generic words like "girl", "cat" or "ship girl".
  - A first-person or second-person pronoun (わたし, 私, あたし, ぼく, 僕, 俺, うち, 自分, あなた, きみ) used by the writer is NOT a character name. It means bot-tan. List it only when the description ties it to a work: for 「人類は衰退しましたのわたし」, name is わたし and series is 人類は衰退しました.
* bot_tan: whether bot-tan, our own anime girl, appears in the picture. true when the description asks for bot-tan, or when characters is empty. false when the picture is about the listed characters only.
* In the tag fields, "she" means the characters in the picture. Describe what they are doing, never how they look.
* When the description only names a character, invent one simple, cheerful moment for her and fill pose, expression, action and setting anyway (e.g. standing, smile, waving, outdoors, park). The tag fields must not be empty.
* When characters is empty, bot-tan always appears. When the description is about an animal, food, a place or an object, draw her together with it: holding it, eating it, playing with it, or standing in that place.
* Put the described animals and objects in objects, and what she does with them in action, so that they are clearly visible.
* Draw what the description asks for. Do not add a bedtime scene or a greeting.
* NEVER output sexual, nude, gore or violent tags, whatever the text says.
* Pick one clear moment.`;

/** MOSS-Image 用に、同じ呼び出しで英文も書かせる。タグは描くかどうかの判定と SDXL の切り戻しに残す。 */
const PROSE_RULES = `
Also write English prose for a second image generator that reads sentences:
* sentence: ONE English sentence about what is happening in the picture and where. Use the same moment as the tags. Refer to our own girl as "Bot-tan", and mention Latte-chan, Kotomi-chan or Morpho by name only if they are listed in companions. Never describe hair, eyes or clothing. Same safety rules as the tags.
* Show joy by her face and pose ("smiles brightly with both fists raised"), not by sound: never use cheers, shouts, yells or exclaims. Those words make the image generator draw manga-style shouting text.
* props: each visible object from objects as its OWN short sentence that says where it is, e.g. "On the desk in front of her is an open bento box with a golden omelette." At most 3. Clothing is not a prop.
* background: ONE short sentence about the background, e.g. "A sunny park with grass and trees in the background."
* text: the exact words the description asks to be written in the picture (on a sign, a letter, a cake and so on), copied as written. An empty string unless the description explicitly asks for written words. Never invent words.
* When text is not empty, write it in double quotes in the ONE prop that carries it, e.g. "She holds up a sign that clearly reads \"おはよう\"." That prop is the only place with writing. Never write any other quoted words, titles, names or labels anywhere, not even in single quotes.
* Do not mention things that usually carry writing (menus, menu boards, posters, signs, books, notebooks, book covers or spines, screens, monitors, televisions, phones, game screens, trading cards, newspapers, labels, packages) unless the description itself is about that thing. The text above does NOT allow them: only its one carrier may have writing. Choose other props and backgrounds instead: a cafe can show cups, plants and wooden shelves; watching a show or playing a game can be shown by her reaction and a controller, without the screen.`;

const PROSE_PROPERTIES = {
  sentence: { type: "string" },
  props: { type: "array", items: { type: "string" } },
  background: { type: "string" },
  text: { type: "string" },
};

function withProse<T extends { properties: object; required: string[] }>(schema: T): T {
  return {
    ...schema,
    properties: { ...schema.properties, ...PROSE_PROPERTIES },
    required: [...schema.required, ...Object.keys(PROSE_PROPERTIES)],
  };
}

export type ImageScenePurpose = "good-night" | "picture";

/** テスト用に出してある。どの材料にどの指示を当てるかを1箇所で決める。 */
export function sceneSystemFor(purpose: ImageScenePurpose): string {
  return purpose === "picture" ? PICTURE_SCENE_SYSTEM : SCENE_SYSTEM;
}

const FORBIDDEN = new Set(["text", "watermark", "signature", "username"]);

/**
 * 描いてはいけないタグ。お絵描きは材料がユーザーの投稿なので、依頼判定（judgeDrawing.ts）を
 * すり抜けた指示がここまで来うる。指示だけに任せず、タグの段でも落とす。
 */
const UNSAFE_PATTERN =
  /\b(nsfw|nude|nudity|naked|nipples?|underwear|panties|lingerie|sex|blood|gore|guro|corpse|wound|injury)\b/;

/**
 * 就寝そのものへ引き戻すタグ。**指示だけに任せず、ここで必ず落とす。**
 *
 * 材料になるのは「これから寝る」という枠で書かれたおやすみポスト本文なので、
 * `SCENE_SYSTEM` でいくら禁じても寝具や閉じた目が繰り返し出てくる。2026-09-09 の
 * 本文で planImageScene を3回回したところ、3回とも `closed eyes` + `bedroom` が
 * 付いた（拾った場面は「机の掃除」だったのに、絵は寝ているところになる）。
 *
 * **`night` は落とさない。** 夜そのものは寝ている絵にはならず、落とすと夜の場面
 * （花火、夜ふかし）まで昼に化ける。落とすのは「画面にベッドと閉じた目が入る」タグだけ。
 * `bedroom` は booru では画面にベッドが入る意味なので落とす（`indoors` / `room` は残る）。
 *
 * 落とした結果タグが薄くなった日は `MIN_SCENE_TAGS` に引っかかって描かない。
 * 寝ている絵を出すより、その日は絵なしのほうがよい。
 */
const SLEEP_PATTERN =
  /\b(sleep|asleep|slumber|doze|dozing|nap|bed|pillow|blanket|duvet|quilt|futon|pajama|pyjama|nightgown|nightcap|nightwear|sleepwear|zzz|dreaming|closed eyes|eyes closed)/;

/**
 * 2人目がいる前提のタグ。**1人の絵（`1girl, solo`）でだけ落とす。**
 *
 * Nagi の慰めや感想の場面で gemma が `side by side` / `sitting next to` / `sharing emotion` を
 * 付けると、SDXL は `solo` より優先して2人目を描く。外見タグは botたんの分しか無いので、
 * 2人目も botたんの顔になる（分身）。2026-09-26 8:48 の Nagi 投稿がこれで、同じプロンプトを
 * シード4本で回すと4枚とも分身し、このタグを落とすと4枚とも1人になった（9/24 の
 * `side by side, standing together` も同じ）。
 *
 * **鏡も落とす。** `looking at mirror` を4シード回すと4枚とも2人に見えた（隣に並ぶか、
 * 鏡像が2人目として描かれる）。`hugging` / `cuddling` / `leaning on` は相手の書かれていない
 * 単独のときだけ落とし、`hugging plushie` や `leaning on pet` は残す。
 * `talking` / `chatting` は残す（4シードとも相手は描かれず1人だった）。
 *
 * 2人の絵では `facing each other` などが正しいので、ここではなく buildImagePrompt で
 * 人数が決まってから当てる。`hands together`（自分の手を合わせる）は1人の姿勢なので残す。
 */
const OTHER_PERSON_PATTERN =
  /\b(next to|side by side|(?<!hands |palms )together|each other|hand on shoulder|patting head|head ?pat|stroking (back|hair|head|cheek)|comforting|holding hands|hand holding|audience|crowd|couple|group|sharing|friends?|offering|mirror|reflection)\b|^(hugging|hug|cuddling|leaning on)$/;

/**
 * 1人の絵のネガティブに足す。上の正タグの除去と二重にする（gemma が新しい言い回しで
 * 2人目を呼んだときの保険）。
 */
const SOLO_NEGATIVE = "multiple girls, 2girls, multiple views, twins, clone";

/**
 * 日本語の情景文からシーンのタグを起こす。
 *
 * 常駐している gemma を使う（`ollamaChat` は `think: false` を送るので、思考モデルでも
 * content が空にならない）。temperature を低くするのは、同じ文から毎回違うタグが出ると
 * 絵の当たり外れが情景ではなく変換のブレに支配されるため。0 にはしない。
 */
export async function planImageScene(
  sourceText: string,
  purpose: ImageScenePurpose = "good-night",
  options: { prose?: boolean } = {},
): Promise<ImageScenePlan | null> {
  const schema = purpose === "picture" ? PICTURE_SCENE_SCHEMA : SCENE_SCHEMA;
  const raw = await ollamaChat(
    "BSKY_IMAGE_PROMPT",
    [
      { role: "system", content: sceneSystemFor(purpose) + (options.prose ? PROSE_RULES : "") },
      { role: "user", content: sourceText },
    ],
    {
      // 英文を書かせる分だけ出力が伸びる
      maxTokens: options.prose ? 900 : 500,
      temperature: 0.2,
      timeoutMs: 120_000,
      format: options.prose ? withProse(schema) : schema,
    },
  );
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn("[WARN][IMGGEN] シーン変換の JSON が壊れていた:", raw.slice(0, 200));
    return null;
  }
  return normalizeScenePlan(parsed);
}

/**
 * LLM が返した JSON をシーン計画にする。**検査はここに集約する。**
 *
 * planImageScene から切り出してあるのは、Ollama を起こさずにこの層だけをテストするため。
 * 落としたタグは黙って消さずに1行残す（どの規則が効いたのかは本番ログでしか分からない）。
 */
export function normalizeScenePlan(parsed: unknown): ImageScenePlan {
  const value = (parsed ?? {}) as Partial<ImageScenePlan>;
  const dropped: string[] = [];
  const list = (input: unknown): string[] =>
    Array.isArray(input)
      ? input
          .filter((tag): tag is string => typeof tag === "string")
          .map((tag) => tag.trim().toLowerCase())
          .filter((tag) => tag.length > 0)
          .filter((tag) => {
            if (
              !FORBIDDEN.has(tag) &&
              !SLEEP_PATTERN.test(tag) &&
              !UNSAFE_PATTERN.test(tag) &&
              !CLOTHING_TAG_PATTERN.test(tag)
            ) {
              return true;
            }
            dropped.push(tag);
            return false;
          })
      : [];

  const plan: ImageScenePlan = {
    pose: list(value.pose),
    expression: list(value.expression),
    action: list(value.action),
    setting: list(value.setting),
    objects: list(value.objects),
    companions: list(value.companions).filter((name): name is ImageCompanion =>
      COMPANION_NAMES.has(name),
    ),
    framing: value.framing === "upper-body" ? "upper-body" : "full-body",
    outdoor: value.outdoor === true,
    characters: characterRequests((value as { characters?: unknown }).characters),
    botTan: true,
    cues: parseSceneCues(value as Record<string, unknown>),
    ...("sentence" in (value as object) ? { prose: sceneProse(value as Record<string, unknown>, dropped) } : {}),
  };
  // 明示的に false と言われ、しかも描くキャラがいるときだけ botたんを外す。
  if ((value as { bot_tan?: unknown }).bot_tan === false && plan.characters.length > 0) {
    plan.botTan = false;
  }
  if (dropped.length > 0) {
    console.warn("[WARN][IMGGEN] 使えないタグを落とした:", dropped.join(", "));
  }
  return plan;
}

/**
 * 平日の二度寝（#297）の場面。本文は自宅の寝起きや夢の中を書いていることがあり、そのまま描くと
 * 「制服でベッドにいる絵」になる。**姿勢・場所・小物はここで教室に差し替え**、本文からは表情と、
 * 同級生のことみちゃんだけを残す（ラテちゃんとモルフォは学校に来ない）。
 * SDXL のネガティブには sleeping があるので、寝ている姿は姿勢のタグで書く。
 */
export function schoolNapScene(plan: ImageScenePlan, status: string | undefined): ImageScenePlan {
  const asleep = status === "Sleep";
  return {
    ...plan,
    pose: asleep ? ["sitting", "leaning forward", "head on desk", "folded arms"] : ["sitting", "rubbing eyes"],
    expression: asleep ? ["peaceful"] : plan.expression,
    action: asleep ? ["resting"] : ["waking up", "yawning"],
    setting: ["indoors", "classroom", "day"],
    objects: ["school desk", "school chair"],
    companions: plan.companions.filter((name) => name === "kotomi-chan"),
    framing: "upper-body",
    outdoor: false,
    characters: [],
    botTan: true,
    cues: { place: "school", swimming: false, bathing: false, stated: "" },
    ...(plan.prose
      ? {
          prose: {
            sentence: asleep
              ? "Bot-tan is napping at her classroom desk with her eyes closed, slumped forward with her cheek on her folded arms."
              : "Bot-tan has just woken up from a nap at her classroom desk, sitting up and rubbing one eye with her hand.",
            props: ["In front of her is a wooden school desk."],
            background: "A bright classroom with rows of desks and large windows in the background.",
            text: "",
          },
        }
      : {}),
  };
}

/** 英文の小物の上限。多いと場面の文より小物が主役になる。 */
const MAX_PROSE_PROPS = 3;

/**
 * 英文を整える。**タグと同じ禁止を文にも当てる。** 寝具・閉じた目・危ない語を含む文は丸ごと落とす
 * （文の一部だけ消すと意味が崩れる）。場面の文が落ちたら、buildMossImagePrompt がタグ列から言い直す。
 */
function sceneProse(value: Record<string, unknown>, dropped: string[]): ImageSceneProse {
  const clean = (input: unknown): string => {
    const text = typeof input === "string" ? input.replace(/\s+/g, " ").trim() : "";
    if (!text) return "";
    const lower = text.toLowerCase();
    if (SLEEP_PATTERN.test(lower) || UNSAFE_PATTERN.test(lower)) {
      dropped.push(`「${text}」`);
      return "";
    }
    return /[.!?]$/.test(text) ? text : `${text}.`;
  };
  const props = Array.isArray(value.props) ? value.props.map(clean).filter(Boolean) : [];
  const text = typeof value.text === "string" ? writableWords(value.text) : "";
  return {
    sentence: clean(value.sentence),
    props: props.slice(0, MAX_PROSE_PROPS),
    background: clean(value.background),
    text: text && !UNSAFE_PATTERN.test(text.toLowerCase()) ? text : "",
  };
}

/** 絵に書かせる言葉の上限。長いと MOSS でも崩れる。 */
const MAX_WRITING_LENGTH = 20;

/**
 * 絵に書かせる言葉を整える。引用符・改行・絵文字は外す（プロンプトの引用符が壊れる、
 * 絵文字は描けない）。長すぎるものは書かせない（途中で切ると意味が変わる）。
 */
export function writableWords(input: string): string {
  const words = input
    .replace(/["“”「」『』]/g, "")
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return words.length > MAX_WRITING_LENGTH ? "" : words;
}

/** 既存キャラの指名を検査する。名前は Danbooru へ送るだけで、プロンプトには入らない。 */
function characterRequests(input: unknown): CharacterRequest[] {
  if (!Array.isArray(input)) return [];
  const out: CharacterRequest[] = [];
  for (const item of input) {
    const name = typeof item?.name === "string" ? item.name.replace(/\s+/g, " ").trim() : "";
    const series = typeof item?.series === "string" ? item.series.replace(/\s+/g, " ").trim() : "";
    if (!name || name.length > 40 || OWN_CHARACTER_PATTERN.test(name)) continue;
    if (out.some((other) => other.name === name)) continue;
    out.push({ name, series: series.slice(0, 40) });
  }
  return out.slice(0, MAX_CHARACTER_REQUESTS);
}

// ---------------------------------------------------------------------------
// プロンプト組み立て
// ---------------------------------------------------------------------------

export type ImageRegion = { prompt: string; x0: number; x1: number };

export type BuiltImagePrompt = {
  prompt: string;
  negativePrompt: string;
  /** 2キャラのときだけ入る。サイドカーが領域ごとに UNet を回す。 */
  regions: ImageRegion[];
  width: number;
  height: number;
  loras: Array<[string, number]>;
  /** MOSS-Image で描くときだけ入る（buildMossImagePrompt）。 */
  engine?: "moss";
  checkpoint?: string;
};

/** シーンのタグを1本に並べる。順序は設定 → 姿勢 → 表情 → 行為 → 小物。 */
function sceneTags(plan: ImageScenePlan): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of [...plan.pose, ...plan.expression, ...plan.action, ...plan.setting, ...plan.objects]) {
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out.join(", ");
}

/** シーンが薄すぎるときは描かせない。空のまま投げると同じ絵が量産される。 */
const MIN_SCENE_TAGS = 4;

/** 名前だけで頼まれた既存キャラの場面。PoC の検証画像（島風）と同じ組み合わせ。 */
const CHARACTER_PORTRAIT_SCENE = "standing, smile, waving, looking at viewer, outdoors, blue sky";

/**
 * 1枚に描く人物（領域を割る単位）の上限。
 *
 * 予定表（dailyPlan.ts）は「ことみちゃん・ラテちゃん・モルフォ」の3人同伴の日を作るが、
 * 1場面に女の子3人が写る必然性は低い。左右2分割の領域を3分割すると 1216x832 では1人ぶんの
 * 幅が足りずキャラが崩れ、UNet の呼び出しも増えて生成時間が伸びる。
 */
const MAX_FIGURES = 2;

/** 領域1つぶんの人物。count は人数タグの集計にも使う。 */
type Figure = { label: string; count: "1girl" | "1boy"; tags: string };

const ownFigure = (name: keyof typeof CHARACTERS, outfit?: string): Figure => {
  const character = CHARACTERS[name];
  return {
    label: name,
    count: "1girl",
    tags: [character.core, outfit || character.outfit, character.accessory].join(", "),
  };
};

/**
 * 既存キャラはキャラタグ → 作品タグ → 外見の順。Animagine XL 4.0 のモデルカードが
 * 推奨する並び（`1girl, 名前, 作品, ...`）に合わせてある。
 */
const characterFigure = (character: ResolvedCharacter): Figure => ({
  label: character.tag,
  count: character.countTag,
  tags: [character.tag, ...(character.series ? [character.series] : []), ...character.appearance].join(", "),
});

/** 「1girl, solo」「2girls」「1girl, 1boy」。 */
function countTags(figures: Figure[]): string {
  if (figures.length === 1) return `${figures[0].count}, solo`;
  const girls = figures.filter((figure) => figure.count === "1girl").length;
  const boys = figures.length - girls;
  return [
    ...(girls ? [girls === 1 ? "1girl" : `${girls}girls`] : []),
    ...(boys ? [boys === 1 ? "1boy" : `${boys}boys`] : []),
  ].join(", ");
}

/**
 * 絵に描く人物を決める。人物は MAX_FIGURES 人まで。溢れたぶんは後ろから捨てる。
 * 同伴者の順序は LLM が返したまま（先に挙げたほうがその場面で目立っていたはず）。
 * キャラを1人も解決できなければ、頼まれた名前が何であれ botたんの絵に戻す。
 */
function selectFigures(plan: ImageScenePlan, characters: ResolvedCharacter[], outfitTags?: string): Figure[] {
  const companionGirls = plan.companions.filter((name): name is (typeof GIRL_COMPANIONS)[number] =>
    (GIRL_COMPANIONS as readonly string[]).includes(name),
  );
  const withBotTan = plan.botTan || characters.length === 0;
  const requested: Figure[] = [
    ...characters.map(characterFigure),
    ...(withBotTan ? [ownFigure("bot-tan", outfitTags)] : []),
    ...companionGirls.map((name) => ownFigure(name)),
  ];
  const figures = requested.slice(0, MAX_FIGURES);
  if (figures.length < requested.length) {
    console.warn(
      `[WARN][IMGGEN] 人物は${MAX_FIGURES}人までなので絞った:`,
      requested.map((figure) => figure.label).join(", "),
      "->",
      figures.map((figure) => figure.label).join(", "),
    );
  }
  return figures;
}

/**
 * シーンのタグ列。1人の絵では2人目を呼ぶタグを落とす。薄すぎて描けないときは null。
 */
function drawableScene(plan: ImageScenePlan, solo: boolean, hasCharacters: boolean): string | null {
  let scene = sceneTags(plan);
  if (solo) {
    const others = scene.split(", ").filter((tag) => OTHER_PERSON_PATTERN.test(tag));
    if (others.length > 0) {
      console.warn("[WARN][IMGGEN] 1人の絵なので2人目を呼ぶタグを落とした:", others.join(", "));
      scene = scene
        .split(", ")
        .filter((tag) => !OTHER_PERSON_PATTERN.test(tag))
        .join(", ");
    }
  }
  const thin = scene.split(",").filter((tag) => tag.trim()).length < MIN_SCENE_TAGS;
  if (thin && hasCharacters) {
    // 「艦これの島風」「初音ミク」のように名前だけの依頼では、gemma が characters だけ埋めて
    // タグ欄を空で返す（2026-09-16 に4件中3件）。キャラが違えば絵も違うので、
    // MIN_SCENE_TAGS が防ぎたい「毎回同じ絵」にはならない。立ち絵で描く。
    console.warn("[WARN][IMGGEN] シーンが薄いので既存キャラの立ち絵にする:", scene);
    return [scene, CHARACTER_PORTRAIT_SCENE].filter(Boolean).join(", ");
  }
  if (thin) {
    console.warn("[WARN][IMGGEN] シーンのタグが少なすぎるので描かない:", scene);
    return null;
  }
  return scene;
}

/**
 * シーン計画を実際のプロンプトにする。
 *
 * 2人（botたん + ラテちゃん、既存キャラ2人など）のときは **領域プロンプト** を組む。
 * 1本のプロンプトに2キャラを詰めると属性が混ざり、ラテちゃんの猫耳とメイド服が
 * botたんにも生える。BREAK でチャンクを分けても、属性を減らしても、重み付けしても
 * 解消しなかった。別プロンプトで予測させて空間で混ぜる方式で初めて分離できた
 * （2シード×2画風で確認）。
 *
 * 2キャラは横長にする。縦長のまま左右に並べると窮屈になる。
 *
 * @param characters planImageScene の characters を characterLookup.ts で解決したもの。
 *                   先頭が頼まれた主役なので、botたんより前に並べる。空なら botたんを描く。
 * @param options.outfit botたんの服（botOutfit.ts の botOutfitSpec）。省くと制服。
 */
export function buildImagePrompt(
  plan: ImageScenePlan,
  style: ImageStyle,
  characters: ResolvedCharacter[] = [],
  options: { outfit?: { tags: string; negative: string } } = {},
): BuiltImagePrompt | null {
  const figures = selectFigures(plan, characters, options.outfit?.tags);
  const solo = figures.length === 1;
  const scene = drawableScene(plan, solo, characters.length > 0);
  if (scene === null) return null;

  const spec = STYLES[style];
  const count = countTags(figures);

  const tail = [
    "safe",
    scene,
    ...(plan.outdoor ? [SCENERY_TAGS] : []),
    plan.framing === "upper-body" ? "upper body" : "full body",
    spec.quality,
  ];
  // 姿勢はシーン側が決める。standing のような姿勢語を構図タグに混ぜると、
  // 「床から立てない」が「立っている」に化ける。

  const leading = spec.leading ? [spec.leading] : [];
  const morpho = plan.companions.includes("morpho") ? [MORPHO_TAGS] : [];

  // 領域を割るときは全体プロンプトへ外見タグを入れない（入れると領域の意味が消える）。
  const splitRegions = !solo;

  const prompt = [...leading, count, ...(splitRegions ? [] : [figures[0].tags]), ...morpho, ...tail]
    .filter(Boolean)
    .join(", ");

  const regions: ImageRegion[] = [];
  if (splitRegions) {
    const spans: Array<[number, number]> = [
      [0.0, 0.55],
      [0.45, 1.0],
    ];
    // 領域には全体の人数タグ（2girls）を入れない。入れると「1girl, botたんの外見, …, 2girls」
    // になり、半分の領域の中で2人を描けと言うことになる。
    const shared = [...leading, ...morpho, ...tail].filter(Boolean).join(", ");
    figures.forEach((figure, index) => {
      regions.push({
        prompt: `${figure.count}, ${figure.tags}, ${shared}`,
        x0: spans[index][0],
        x1: spans[index][1],
      });
    });
  }

  const drawsCharacter = figures.some((figure) => !(figure.label in CHARACTERS));
  // パジャマを着せる絵では、画風の寝具ネガティブにある pajamas を外す（綱引きになる）。
  const wearsPajamas = /\bpajamas\b/.test(options.outfit?.tags ?? "");
  const styleNegative = wearsPajamas
    ? spec.negative.split(", ").filter((tag) => tag !== "pajamas").join(", ")
    : spec.negative;
  // 服のネガティブは botたん1人の絵でだけ足す（2人の絵では仲間の服まで消える）。
  const soloBotTan = solo && figures[0].label === "bot-tan";
  const outfitNegative = soloBotTan && options.outfit?.negative ? [options.outfit.negative] : [];
  const negativePrompt = [
    styleNegative,
    ...(drawsCharacter ? [CHARACTER_NEGATIVE] : []),
    ...(solo ? [SOLO_NEGATIVE] : []),
    ...outfitNegative,
    ...(soloBotTan ? [BOT_TAN_WING_NEGATIVE] : []),
  ].join(", ");
  return {
    prompt,
    negativePrompt,
    regions,
    // Animagine XL 4.0 のモデルカード記載の推奨解像度。
    width: splitRegions ? 1216 : 832,
    height: splitRegions ? 832 : 1216,
    loras: spec.loras ?? [],
  };
}

// ---------------------------------------------------------------------------
// MOSS-Image（IMAGEGEN_ENGINE=moss）
// ---------------------------------------------------------------------------

// キャラと服の自然文（MOSS_BOT_TAN など）は shared-configs の mossCharacters.ts。Nagi の絵文字生成と共有する。

type MossStyle = { checkpoint: string; loras: Array<[string, number]>; trigger: string };

/**
 * 画風。合図の文は LoRA の学習時にキャプションの先頭に置いた文で、プロンプトの先頭に置く。
 * suibari は SFT + suibari LoRA の 6 epoch（LoRA は fixtures/promptConfig.json の moss.styles.suibari と同じ）。
 * 絵の中の文字を書き起こしたキャプションで学び直した v2 は、謎の文字が減らなかったので採らなかった。
 * 合図の文のあとに手書き風の文を足す。鉛筆・色鉛筆の言い方も試したが、ラフなスケッチと平塗りの
 * 言い方がいちばん手描きらしかった（2026-10-28）。
 */
const MOSS_STYLES: Record<ImageStyle, MossStyle> = {
  suibari: {
    checkpoint: "moss_image_sft_int8_convrot.safetensors",
    loras: [["moss-suibari-v1-000006.safetensors", 1.0]],
    trigger: "suibari style. A loose hand-drawn sketch with rough lines and simple flat colors.",
  },
  anime: {
    checkpoint: "moss_image_sft_int8_convrot.safetensors",
    loras: [],
    trigger: "Anime illustration with flat cel shading.",
  },
};

/** MOSS のネガティブは短く保つ（評価では長いネガティブは効かなかった）。 */
const MOSS_NEGATIVE = "nsfw, worst quality, bad anatomy, watermark, jpeg artifact";

/**
 * 文字を書かせない絵に足すネガティブ。
 *
 * 書く言葉が決まっていない文字（本の背表紙、メニュー板）は、MOSS が謎の文字で埋める。
 * 言葉を指定すれば正しく書けるので、書かせるときは引用符で言葉を渡し、それ以外は書かせない
 * （2026-10-28、bot-tan-imagegen で看板 8/8・宛名 5/6 が正しく書け、背表紙とメニューは謎の文字になった）。
 *
 * **「文字はない」と文で書いても効かない。** menu や screen の語に引かれて、かえってそれを描いた
 * （同日、3場面×2シード）。文字の出やすい物はシーン変換の段で書かせない（PROSE_RULES）。
 * ネガティブは少しだけ効いた。
 */
const MOSS_TEXT_NEGATIVE = "text, letters, writing, words, signature";

/**
 * 言葉を書かせる絵に足すネガティブと文。
 *
 * 書かせる絵では MOSS_TEXT_NEGATIVE を外すので、はしゃぐ場面に漫画の叫び文字や吹き出しが出る。
 * 宛名は正しく書けても、宙に謎の文字が並ぶ（2026-11-02、bot-tan-imagegen で「ゲームの大勝利に歓声を
 * 上げる」場面 4/4。`gibberish, illegible text` は効かなかった）。
 *
 * 同じ場面・4シードでの叫び文字: 対策なし 4/4 → このネガティブ 3/4 → ＋最後の文 2/4 →
 * ＋場面の文から cheers をやめる（PROSE_RULES）0/4、宛名は 4/4 正確。いちばん効いたのは
 * 場面の言い方で、ここの2つは補助。
 */
const MOSS_WRITTEN_NEGATIVE = "speech bubble, onomatopoeia, sound effects, floating text, caption, title";
const MOSS_ONLY_WRITING = "There is no other writing anywhere in the picture.";

/**
 * 絵の中に書かせる言葉。
 *  - "requested": 依頼文が頼んだ言葉（plan.prose.text）だけを書く。お絵描きの依頼で使う
 *  - words と sentence: 呼び出し側が決めた言葉を、その文で書かせる（贈り物の手紙の宛名）
 * 省くと何も書かせない。
 */
export type ImageWriting = "requested" | { words: string; sentence: string };

/** `shimakaze (kancolle)` → `Shimakaze`、`kantai collection` → `Kantai Collection`。 */
function titleCase(tag: string): string {
  return tag
    .replace(/\s*\([^)]*\)\s*$/, "")
    .split(" ")
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/** 既存キャラの紹介文。MOSS が知らないキャラでも服まで出るよう、Danbooru の外見タグも添える。 */
function mossCharacter(character: ResolvedCharacter): string {
  const name = titleCase(character.tag);
  const series = character.series ? ` from ${titleCase(character.series)}` : "";
  const looks = character.appearance.length > 0 ? `, with ${character.appearance.join(", ")}` : "";
  return `${name}${series}${looks}`;
}

export type BuiltMossPrompt = BuiltImagePrompt & {
  engine: "moss";
  checkpoint: string;
  /** 絵に書かせた言葉。描けた絵の文字の検査（inspectImage.ts の inspectImageText）が照合に使う。 */
  words?: string;
};

/**
 * シーン計画を MOSS-Image 用の自然文プロンプトにする。
 *
 * 順序は bot-tan-imagegen の評価（scripts/mossEval.py）と同じ:
 * 合図の文 → 場面の文 → 小物の文 → 背景 → 構図 → 人物。
 * キャラを先に長く書くと白背景の立ち絵に引っ張られる。
 *
 * 2人の絵も **領域を割らずに1本の文で書く。** MOSS は分けなくても混ざらなかった
 * （2人の場面 12/12、RESULTS.md「破綻は減るか」）。人物の上限・描かない判定は SDXL と同じ。
 *
 * 場面の文が無いとき（英文を書かせていない、禁止語で落ちた）や、絵に描かない仲間の名前を
 * 含むときは、タグ列から言い直す。名前が残っていると MOSS はその子も描く。
 *
 * @param options.outfit botたんの服の種類と、予定表から起こした私服のタグ（botOutfit.ts）。
 */
export function buildMossImagePrompt(
  plan: ImageScenePlan,
  style: ImageStyle,
  characters: ResolvedCharacter[] = [],
  options: { outfit?: { kind: BotOutfit; casualTags?: string }; writing?: ImageWriting } = {},
): BuiltMossPrompt | null {
  const figures = selectFigures(plan, characters);
  const solo = figures.length === 1;
  const scene = drawableScene(plan, solo, characters.length > 0);
  if (scene === null) return null;

  const labels = new Set(figures.map((figure) => figure.label));
  const morpho = plan.companions.includes("morpho");
  const named: Array<[string, boolean]> = [
    ["Bot-tan", labels.has("bot-tan")],
    ["Latte-chan", labels.has("latte-chan")],
    ["Kotomi-chan", labels.has("kotomi-chan")],
    ["Morpho", morpho],
  ];
  const writing = options.writing;
  const words = writing === "requested" ? (plan.prose?.text ?? "") : (writing?.words ?? "");
  // 書かせる言葉以外の引用は、gemma が勝手に書いた看板やメニューの文字。謎の文字の元になるので落とす。
  // 一重引用符とかぎ括弧の題名も同じ（2026-10-28、本の題名を一重引用符で書いた文が表紙に謎の文字を出した）。
  const quoted = (text: string) => {
    const rest = words ? text.split(`"${words}"`).join("") : text;
    return /["“”‘’「」『』]|(^|[\s(])'[^']+'/.test(rest);
  };

  let sentence = plan.prose?.sentence ?? "";
  if (quoted(sentence)) sentence = "";
  const strays = named.filter(([name, drawn]) => !drawn && sentence.includes(name)).map(([name]) => name);
  if (!sentence || strays.length > 0) {
    if (strays.length > 0) console.warn("[WARN][IMGGEN] 描かない人の名前が文にあるのでタグから言い直す:", strays.join(", "));
    sentence = `${labels.has("bot-tan") ? "Bot-tan" : "A scene"}, ${scene}.`;
  }

  const fullBody = plan.framing !== "upper-body";
  const kind = options.outfit?.kind ?? "uniform";
  const outfit = MOSS_BOT_TAN_OUTFITS[kind];
  const wear = kind === "casual" && options.outfit?.casualTags ? options.outfit.casualTags : outfit.wear;
  const feet = fullBody && outfit.feet ? `, with ${outfit.feet}` : "";

  const pronoun = figures[0].count === "1boy" ? "him" : "her";
  const people = figures.map((figure, index) => {
    const lead = index === 0 ? `The ${figure.count === "1boy" ? "boy" : "girl"} is` : `With ${pronoun} is`;
    if (figure.label === "bot-tan") return `${lead} ${MOSS_BOT_TAN}. Bot-tan wears ${wear}${feet}.`;
    if (figure.label in MOSS_COMPANIONS) {
      return `${lead} ${MOSS_COMPANIONS[figure.label as keyof typeof MOSS_COMPANIONS]}.`;
    }
    const character = characters.find((c) => c.tag === figure.label);
    return `${lead} ${character ? mossCharacter(character) : figure.label}.`;
  });
  if (morpho) people.push(`With ${pronoun} is ${labels.has("bot-tan") ? MOSS_MORPHO : "a big fluffy white Samoyed dog"}.`);

  const props = (plan.prose?.props ?? []).filter((prop) => !quoted(prop));
  const written = [sentence, ...props].some((text) => words && text.includes(`"${words}"`));
  let writingSentence = "";
  if (words && !written) {
    writingSentence =
      typeof writing === "object" ? writing.sentence : `The words "${words}" are clearly written in the picture.`;
  }

  const spec = MOSS_STYLES[style];
  const prompt = [
    spec.trigger,
    sentence,
    ...props,
    writingSentence,
    words ? MOSS_ONLY_WRITING : "",
    quoted(plan.prose?.background ?? "") ? "" : (plan.prose?.background ?? ""),
    fullBody ? "Full-body view." : "Upper-body view.",
    ...people,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    prompt,
    negativePrompt: `${MOSS_NEGATIVE}, ${words ? MOSS_WRITTEN_NEGATIVE : MOSS_TEXT_NEGATIVE}`,
    regions: [],
    width: solo ? 832 : 1216,
    height: solo ? 1216 : 832,
    loras: spec.loras,
    engine: "moss",
    checkpoint: spec.checkpoint,
    ...(words ? { words } : {}),
  };
}

/** テストとデバッグ用。実プロンプトを組み立てずにタグだけ見たいとき。 */
export const IMAGE_PROMPT_INTERNALS = {
  BOT_TAN,
  LATTE_CHAN,
  KOTOMI_CHAN,
  MORPHO_TAGS,
  STYLES,
  SCENERY_TAGS,
};
