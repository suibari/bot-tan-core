import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AI_FEATURE_KEYS, CARE_CLASSIFICATION } from "@bsky-affirmative-bot/shared-configs";

/**
 * 文章を生成するコードの一覧と、つらい話への配慮（careRules.ts / careGuard.ts）が要るかの分類。
 *
 * #365 の事故は、配慮ルールが全肯定モードにだけあり、会話モードに無いことに誰も気づけなかったのが
 * 原因だった。機能キーを使うファイルと Ollama を直に呼ぶファイルを全部拾い、ここに無ければ落とす。
 *
 * **落ちたら、まず「利用者の言葉を受けて、本人に何かを言う経路か」を考えること。**
 * 返事をする経路なら `careTopicRules` と `withCareGuard` を通して GUARDED へ。投稿を材料に本人のことを
 * 書く経路なら `careNarrativeRules` と `withNarrativeCareGuard` を通して NARRATIVE へ。人の言葉を材料に
 * 全員へ向けて書く経路なら `carePublicRules` を使って PUBLIC へ。INTERNAL や
 * OTHER_SPEECH へ入れて済ませないこと。
 *
 * 機能キーごとの要否と理由は shared-configs の `careClassification.ts`。1つのキーを複数の用途で使う
 * ことがあるので、こちらはファイルで見て、両者が食い違わないことも確かめる。
 *
 * 拾えないもの: 既に載っているファイルへ、同じ機能キーで新しい生成関数を足した場合。
 */

/** 利用者の言葉を直接受けて返す。正本のルールとガードを両方通す。 */
const GUARDED: Record<string, string[]> = {
  "packages/bot_brain/src/ai/conversation.ts": ["BSKY_CONVERSATION"],
  "packages/bot_brain/src/ai/generateAffirmativeWord.ts": ["BSKY_AFFIRMATIVE_REPLY"],
  "packages/bot_brain/src/ai/generateQuestionsAnswer.ts": ["BSKY_QUESTIONS_ANSWER"],
  "packages/bot_brain/src/ai/generateWhimsicalReply.ts": ["BSKY_WHIMSICAL_REPLY"],
};

/** 利用者の投稿を材料に、本人のことを書く。語る経路向けの正本とガードを両方通す。 */
const NARRATIVE: Record<string, string[]> = {
  "packages/bot_brain/src/ai/generateAnalyzeResult.ts": ["BSKY_ANALYZE"],
  "packages/bot_brain/src/ai/generateCheerResult.ts": ["BSKY_CHEER_RESULT"],
  "packages/bot_brain/src/ai/generateChronicleMonth.ts": ["NAGI_CHRONICLE_MONTH"],
  "packages/bot_brain/src/ai/generateGoodNight.ts": ["BIORHYTHM_GOOD_NIGHT"],
  "packages/bot_brain/src/ai/generateNagiAnalysis.ts": ["NAGI_ANALYSIS"],
  "packages/bot_brain/src/ai/generateNagiRadioComment.ts": ["COMMON_MOOD_SONG_LOCAL"],
  "packages/bot_brain/src/ai/generateRecommendedSong.ts": ["BSKY_RECOMMENDED_SONG"],
  "packages/bot_brain/src/ai/generateRoomWelcomeMessage.ts": ["BSKY_ROOM_WELCOME"],
  "packages/bot_brain/src/ai/generateZenkatsuComment.ts": ["NAGI_ZENKATSU"],
  "packages/bot_brain/src/ai/homeDigestSummary.ts": ["NAGI_HOME_DIGEST_SUMMARY"],
  "packages/bot_brain/src/ai/moodSong.ts": ["COMMON_MOOD_SONG_LOCAL"],
  "packages/bot_brain/src/ai/generateAnniversary.ts": ["BSKY_ANNIVERSARY"],
  "packages/bot_brain/src/ai/generateOmikuji.ts": ["BSKY_OMIKUJI"],
  "packages/bot_brain/src/ai/generateRecapResult.ts": ["BSKY_RECAP"],
  "packages/bot_brain/src/ai/generateWrappedReview.ts": ["NAGI_WRAPPED_REVIEW"],
};

/**
 * 日記。生成とガードが別のファイルにある（ガードは既存の再試行に乗せるので、再試行の側に置く）。
 * 自前の流れなので withNarrativeCareGuard は通さない。動きは careNarrativeRoutes.test.ts が見る。
 */
const DIARY: Record<string, string[]> = {
  "packages/bot_brain/src/ai/generateUserDiary.ts": ["COMMON_USER_DIARY"],
  "packages/bot_brain/src/ai/generateUserDiaryResilient.ts": [
    "COMMON_DIARY_ATTEMPT_EARLY", "COMMON_DIARY_ATTEMPT_LATE", "COMMON_DIARY_ATTEMPT_MID",
  ],
};

