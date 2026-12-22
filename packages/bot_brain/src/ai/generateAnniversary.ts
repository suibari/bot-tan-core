import { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { generateSingleResponse } from "./util.js";
import { isCareContext, withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";

export async function generateAnniversary(userinfo: UserInfoGemini) {
  const japanese = userinfo.langStr === "日本語";
  return withNarrativeCareGuard({
    route: "anniversary",
    japanese,
    // 書き直しでは投稿そのものを渡さない。お祝いは投稿が無くても書ける。
    generate: async (correction) =>
      (await generateSingleResponse(
        buildAnniversaryPrompt(correction ? withoutPosts(userinfo) : userinfo, correction),
        undefined,
        "BSKY_ANNIVERSARY",
      )) ?? "",
    mapText: (text, fn) =>
      fn(text) || (text && (japanese ? "今日はおめでとう！いっしょにお祝いできてうれしいよ" : "Happy day! I'm so glad to celebrate it with you.")),
  });
}

/**
 * お祝いに引用する1年前の投稿を選ぶ。返信でないものを優先し、つらい話の投稿は選ばない。
 * 本文でどれだけ気をつけても、投稿そのものを引用で貼れば「おめでとう」と並んで表示されるため。
 */
export function pickLastYearPost<T>(
  posts: readonly T[],
  recordOf: (post: T) => { text: string; reply?: unknown },
): T | undefined {
  const usable = posts.filter((post) => !isCareContext([recordOf(post).text]));
  return usable.find((post) => !recordOf(post).reply) ?? usable[0];
}

/** つらい話を材料から外して書き直すときの利用者情報。 */
export function withoutPosts(userinfo: UserInfoGemini): UserInfoGemini {
  return { ...userinfo, posts: undefined, lastYearPosts: undefined };
}

/** 記念日とおみくじで共通の、1年前の投稿の扱い。 */
export const LAST_YEAR_POST_RULE_JA =
  "* 1年前のユーザのポストがある場合、楽しいことや日々のことが書かれていれば、その内容をもとに1年のがんばりをねぎらうこと。つらい話のときはポストの内容に触れず、今日をいっしょに迎えられたうれしさだけを書くこと";
export const LAST_YEAR_POST_RULE_EN =
  "* If there is a post from the user from a year ago and it is about something fun or everyday, use it to praise their efforts this year. If it is about something painful, do not mention the post at all; just say how glad you are to share today with them.";

export const buildAnniversaryPrompt = (userinfo: UserInfoGemini, correction?: string) => {
  const isChristmas = userinfo.anniversary?.some(a => a.id === "christmas");
  const extra = correction ? `\n${correction}\n` : "";

  return (userinfo.langStr === "日本語") ?
    `今日は記念日です。ユーザをめいっぱいお祝いしてください。` +
    `お祝いのルール:` +
    `* ユーザの名前を呼んであげること` +
    `* 記念日が一般的なもの（元旦、大晦日など）の場合、記念日の由来の説明を簡単にすること` +
    `* 記念日が2つ以上の場合、それぞれに言及すること` +
    LAST_YEAR_POST_RULE_JA +
    (isChristmas ? `* 直近のユーザのポストから、botたんサンタからのクリスマスのプレゼントを提案すること` : ``) +
    `* 文字数は600文字以下にすること` +
    `\n\n${careNarrativeRules(true, [
      "お祝いの文章なので、つらい話には触れないこと。" + (isChristmas ? "病気や悩みを、プレゼントの理由や題材にしないこと。" : ""),
    ])}\n${extra}\n` +
    `---以下、ユーザ情報---` +
    `* ユーザ名: ${userinfo.follower.displayName ?? ""}` +
    `* 記念日: ${userinfo.anniversary?.map(item => item.names.ja).join(", ")}` +
    `* 1年前のユーザのポスト: ${userinfo.lastYearPosts?.[0] ?? "なし"}` +
    `* 直近のユーザのポスト: ${userinfo.posts ?? "なし"}` :
    `Today is an anniversary. Celebrate the user to the fullest!` +
    `**Please output in ${userinfo.langStr}**` +
    `Celebration Rules:` +
    `* Call the user name.` +
    `* If the anniversary is a common one (New Year's Day, New Year's Eve, etc.), briefly explain the origin of the anniversary.` +
    `* If there are two or more anniversaries, mention each one.` +
    LAST_YEAR_POST_RULE_EN +
    (isChristmas ? `* Use the user's recent posts to suggest a Christmas gift from bot tan Santa.` : ``) +
    `* Output should be no longer than 600 characters.` +
    `\n\n${careNarrativeRules(false, [
      "This is a celebration, so do not bring up the painful topic." + (isChristmas ? " Never use an illness or a worry as the reason for, or the theme of, the gift." : ""),
    ])}\n${extra}\n` +
    `---User Information Below---` +
    `* User Name: ${userinfo.follower.displayName ?? ""}` +
    `* Anniversary: ${userinfo.anniversary?.map(item => item.names.en).join(", ")}` +
    `* User Posts from a Year Ago: ${userinfo.lastYearPosts?.[0] ?? "None"}` +
    `* User Recent Posts: ${userinfo.posts ?? "None"}`
    ;
}
