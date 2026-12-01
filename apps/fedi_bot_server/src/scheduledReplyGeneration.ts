import {
  assertSourcedUrls,
  assertUsableReply,
  createUrlAllowance,
  generateQuestionsAnswer,
  generateWhimsicalReply,
} from "@bsky-affirmative-bot/bot-brain";
import { addressName, type UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";

const MAX_ATTEMPTS = 3;

export interface QuestionAnswerDeps {
  generate?: typeof generateQuestionsAnswer;
}

/**
 * 朝の質問への返答。バッジとラベラーの案内は付けない（Fediverse にラベラーは無い）。
 *
 * Bluesky の経路はラベラーの URL を案内に入れるので URL ガードを通していないが、こちらは
 * 案内が無いぶん材料に無い URL が出る理由も無い。`assertSourcedUrls` を通す（AGENTS.md）。
 */
export async function answerFediQuestion(
  userinfo: UserInfoGemini,
  theme: string,
  deps: QuestionAnswerDeps = {},
): Promise<string | undefined> {
  const generate = deps.generate ?? generateQuestionsAnswer;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { reply } = await generate(userinfo, theme, { badge: false });
    try {
      assertUsableReply(reply, addressName(userinfo));
      assertSourcedUrls(reply, createUrlAllowance({ materials: [userinfo] }), "fedi question answer");
      return reply;
    } catch (error) {
      console.warn(
        `[WARN][FEDI][QUESTION] attempt ${attempt}/${MAX_ATTEMPTS} unusable answer:`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  return undefined;
}

/** 気まぐれ・おやすみへの返答。ガードと再試行は generateWhimsicalReply の中にある */
export async function replyToFediScheduledPost(
  userinfo: UserInfoGemini,
  botPost: { text: string; linkTitle?: string },
  deps: { generate?: typeof generateWhimsicalReply } = {},
): Promise<string | undefined> {
  const reply = await (deps.generate ?? generateWhimsicalReply)(userinfo, { botPost });
  return reply?.trim() ? reply : undefined;
}