/** 文章は書かないが、つらい話の扱いを自分で決めている。応援してよい投稿かの判定。 */
const CARE_JUDGE: Record<string, string[]> = {
  "packages/bot_brain/src/ai/judgeCheerSubject.ts": ["BSKY_CHEER_SUBJECT"],
};

/** 人の言葉を材料に、botたん自身の話を全員へ向けて書く。全員向けの正本と、語る経路のガードを両方通す。 */
const PUBLIC: Record<string, string[]> = {
  "packages/bot_brain/src/ai/generateWhimsicalPost.ts": ["BIORHYTHM_WHIMSICAL_POST_PLAN", "BIORHYTHM_WHIMSICAL_POST_WRITE"],
};

/**
 * 人が読む文章を書くが、打ち明け話に返す経路ではない（利用者の投稿が入力に無い、センシティブな
 * 投稿を選ばない、独自の配慮の指示がある、など）。
 */
const OTHER_SPEECH: Record<string, string[]> = {
  "apps/biorhythm_server/src/dailyPlan.ts": ["BIORHYTHM_DAILY_PLAN"],
  // 状況文。未読返信は loadUnreadRepliesForPrompt がつらい話を除いてから渡す（biorhythm_server の careMaterials.test.ts）。
  "apps/biorhythm_server/src/manager.ts": ["BIORHYTHM_STATUS"],
  "apps/nagi_appview/src/services/postAssist.ts": [],
  "apps/nagi_appview/src/services/trilinesAssist.ts": [],
  // 定型文から選ぶだけ。文面に回復の約束が無いことは careNarrative.test.ts が見る。
  "packages/bot_brain/src/predefinedAffirmation.ts": ["OLLAMA_PREDEFINED_AFFIRMATION", "OLLAMA_TRANSLATION"],
  "packages/bot_brain/src/predefinedReplyPipeline.ts": ["OLLAMA_PREDEFINED_AFFIRMATION"],
  "packages/bot_brain/src/ai/explainEmoji.ts": ["NAGI_EMOJI_EXPLAIN"],
  "packages/bot_brain/src/ai/generateAdventPick.ts": ["NAGI_ADVENT_PICK"],
  "packages/bot_brain/src/ai/generateAdventPresent.ts": ["NAGI_ADVENT_PRESENT"],
  "packages/bot_brain/src/ai/generateBotDiary.ts": ["BSKY_BOT_DIARY"],
  "packages/bot_brain/src/ai/generateChronicleNews.ts": ["NAGI_CHRONICLE_NEWS"],
  "packages/bot_brain/src/ai/generateFortuneResult.ts": ["BSKY_FORTUNE"],
  "packages/bot_brain/src/ai/generateMonologue.ts": ["BIORHYTHM_MONOLOGUE"],
  // ひとりごとの本文に :name: を差し込むだけ。本文が変わらないことはコードで検査する。
  "packages/bot_brain/src/ai/decorateMonologueEmojis.ts": ["NAGI_MONOLOGUE_EMOJI"],
  "packages/bot_brain/src/ai/generateNagiCardComment.ts": ["NAGI_CARD_COMMENT"],
  "packages/bot_brain/src/ai/generateNagiOmikuji.ts": ["NAGI_OMIKUJI"],
  "packages/bot_brain/src/ai/generateNagiWelcome.ts": ["NAGI_WELCOME"],
  "packages/bot_brain/src/ai/generateQuestion.ts": ["BIORHYTHM_QUESTION"],
  "packages/bot_brain/src/ai/generateWrappedBuzzwords.ts": ["NAGI_WRAPPED_BUZZWORD"],
  "packages/bot_brain/src/ai/generateZenkatsuAward.ts": ["NAGI_ZENKATSU_AWARD"],
  "packages/bot_brain/src/ai/judgePositiveNewsBatch.ts": ["NEWS_POSITIVE_COMMENT", "NEWS_POSITIVE_GATE"],
};

