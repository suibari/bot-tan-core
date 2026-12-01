import {
  assertSourcedUrls,
  createUrlAllowance,
  generateAnalyzeResult,
  generateFortuneResult,
  type FortuneOptions,
} from "@bsky-affirmative-bot/bot-brain";
import {
  composeFortuneImage,
  textToImageBufferWithBackground,
} from "@bsky-affirmative-bot/bot-brain/post-image";
import type { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";

/** Bluesky と同じ背景（AnalyzeFeature） */
const ANALYZE_BACKGROUND = "./img/bot-tan-analyze.png";
const MAX_ANALYZE_ATTEMPTS = 3;

/** 占い結果を作り、Bluesky と同じ固定背景に重ねる */
export async function createFortuneImage(userinfo: UserInfoGemini, options: FortuneOptions = {}) {
  const fortune = await generateFortuneResult(userinfo, options);
  const image = await composeFortuneImage(fortune);
  return { text: fortune.fortune, data: image.data, mimeType: image.mimeType };
}

export interface AnalysisImageDeps {
  generate?: typeof generateAnalyzeResult;
  render?: typeof textToImageBufferWithBackground;
}

/** 性格分析。本文が空なら作り直す（Bluesky の AnalyzeFeature と同じく3回まで） */
export async function createAnalysisImage(userinfo: UserInfoGemini, deps: AnalysisImageDeps = {}) {
  const generate = deps.generate ?? generateAnalyzeResult;
  for (let attempt = 1; attempt <= MAX_ANALYZE_ATTEMPTS; attempt++) {
    const result = await generate(userinfo);
    if (!result.analysis.trim()) {
      console.warn(`[WARN][FEDI][ANALYZE] attempt ${attempt}/${MAX_ANALYZE_ATTEMPTS} empty analysis`);
      continue;
    }
    const data = await (deps.render ?? textToImageBufferWithBackground)(result.analysis, ANALYZE_BACKGROUND);
    return {
      analysis: result.analysis,
      titleJa: result.title_ja,
      data,
      mimeType: "image/png",
    };
  }
  throw new Error("analysis came back empty");
}

/** 称号は返信本文に載るので、材料に無い URL を含むなら載せない（AGENTS.md「生成文の URL とリンク」） */
export function isTitleUsable(title: string, userinfo: UserInfoGemini): boolean {
  try {
    assertSourcedUrls(title, createUrlAllowance({ materials: [userinfo] }), "fedi analyze title");
    return true;
  } catch {
    return false;
  }
}
