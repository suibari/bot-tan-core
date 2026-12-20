import { resolveAiImageRoute } from "@bsky-affirmative-bot/shared-configs";
import {
  buildImagePrompt,
  buildMossImagePrompt,
  planImageScene,
  schoolNapScene,
  type BuiltMossPrompt,
  type ImageScenePurpose,
  type ImageStyle,
  type ImageWriting,
} from "./buildImagePrompt.js";
import { generateImageGemini } from "./generateImageGemini.js";
import { isImageGenConfigured, requestImage, type GeneratedImage } from "./imageGenClient.js";
import { applyBotSignature } from "./botSignature.js";
import { imageInspectionRedraws, inspectGeneratedImage } from "./inspectImage.js";
import { resolveCharacters } from "./characterLookup.js";
import { botOutfitSpec, casualOutfitTags, chooseBotOutfit, DEFAULT_SCENE_CUES } from "./botOutfit.js";

/**
 * 絵を描ける状態か。お絵描き機能は、描けないときに依頼の判定（LLM）ごと回さないためにこれを見る。
 * Gemini ルートを明示しているときはサイドカーが無くても描ける。
 */
export function isImageGenerationAvailable(): boolean {
  return resolveAiImageRoute("BSKY_IMAGE").provider === "gemini" || isImageGenConfigured();
}

/**
 * botたんが「その日の印象的な出来事」を1枚の絵にする。おやすみポストに添える。
 *
 * ## 経緯
 * 2025-09 に Gemini の画像生成を費用の問題で止めて以来、呼び出し元ごと凍結していた
 * （ea19880 / ccf265d）。GPU 機に自前の生成サイドカーを置いたので復活させた。
 *
 * ## 3段構え
 *  1. 日本語の情景文（絵文字・話し言葉まじり）を、常駐している gemma へ渡して
 *     シーンの構造化タグにする。SDXL 系の CLIP は日本語をほぼ読めないので、この層が
 *     無いと何を描いてほしいかが伝わらない。英訳しても読まない（実測）。
 *  2. タグにキャラ固定部を **TypeScript 側の定数として** 連結する。外見を LLM に
 *     書かせないのは、揺れると同一性が壊れるため。2キャラなら領域プロンプトを組む。
 *  3. GPU 機のサイドカーへ HTTP。
 *  4. 出てきた絵の人体破綻（腕の左右逆・本数違いなど）、書かせた言葉の崩れ、頼んでいない文字を
 *     gemma で検査する（inspectImage.ts）。
 *     不合格なら同じプロンプトで描き直し（既定2回まで）、それでも駄目なら絵を添えない。
 *
 * ## 失敗しても throw しない
 * 呼び出し元はおやすみポストの経路。ここで例外を投げると投稿そのものが飛ぶ。
 * **絵は無くてもおやすみポストは成立する**ので、null を返して呼び出し側に判断させる。
 *
 * ## Gemini へ自動フォールバックしない
 * 費用で止めた経路なので、AI_ROUTE_BSKY_IMAGE=image-gemini を明示したときしか使わない。
 * 自動で戻すと、サイドカーが落ちている間ずっと課金され、しかも絵は出続けるので気付けない。
 *
 * @param sourceText その日の出来事やユーザーとの会話から、印象に残ったことを書いた文。
 *                   おやすみポストの本文をそのまま渡す使い方を想定している。
 * @param maxBytes   配信先の blob 上限。Leaflet の coverImage と Nagi はどちらも
 *                   1,000,000 バイトなので、余裕を見た値を呼び出し側が渡す。
 * @param options.purpose 材料の種類。既定はおやすみポスト。お絵描き（nagiDrawing.ts）と
 *                   ひとりごとは "picture" で、材料は「描いてほしい絵」の記述になる。
 */
