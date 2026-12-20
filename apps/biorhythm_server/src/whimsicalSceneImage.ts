import type { ScheduledPostImage } from "@bsky-affirmative-bot/clients";
import { generateImage, isImageGenerationAvailable } from "@bsky-affirmative-bot/bot-brain";
import { claimDailyDrawing, releaseDailyDrawing } from "@bsky-affirmative-bot/database";
import type { PendingMoodSprite } from "./moodSpriteWorker.js";
import { buildScheduledSpriteImage } from "./scheduledSpriteImage.js";
import { SCHEDULED_IMAGE_MAX_BYTES, todaysOutfitSentence } from "./scheduledImageCommon.js";

/**
 * 気まぐれポストの絵（#345）。
 *
 * | 先 | 絵 |
 * |---|---|
 * | Bluesky・Misskey | いまのbotたんのドット絵の1枚絵（#338、scheduledSpriteImage.ts） |
 * | Nagi | suibariLoRA の場面絵（この関数、毎回描く）。ニュースの引用と同居する |
 *
 * ## 判断の背景（2026-12-20 オーナー決定）
 * - #338 で「Nagi の中では『いまのbotたん』カードで見えているので絵を付けない」と決めたのは
 *   **ドット絵の話**で、AI の場面絵には当てはまらないとして取り消した。カードに出るのはドット絵だけ。
 * - AI 生成絵は Nagi に閉じる（おやすみのその日の絵と同じ既決）。Bluesky・Misskey には渡さない。
 * - おはようには付けない。付けるのは気まぐれだけ。
 * - **気まぐれには毎回描く。** 気まぐれは1日1回程度なので常に絵でよい（ひとりごとは1日に何本も出るので
 *   毎回は描かない）。描けなかった回（枠なし・時間切れ・検査不合格）だけ絵なしで出す。
 * - 専用の有効／無効スイッチは置かない（おやすみ・ひとりごとの絵と同じ作法）。止めるときは
 *   `IMAGEGEN_BASE_URL` を外す（画像生成ごと止まる）か、`DRAWING_SERVICE_DAILY_LIMIT=0`（通常枠が disabled になる。お絵描き・ひとりごとの絵もまとめて止まる）。
 * - **ドット絵を先に描く。** 画像生成サイドカーは同時実行1なので、場面絵を先に始めるとドット絵が
 *   150秒の待ちに間に合わなくなる。ドット絵の描き上がり（または150秒の打ち切り）を待ってから始める。
 * - 絵待ちは**ドット絵待ちと場面絵を通して合計300秒**。全ターゲットの投稿がこの間止まるので、
 *   気まぐれが遅れて出る上限として置いた。超えたら場面絵なしで投稿する（投稿は止めない）。
 * - 描き直しは最大1回（ほかの経路の既定は2回）。MOSS は1枚約1分（2人の絵で150秒）かかり、
 *   2回描き直すと300秒に収まらない。残り時間が足りなければ0回で打ち切る。
 * - 描画枠は通常枠（`claimDailyDrawing`、`bypassServiceLimit` なし）。おやすみの絵のような枠外の
 *   例外にはしない。枠が取れない・DB が見えないときは描かない。描けなかった分の枠は返す。
 */

/** ドット絵待ち＋場面絵を通した絵待ちの上限。 */
export const WHIMSICAL_IMAGE_WAIT_MS = 300_000;
/** 検査不合格時の描き直しの上限。 */
export const WHIMSICAL_IMAGE_MAX_REDRAWS = 1;
/**
 * 1枚描いて検査するのに要る残り時間。これを切っていたら描き始めない（描き直しも）。
 * MOSS の実測は1枚約60秒（コールドスタートで約100秒）＋検査数秒。クライアントが接続を切ってもサイドカーの
 * 生成が止まる保証は無いので、間に合わない1枚を始めて GPU を握り続けないための下限。
 */
export const WHIMSICAL_IMAGE_MIN_ATTEMPT_MS = 90_000;

/** 場面絵の材料。ひとりごと（monologueImageSource）と同じく、いましていることを先に置く。 */
export function whimsicalImageSource(textJa: string, currentActivity: string): string {
  return (
    "botたんの日常のひとコマ。\n" +
    `### いましていること\n${currentActivity}\n` +
    `### そのときの気まぐれポスト\n${textJa}`
  );
}

/** 代替テキスト。おやすみ・ひとりごとと同じく、本文の冒頭を添える。 */
export function whimsicalSceneAlt(textJa: string): string {
  return `全肯定botたんの気まぐれのひとコマ。${textJa.slice(0, 100)}`;
}

export interface WhimsicalImageInput {
  /** この step で積んだ「いまのbotたん」のドット絵。 */
  pendingSprite?: PendingMoodSprite;
  /** 気まぐれポストの日本語本文（Nagi の本文と同じ）。 */
  textJa: string;
  /** いましていること（バイオリズムの mood）。 */
  currentActivity: string;
  /** 服を選ぶ材料。buildMonologueImage と同じ。 */
  state: { status: string; schoolNap: boolean };
}

