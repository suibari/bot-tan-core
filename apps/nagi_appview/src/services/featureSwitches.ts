import {
  disabledBotFeatures,
  isActivityAnalysisPaused,
  isNagiRegistered,
  setActivityAnalysisEnabled,
  setBotFeatureEnabled,
  setBusinessCardEnabled,
  type BotFeatureSwitch,
} from "@bsky-affirmative-bot/database";
import {
  NAGI_FEATURE_SWITCHES,
  type FeatureSwitches,
  type NagiFeatureSwitch,
} from "@bsky-affirmative-bot/nagi-lexicon";
import { ApiError } from "../middleware/errors.js";
import { cancelBlueskyMoodImport } from "./blueskyMoodImport.js";

/**
 * 本人が止められる botたんの機能（getPreferences / putPreferences の featureSwitches）。
 *
 * 保存先はキーごとに違ってよい。ここに読み書きを1つずつ登録し、preferences.ts は
 * この表だけを見る。新しいスイッチ（#406 など）は NAGI_FEATURE_SWITCHES とこの表に足す。
 */
type FeatureSwitchStore = {
  /** off は botたんの自動機能の止めている集合（1回の問い合わせで全キー分を引いておく）。 */
  read(did: string, off: ReadonlySet<BotFeatureSwitch>): Promise<boolean>;
  write(did: string, enabled: boolean, now: Date): Promise<void>;
};

/** 正本は affirmative_bot.feature_opt_outs（#405、database の botFeatureSwitches.ts）。 */
const botFeature = (feature: BotFeatureSwitch): FeatureSwitchStore => ({
  read: async (_did, off) => !off.has(feature),
  write: async (did, enabled, now) => {
    await setBotFeatureEnabled(did, feature, enabled, now);
  },
});

const STORES: Record<NagiFeatureSwitch, FeatureSwitchStore> = {
  // 正本は nagi.activity_analysis_pauses（止めていた期間）。#407。
  activityAnalysis: {
    read: async (did) => !(await isActivityAnalysisPaused(did)),
    write: async (did, enabled, now) => {
      // Nagi の利用登録が無い DID は解析の対象ではない。期間の行も足さない（台帳259）。
      // putPreferences 自体は署名だけで通るので、ここで登録（nagi.registrations）を見る。
      if (!(await isNagiRegistered(did))) return;
      const changed = await setActivityAnalysisEnabled(did, enabled, now);
      // 止めたら、途中の Bluesky からの引き継ぎは何も残さずに止める（完了分は残す）。
      if (changed && !enabled) await cancelBlueskyMoodImport(did, now);
    },
  },
  // 止めたら、判定待ち・描画待ちの贈り物も投稿しない（nagi_bot_server の nagiDrawing.ts が都度確かめる）。
  drawingGift: botFeature("drawingGift"),
  // 絵文字の候補（suggestEmojis）も一緒に止まる。
  postAssist: botFeature("postAssist"),
  autoReaction: botFeature("autoReaction"),
  // 過去の選曲・コメントは消さない。
  radio: botFeature("radio"),
  spacesBadge: botFeature("spacesBadge"),
  // Bluesky の投稿にも効く（DID 単位）。Bluesky の依頼文からも切り替えられる。
  videoSelection: botFeature("videoSelection"),
  // 名刺（#406）。止めると今の名刺も出さなくなり、候補は捨てる。再開すると候補を作り直す
  // （前の名刺は戻さない）。切り替えは database の businessCard.ts。
  businessCard: {
    read: async (_did, off) => !off.has("businessCard"),
    write: async (did, enabled, now) => {
      // スイッチの保存は #405 と同じく誰でも。候補づくり（フィード読み＋LLM）は Nagi の利用者だけ（台帳258）。
      const regenerate = enabled && (await isNagiRegistered(did));
      await setBusinessCardEnabled(did, enabled, now, { regenerate });
    },
  },
};

const isFeatureSwitch = (key: string): key is NagiFeatureSwitch =>
  (NAGI_FEATURE_SWITCHES as readonly string[]).includes(key);

/** 送られた featureSwitches を検める。送ったキーだけを返す。知らないキー・真偽値以外は 400。 */
export function parseFeatureSwitches(input: unknown): Partial<FeatureSwitches> | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ApiError(400, "invalid_request", "Invalid featureSwitches");
  const result: Partial<FeatureSwitches> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isFeatureSwitch(key) || typeof value !== "boolean")
      throw new ApiError(400, "invalid_request", `Invalid featureSwitches.${key}`);
    result[key] = value;
  }
  return result;
}

/** 本人の全スイッチ。既定はすべて ON。 */
export async function getFeatureSwitches(did: string): Promise<FeatureSwitches> {
  const off = await disabledBotFeatures(did);
  const entries = await Promise.all(
    NAGI_FEATURE_SWITCHES.map(async (key) => [key, await STORES[key].read(did, off)] as const),
  );
  return Object.fromEntries(entries) as FeatureSwitches;
}

export async function putFeatureSwitches(
  did: string,
  input: Partial<FeatureSwitches>,
  now: Date = new Date(),
): Promise<void> {
  for (const key of NAGI_FEATURE_SWITCHES) {
    const enabled = input[key];
    if (enabled !== undefined) await STORES[key].write(did, enabled, now);
  }
}