export async function generateImage(
  sourceText: string,
  maxBytes?: number,
  options: {
    purpose?: ImageScenePurpose;
    /**
     * 服を選ぶ材料（botOutfit.ts）。status はバイオリズムの状態で、いまの botたんを描くとき
     * （ひとりごと）だけ渡す。casualOutfit は予定表の「今日の服」の文。schoolNap は平日の二度寝中か
     * その寝起きで、true なら場面も教室に差し替える。
     */
    outfit?: { status?: string; schoolNap?: boolean; casualOutfit?: string; now?: Date };
    /**
     * 絵の中に書かせる言葉（buildImagePrompt.ts の ImageWriting）。省くと文字を書かせない。
     * MOSS だけが読む。SDXL は文字を書けないので無視する。
     */
    writing?: ImageWriting;
    /**
     * 検査不合格時の描き直しの上限。`IMAGEGEN_INSPECT_REDRAWS`（既定2）より**少なくするときだけ**効く。
     * 省けば従来どおり env の値（おやすみ・お絵描き・ひとりごとはこちら）。気まぐれの場面絵は1（#345）。
     */
    maxRedraws?: number;
    /**
     * 打ち切り時刻（epoch ms）。省けば締め切りなし（従来どおり）。
     * 渡すと、描き始める前に残り時間を見て、足りなければ描かずに null を返す。サイドカーへの
     * リクエストも残り時間で切る。締め切りを過ぎてから描き上がった絵も null（呼び出し側は絵なしで投稿する）。
     */
    deadline?: number;
    /**
     * 1枚描いて検査するのに要る残り時間（ms）。deadline があるときだけ効く。これを切っていたら
     * 描き始めない（1枚目も描き直しも）。**クライアントが接続を切ってもサイドカーの生成が止まる保証は無い**ので、
     * 間に合わない絵は始めないのが GPU を占有し続けないための本筋。
     */
    minAttemptMs?: number;
  } = {},
): Promise<GeneratedImage | null> {
  const { deadline } = options;
  const minAttemptMs = Math.max(0, options.minAttemptMs ?? 0);
  /** 残り時間（ms）。締め切りが無ければ Infinity。 */
  const remaining = () => (deadline === undefined ? Infinity : deadline - Date.now());
  const route = resolveAiImageRoute("BSKY_IMAGE");

  try {
    if (route.provider === "gemini") {
      const data = await generateImageGemini(sourceText);
      return data
        ? await applyBotSignature({ data, mimeType: "image/png", width: 0, height: 0 }, maxBytes)
        : null;
    }

    if (!isImageGenConfigured()) {
      console.log("[INFO][IMGGEN] IMAGEGEN_BASE_URL が未設定なので画像生成をしない。");
      return null;
    }

    // 既定は MOSS-Image（自然文）。SDXL へ戻すときだけ IMAGEGEN_ENGINE=sdxl にする。
    // サイドカーは MOSS 対応版が要る（古いサイドカーは engine を無視し、英文をそのまま SDXL に渡す）。
    const moss = process.env.IMAGEGEN_ENGINE !== "sdxl";
    const scene = await planImageScene(sourceText, options.purpose, { prose: moss });
    if (!scene) return null;
    const schoolNap = options.outfit?.schoolNap === true;
    const plan = schoolNap ? schoolNapScene(scene, options.outfit?.status) : scene;

    // 既存キャラの名前は Danbooru のタグへ解決する。解決できなければ botたんの絵に戻る。
    const characters = await resolveCharacters(plan.characters);

    const style = (process.env.IMAGEGEN_STYLE as ImageStyle) || "suibari";
    const outfitKind = chooseBotOutfit({
      cues: plan.cues ?? DEFAULT_SCENE_CUES,
      status: options.outfit?.status,
      schoolNap,
      now: options.outfit?.now ?? new Date(),
    });
    const casualTags = outfitKind === "casual" ? await casualOutfitTags(options.outfit?.casualOutfit) : "";
    console.log(`[INFO][IMGGEN] outfit=${outfitKind} schoolNap=${schoolNap} cues=${JSON.stringify(plan.cues ?? DEFAULT_SCENE_CUES)}`);
    const built = moss
      ? buildMossImagePrompt(plan, style, characters, { outfit: { kind: outfitKind, casualTags }, writing: options.writing })
      : buildImagePrompt(plan, style, characters, { outfit: botOutfitSpec(outfitKind, casualTags) });
    // シーンが薄いときは buildImagePrompt が null を返す。**そのまま描かせてはいけない。**
    // キャラ固定タグだけの同じプロンプトになり、同じ絵が毎日出る（PoC で3枚重複した）。
    if (!built) return null;

    console.log(
      `[INFO][IMGGEN] engine=${moss ? "moss" : "sdxl"} style=${style} regions=${built.regions.length} prompt=${built.prompt}`,
    );
    // 描き直しは requestImage の「リトライしない」とは別物。あちらはサイドカーの失敗で、
    // ここは描けた絵が検査で落ちた場合。シードはサイドカーが毎回変えるので別の絵になる。
    const redraws = Math.min(
      imageInspectionRedraws(),
      options.maxRedraws !== undefined && Number.isFinite(options.maxRedraws)
        ? Math.max(0, Math.floor(options.maxRedraws))
        : Infinity,
    );
    for (let attempt = 0; attempt <= redraws; attempt++) {
      const left = remaining();
      if (left <= 0 || left < minAttemptMs) {
        console.log(
          `[INFO][IMGGEN] 残り ${Math.max(0, Math.round(left / 1000))} 秒では描き切れないので` +
            (attempt === 0 ? "描かない。" : "描き直さない。"),
        );
        return null;
      }
      const generated = await requestImage({
        prompt: built.prompt,
        negativePrompt: built.negativePrompt,
        width: built.width,
        height: built.height,
        regions: built.regions,
        loras: built.loras,
        engine: built.engine,
        checkpoint: built.checkpoint,
        ...(maxBytes ? { maxBytes } : {}),
        ...(deadline !== undefined ? { timeoutMs: left } : {}),
      });
      if (!generated) return null;

      // 署名を入れる前に見る。署名の文字を破綻と取り違えさせないため。
      // 書かせた言葉があれば、その文字が正しく読めるかも見る（#327）。
      const words = moss ? (built as BuiltMossPrompt).words : undefined;
      const inspection = await inspectGeneratedImage(generated, { words });
      if (remaining() <= 0) {
        console.log("[INFO][IMGGEN] 締め切りを過ぎたので、描けた絵は添えない。");
        return null;
      }
      if (inspection.ok) {
        if (words && inspection.texts) {
          console.log(`[INFO][IMGGEN_INSPECT] 文字を確認した: expected="${words}" saw=${JSON.stringify(inspection.texts)}`);
        }
        return await applyBotSignature(generated, maxBytes);
      }

      console.warn(
        `[WARN][IMGGEN_INSPECT] 絵を不合格にした (${attempt + 1}/${redraws + 1}): ${inspection.reasons.join(" / ")}`,
      );
      if (inspection.inspectionFailed) return null;
    }
    console.warn("[WARN][IMGGEN_INSPECT] 描き直しても検査を通らなかったので、絵は添えない。");
    return null;
  } catch (error) {
    console.error("[ERROR][IMGGEN] 画像生成に失敗した。絵は添えずに進める:", error);
    return null;
  }
}
