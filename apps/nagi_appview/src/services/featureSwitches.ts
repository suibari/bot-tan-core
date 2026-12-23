import {
  isActivityAnalysisPaused,
  setActivityAnalysisEnabled,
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
 * この表だけを見る。新しいスイッチ（#405・#406）は NAGI_FEATURE_SWITCHES とこの表に足す。
 */
type FeatureSwitchStore = {
  read(did: string): Promise<boolean>;
  write(did: string, enabled: boolean, now: Date): Promise<void>;
};

const STORES: Record<NagiFeatureSwitch, FeatureSwitchStore> = {
  // 正本は nagi.activity_analysis_pauses（止めていた期間）。#407。
  activityAnalysis: {
    read: async (did) => !(await isActivityAnalysisPaused(did)),
    write: async (did, enabled, now) => {
      const changed = await setActivityAnalysisEnabled(did, enabled, now);
      // 止めたら、途中の Bluesky からの引き継ぎは何も残さずに止める（完了分は残す）。
      if (changed && !enabled) await cancelBlueskyMoodImport(did, now);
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
  const entries = await Promise.all(
    NAGI_FEATURE_SWITCHES.map(async (key) => [key, await STORES[key].read(did)] as const),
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