/** 分類・抽出・採点・翻訳・画像・検索・配線。本人に語りかける文章を書かない。 */
const INTERNAL: Record<string, string[]> = {
  "apps/biorhythm_server/src/botMemoryDigestWorker.ts": ["BIORHYTHM_MEMORY_DIGEST"],
  "apps/biorhythm_server/src/botMemoryImpressions.ts": ["BIORHYTHM_MEMORY_IMPRESSIONS"],
  "apps/biorhythm_server/src/botMemoryPronunciations.ts": ["BIORHYTHM_TTS_PRONUNCIATIONS"],
  "apps/biorhythm_server/src/seasonalWorks.ts": ["BIORHYTHM_SEASONAL_WORKS"],
  "apps/biorhythm_server/src/statusPreview.ts": ["BIORHYTHM_STATUS"],
  "apps/bsky_bot_server/src/features/predefinedReplyClassifier.ts": ["OLLAMA_PREDEFINED_AFFIRMATION"],
  "apps/nagi_appview/src/config.ts": ["OLLAMA_BOT_TRANSLATION", "OLLAMA_POST_ASSIST", "OLLAMA_TRANSLATION"],
  "apps/nagi_appview/src/services/emojiGeneration.ts": [],
  "apps/nagi_appview/src/services/translation.ts": [],
  "apps/nagi_bot_server/src/NagiAnalysisFeature.ts": ["NAGI_ANALYSIS"],
  "apps/nagi_bot_server/src/NagiAnalysisWorker.ts": ["NAGI_ANALYSIS"],
  "apps/nagi_bot_server/src/NagiCardCommentFeature.ts": ["NAGI_CARD_COMMENT"],
  "apps/nagi_bot_server/src/NagiCardCommentWorker.ts": ["NAGI_CARD_COMMENT"],
  "apps/nagi_bot_server/src/NagiPostMoodWorker.ts": ["NAGI_POST_MOOD"],
  "apps/nagi_bot_server/src/NagiSeasonalWorker.ts": ["NAGI_OMIKUJI"],
  "apps/nagi_bot_server/src/NagiZenkatsuFeature.ts": ["NAGI_ZENKATSU"],
  "apps/nagi_bot_server/src/nagiReplyRetry.ts": ["NAGI_REPLY_ATTEMPT_EARLY", "NAGI_REPLY_ATTEMPT_LATE", "NAGI_REPLY_ATTEMPT_MID"],
  "packages/bot_brain/src/ai/actorThemes.ts": ["OLLAMA_ACTOR_THEMES", "OLLAMA_NEWS_THEME_MATCH"],
  "packages/bot_brain/src/ai/botOutfit.ts": ["BSKY_IMAGE_PROMPT"],
  "packages/bot_brain/src/ai/buildImagePrompt.ts": ["BSKY_IMAGE_PROMPT"],
  "packages/bot_brain/src/ai/captionEmoji.ts": ["NAGI_EMOJI_CAPTION"],
  "packages/bot_brain/src/ai/chooseAutoReactionEmoji.ts": ["NAGI_AUTO_REACTION"],
  "packages/bot_brain/src/ai/fortuneLuckyWorks.ts": ["BSKY_FORTUNE"],
  "packages/bot_brain/src/ai/generationClient.ts": [],
  "packages/bot_brain/src/ai/grounding.ts": ["BIORHYTHM_SEASONAL_WORKS", "BSKY_AFFIRMATIVE_REPLY", "BSKY_CONVERSATION", "BSKY_WHIMSICAL_REPLY", "GROUNDING_RESEARCH", "NEWS_POSITIVE_COMMENT"],
  "packages/bot_brain/src/ai/homeDigestSignals.ts": ["NAGI_HOME_DIGEST_IMAGE"],
  "packages/bot_brain/src/ai/imagePreprocess.ts": [],
  "packages/bot_brain/src/ai/inspectImage.ts": ["BSKY_IMAGE_INSPECT"],
  "packages/bot_brain/src/ai/judgeDrawing.ts": ["BSKY_DRAWING_REQUEST", "NAGI_DRAWING_GIFT"],
  "packages/bot_brain/src/ai/knownSongTags.ts": ["COMMON_MOOD_SONG_LOCAL"],
  "packages/bot_brain/src/ai/liveResearch.ts": ["BSKY_AFFIRMATIVE_REPLY"],
  "packages/bot_brain/src/ai/moodSprite.ts": ["BIORHYTHM_SPRITE_SCENE"],
  "packages/bot_brain/src/ai/nagiRadioPostContext.ts": ["COMMON_MOOD_SONG_LOCAL"],
  "packages/bot_brain/src/ai/newsInterestTopics.ts": ["OLLAMA_NEWS_INTEREST_TOPICS"],
  "packages/bot_brain/src/ai/routedGeneration.ts": [],
  "packages/bot_brain/src/ai/scorePostMood.ts": ["NAGI_POST_MOOD"],
  "packages/bot_brain/src/ai/util.ts": ["BSKY_AFFIRMATIVE_REPLY"],
  "packages/bot_brain/src/api/newsdata/index.ts": ["OLLAMA_NEWS_PRESCREEN"],
  "packages/bot_brain/src/featureIntent.ts": ["OLLAMA_FEATURE_INTENT"],
  "packages/bot_brain/src/ollamaChat.ts": [],
  "packages/database/src/botMemory.ts": ["OLLAMA_EMBED"],
  "packages/database/src/embeddingProfiles.ts": ["OLLAMA_EMBED"],
  "packages/database/src/ollamaEmbed.ts": ["OLLAMA_EMBED"],
  "packages/database/src/polaritySamples.ts": ["OLLAMA_EMBED", "OLLAMA_PREDEFINED_AFFIRMATION"],
  "packages/database/src/queryExpansion.ts": ["OLLAMA_QUERY_EXPANSION"],
  "packages/shared-configs/src/config/ollamaBudget.ts": [],
};

