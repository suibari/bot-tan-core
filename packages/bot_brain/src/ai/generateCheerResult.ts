import { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";
import { generateSingleResponse } from "./util.js";

/** 該当する文を除いたら、何も残らなかったとき。 */
const CHEER_CARE_FALLBACK =
  "すてきな作品を見つけたよ！みんなもぜひ見てみてね💚\nI found something wonderful! Please take a look, everyone 💚";

/** つらい題材の作品も拡散する（オーナー決定）。紹介するのは作品であって、作者の体調や体験ではない。 */
const CHEER_CARE_RULES = [
  "つらい題材の作品は、絵や文章や音の見どころを紹介すること。作者本人の病気・体調・つらい体験を、宣伝の売りにしないこと。",
];

export async function generateCheerResult(userinfo: UserInfoGemini) {
  const result = await withNarrativeCareGuard<string>({
    route: "cheer",
    // 指示は日本語の1種類だけで、日英を並べて書かせる。
    japanese: true,
    generate: async (correction) => {
      const response = await generateSingleResponse(
        buildCheerPrompt(userinfo, correction), userinfo, "BSKY_CHEER_RESULT",
      );
      // AI出力のサニタイズ("-----"を含むときそれ以降の文字列を削除)
      return response?.split("-----")[0] ?? "";
    },
    mapText: (text, fn) => (text ? fn(text) || CHEER_CARE_FALLBACK : text),
  });

  // 末尾にハッシュタグを付与し返却
  const hashtag = userinfo.langStr === "日本語" ? " #全肯定応援団" : " #Bot-tanSquad";
  return result ? result + hashtag : "";
}

export const buildCheerPrompt = (userinfo: UserInfoGemini, correction?: string) =>
  `ユーザがポストおよび添付画像を拡散したがっています。
以下を他のBlueskyユーザ向けに宣伝してあげてください。
* ユーザのポスト内容のいいところや見るべきポイント
* 画像のいいところや見るべきポイント
日本語と、それを訳した英語を並べて回答を生成してください。
悪い内容は含まず、全肯定のスタンスで宣伝してください。
ハッシュタグについては言及しないでください。

${careNarrativeRules(true, CHEER_CARE_RULES)}
${correction ? `\n${correction}\n` : ""}
以下がユーザ名およびポストです。
-----
ユーザ名: ${userinfo.follower.displayName}
ポスト内容: ${userinfo.posts || ""}
`;