export interface WhimsicalImageDeps {
  now(): number;
  /** 画像生成が使えるか（サイドカー未設定なら false）。使えなければ枠を取らない。 */
  available(): boolean;
  sprite(pending: PendingMoodSprite | undefined): Promise<ScheduledPostImage | undefined>;
  claim(sourceUri: string, now: Date): Promise<{ status: string; day: string } | undefined>;
  release(sourceUri: string, day: string): Promise<void>;
  generate(
    source: string,
    options: {
      state: { status: string; schoolNap: boolean };
      now: Date;
      deadline: number;
      maxRedraws: number;
      minAttemptMs: number;
    },
  ): Promise<{ data: Buffer; mimeType: string; width: number; height: number } | null>;
}

export const whimsicalImageDeps: WhimsicalImageDeps = {
  now: Date.now,
  available: isImageGenerationAvailable,
  sprite: (pending) => buildScheduledSpriteImage(pending),
  claim: (sourceUri, now) =>
    claimDailyDrawing({ surface: "scheduled", did: process.env.BSKY_DID ?? "bot", sourceUri, now }),
  release: (sourceUri, day) => releaseDailyDrawing({ surface: "scheduled", sourceUri, day }),
  generate: async (source, { state, now, deadline, maxRedraws, minAttemptMs }) =>
    generateImage(source, SCHEDULED_IMAGE_MAX_BYTES, {
      purpose: "picture",
      // いまの botたんを描くので、服は status と今の時刻で選ぶ（ひとりごとと同じ）。
      outfit: { ...state, casualOutfit: await todaysOutfitSentence(now), now },
      maxRedraws,
      deadline,
      minAttemptMs,
    }),
};

/**
 * 気まぐれポストの絵をそろえる。順序は「ドット絵待ち → 枠 → 場面絵」で固定。
 * どこで失敗しても投げず、その絵だけ無しにする。
 *
 * @returns sprite は Bluesky・Misskey 用、scene は Nagi 用。
 */
export async function buildWhimsicalImages(
  input: WhimsicalImageInput,
  deps: WhimsicalImageDeps = whimsicalImageDeps,
): Promise<{ sprite?: ScheduledPostImage; scene?: ScheduledPostImage }> {
  const startedAt = deps.now();
  const deadline = startedAt + WHIMSICAL_IMAGE_WAIT_MS;

  // 1. ドット絵（最大150秒。積んだ時刻から数える）。サイドカーは同時実行1なので、場面絵より先に終える。
  const sprite = await deps.sprite(input.pendingSprite).catch((error) => {
    console.error("[ERROR][WHIMSICAL] ドット絵を用意できなかった:", error);
    return undefined;
  });
  const withSprite = sprite ? { sprite } : {};

  // 2. 画像生成が使えない環境（サイドカー未設定）では枠を取らない。
  if (!deps.available()) return withSprite;

  // 3. 枠を取る前に、1枚描ける時間が残っているかを見る（無駄に枠を取らない）。
  const left = deadline - deps.now();
  if (left < WHIMSICAL_IMAGE_MIN_ATTEMPT_MS) {
    console.log(`[INFO][WHIMSICAL] 絵待ちの残り ${Math.round(left / 1000)} 秒では場面絵を描かない`);
    return withSprite;
  }

  // 4. 通常枠。1件ごとに別の枠として数える（buildMonologueImage と同じ）。
  const now = new Date(deps.now());
  const sourceUri = `whimsical:${now.toISOString()}`;
  const claim = await deps.claim(sourceUri, now).catch((error) => {
    console.error("[ERROR][IMGGEN] 気まぐれの場面絵の枠を取れなかった。場面絵なしで出す:", error);
    return undefined;
  });
  if (claim?.status !== "claimed") {
    if (claim) console.log(`[INFO][WHIMSICAL] 絵の枠が無いので場面絵なしで出す (${claim.status})`);
    return withSprite;
  }

  // 5. 場面絵。締め切りと描き直しの上限を generateImage へ渡す。
  const generated = await deps
    .generate(whimsicalImageSource(input.textJa, input.currentActivity), {
      state: input.state,
      now,
      deadline,
      maxRedraws: WHIMSICAL_IMAGE_MAX_REDRAWS,
      minAttemptMs: WHIMSICAL_IMAGE_MIN_ATTEMPT_MS,
    })
    .catch((error) => {
      console.error("[ERROR][IMGGEN] 気まぐれの場面絵を描けなかった:", error);
      return null;
    });
  const late = generated !== null && deps.now() > deadline;
  if (late) console.log(`[INFO][WHIMSICAL] 絵待ちが ${WHIMSICAL_IMAGE_WAIT_MS / 1000} 秒を超えたので場面絵なしで出す`);
  if (!generated || late) {
    await deps.release(sourceUri, claim.day).catch((error) => {
      console.error("[ERROR][IMGGEN] 気まぐれの場面絵の枠を返せなかった:", error);
    });
    return withSprite;
  }

  return {
    ...withSprite,
    scene: {
      dataBase64: generated.data.toString("base64"),
      mimeType: generated.mimeType,
      width: generated.width,
      height: generated.height,
      alt: whimsicalSceneAlt(input.textJa),
    },
  };
}