const root = fileURLToPath(new URL("../../../", import.meta.url));
const CALLS = /\/api\/chat|\/chat\/completions|\b(?:ollamaChat|generateContentForProvider|generateContentForFeature|generateSingleResponse\w*|generateContentWithRetry)\(/;

function sourceFiles(): string[] {
  return ["apps", "packages"].flatMap((group) =>
    readdirSync(`${root}${group}`).flatMap((name) => {
      const base = `${group}/${name}/src`;
      try {
        return readdirSync(`${root}${base}`, { recursive: true, encoding: "utf8" })
          .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
          .map((file) => `${base}/${file.replaceAll("\\", "/")}`);
      } catch {
        return [];
      }
    }),
  );
}

/** ファイルごとの、文字列として現れる機能キー。Ollama を直に呼ぶだけのファイルは空配列。 */
function scan(): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const file of sourceFiles()) {
    if (file === "packages/shared-configs/src/config/aiRoutes.ts") continue; // 一覧表そのもの
    const source = readFileSync(`${root}${file}`, "utf8");
    const keys = AI_FEATURE_KEYS.filter((key) => new RegExp(`["'\`]${key}["'\`]`).test(source));
    if (keys.length || CALLS.test(source)) found[file] = [...keys].sort();
  }
  return found;
}

test("文章を生成するコードは、配慮が要るかどうかがすべて分類されている", () => {
  const groups = [GUARDED, NARRATIVE, DIARY, CARE_JUDGE, PUBLIC, OTHER_SPEECH, INTERNAL];
  const files = groups.flatMap((group) => Object.keys(group));
  assert.equal(new Set(files).size, files.length, "同じファイルが2つの分類にある");
  const sort = (value: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, keys]) => [file, [...keys].sort()]));
  assert.deepEqual(
    sort(scan()),
    sort(Object.assign({}, ...groups)),
    "生成経路が増減した。このファイル冒頭の説明を読んで分類すること",
  );
});

test("配慮が要ると分類した経路は、正本のルールとガードを通している", () => {
  for (const file of Object.keys(GUARDED)) {
    const source = readFileSync(`${root}${file}`, "utf8");
    assert.match(source, /careTopicRules\(/, file);
    assert.match(source, /withCareGuard[<(]/, file);
  }
  for (const file of Object.keys(NARRATIVE)) {
    const source = readFileSync(`${root}${file}`, "utf8");
    assert.match(source, /careNarrativeRules\(/, file);
    assert.match(source, /withNarrativeCareGuard[<(]/, file);
  }
  for (const file of Object.keys(PUBLIC)) {
    const source = readFileSync(`${root}${file}`, "utf8");
    assert.match(source, /carePublicRules\(/, file);
    assert.match(source, /withNarrativeCareGuard[<(]/, file);
  }
});

test("日記と応援の判定は、共通のガードの外で配慮している", () => {
  const read = (file: string) => readFileSync(`${root}packages/bot_brain/src/ai/${file}`, "utf8");
  assert.match(read("generateUserDiary.ts"), /careNarrativeRules\(/);
  assert.match(read("generateUserDiaryResilient.ts"), /findNarrativeCareRisks\(/);
  assert.match(read("generateUserDiaryResilient.ts"), /dropNarrativeCareParagraphs\(/);
  assert.match(read("judgeCheerSubject.ts"), /告白そのものが主題/);
});

/** 自分では生成せず、配慮済みの生成関数へモデルの段だけを渡すキー。 */
const ROUTED_THROUGH = ["NAGI_REPLY_ATTEMPT_EARLY", "NAGI_REPLY_ATTEMPT_LATE", "NAGI_REPLY_ATTEMPT_MID"];

test("ファイルの分類と、機能キーの分類表（careClassification.ts）が食い違わない", () => {
  const keysOf = (...groups: Record<string, string[]>[]) =>
    [...new Set(groups.flatMap((group) => Object.values(group).flat()))].sort();
  const careOf = (key: string) => CARE_CLASSIFICATION[key as keyof typeof CARE_CLASSIFICATION].care;
  const required = AI_FEATURE_KEYS.filter((key) => careOf(key) === "required").sort();
  assert.deepEqual(keysOf(GUARDED, NARRATIVE, DIARY, CARE_JUDGE, PUBLIC, { routed: ROUTED_THROUGH }), required);
  for (const key of keysOf(OTHER_SPEECH)) assert.notEqual(careOf(key), "required", key);
});
