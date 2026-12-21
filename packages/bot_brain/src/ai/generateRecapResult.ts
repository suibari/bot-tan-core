
import { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { generateSingleResponse } from "./util.js";
import { isCareContext, isSeriousCare, withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules, careOmittedRule } from "./careRules.js";

export async function generateRecapResult(userinfo: UserInfoGemini) {
  const japanese = userinfo.langStr === "日本語";
  return withNarrativeCareGuard({
    route: "recap",
    japanese,
    generate: async (correction) => {
      // 深刻な話は最初から渡さない。書き直しでは、痛みや落ち込みのような軽めの話も外す。
      const material = withoutCarePosts(userinfo, correction ? (text) => isCareContext([text]) : isSeriousCare);
      const omitted = JSON.stringify(material) !== JSON.stringify(userinfo);
      return (await generateSingleResponse(buildRecapPrompt(material, correction, omitted), material, "BSKY_RECAP")) ?? "";
    },
    mapText: (text, fn) =>
      fn(text) || (text && (japanese ? "今年もいっしょに過ごしてくれてありがとう！来年もよろしくね" : "Thank you for spending this year with me! See you next year.")),
  });
}

/** 1年のまとめは投稿が無いと書けないので、つらい話の投稿と言葉だけを外す。 */
export function withoutCarePosts(userinfo: UserInfoGemini, isCare: (text: string) => boolean): UserInfoGemini {
  return {
    ...userinfo,
    postOnMonth: userinfo.postOnMonth?.map((posts) => posts.filter((post) => !isCare(post))),
    topWords: userinfo.topWords?.filter((word) => !isCare(word)),
  };
}

export const buildRecapPrompt = (userinfo: UserInfoGemini, correction?: string, omitted = false) => {
  const extra = correction ? `\n${correction}\n` : "";
  return userinfo.langStr === "日本語" ?
    `ユーザの今年の振り返りをしてください。
振り返り結果は以下の要素に基づいて生成してください。
* ユーザの1月～12月の月ごとのポストの総括
* ユーザがよく使う言葉 (特徴的な名詞をピックアップすること)
* ユーザがよく絡む相手 (全員の名前を挙げること)
* 今年の総括から言える、来年の抱負
# ルール
* 悪い内容は含まず、全肯定のスタンスで振り返りしてください
* 出力する文字数は1000文字以内とします

${careNarrativeRules(true, [
  "つらい話が多い月は、その月のほかの話題を選ぶこと。無ければその月は書かなくてよい。",
  "病気や症状を表す言葉を「よく使う言葉」に選ばないこと。来年の抱負に、治すことや、つらさに耐えることを掲げないこと。",
  ...(omitted ? [careOmittedRule(true)] : []),
])}
${extra}
以下がユーザ名およびポスト、いいねしたポストです。
-----
ユーザ名: ${userinfo.follower.displayName}
1月のポスト内容: ${userinfo.postOnMonth?.[0] || ""}
2月のポスト内容: ${userinfo.postOnMonth?.[1] || ""}
3月のポスト内容: ${userinfo.postOnMonth?.[2] || ""}
4月のポスト内容: ${userinfo.postOnMonth?.[3] || ""}
5月のポスト内容: ${userinfo.postOnMonth?.[4] || ""}
6月のポスト内容: ${userinfo.postOnMonth?.[5] || ""}
7月のポスト内容: ${userinfo.postOnMonth?.[6] || ""}
8月のポスト内容: ${userinfo.postOnMonth?.[7] || ""}
9月のポスト内容: ${userinfo.postOnMonth?.[8] || ""}
10月のポスト内容: ${userinfo.postOnMonth?.[9] || ""}
11月のポスト内容: ${userinfo.postOnMonth?.[10] || ""}
12月のポスト内容: ${userinfo.postOnMonth?.[11] || ""}
ユーザがよく使う言葉: ${userinfo.topWords || ""}
ユーザがよく絡む相手: ${userinfo.followersFriend?.flat().map(follower => follower.profile.displayName).join(", ") || ""}
` :
    `Please provide a year-in-review for the user.
Generate the review results based on the following elements:
* Summary of the user's posts this year
* Words the user frequently uses (mention the most characteristic words)
* People the user frequently interacts with (mention all of them)
* Resolutions for next year by summary of this year
# Rules
* Do not include negative content; analyze from a fully positive stance.
* The text should be 2000 characters or less.

${careNarrativeRules(false, [
  "For a month that was mostly painful, choose another topic from that month, or leave the month out.",
  "Never pick a word for an illness or symptom as a frequently used word. Never make healing or enduring pain a resolution for next year.",
  ...(omitted ? [careOmittedRule(false)] : []),
])}
${extra}
Below are the user name, posts, and posts they liked.
-----
Username: ${userinfo.follower.displayName}
January Post: ${userinfo.postOnMonth?.[0] || ""}
February Post: ${userinfo.postOnMonth?.[1] || ""}
March Post: ${userinfo.postOnMonth?.[2] || ""}
April Post: ${userinfo.postOnMonth?.[3] || ""}
May Post: ${userinfo.postOnMonth?.[4] || ""}
June Post: ${userinfo.postOnMonth?.[5] || ""}
July Post: ${userinfo.postOnMonth?.[6] || ""}
August Post: ${userinfo.postOnMonth?.[7] || ""}
September Post: ${userinfo.postOnMonth?.[8] || ""}
October Post: ${userinfo.postOnMonth?.[9] || ""}
November post: ${userinfo.postOnMonth?.[10] || ""}
December post: ${userinfo.postOnMonth?.[11] || ""}
Words frequently used by the user: ${userinfo.topWords || ""}
People the user frequently interacts with: ${userinfo.followersFriend?.flat().map(follower => follower.profile.displayName).join(", ") || ""}
`};
