import { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { extractJSON, generateSingleResponseJSON } from "./util.js";
import { withNarrativeCareGuard } from "./careGuard.js";
import { careNarrativeRules } from "./careRules.js";
import type { MemorySongCandidate } from "./memorySong.js";

type GeminiRecommendation = [
  {
    title: string;
    artist: string;
    comment: string;
  }
]

export async function generateRecommendedSong(
  userinfo: UserInfoGemini,
  groundedSong?: Pick<MemorySongCandidate, "title" | "artist">,
) {
  const japanese = userinfo.langStr === "日本語";
  type Recommendation = { title: string; artist: string; comment: string };
  const write = (correction?: string) =>
    generateSingleResponseJSON<Recommendation>(
      PROMPT_DJ(userinfo, groundedSong, correction),
      userinfo,
      (text) => {
        const result = extractJSON(text) as GeminiRecommendation;
        const song = Array.isArray(result) ? result[0] : (result as any);
        if (!song || !song.title || !song.artist) {
          throw new Error("Invalid DJ song recommendation JSON structure");
        }
        return {
          // 記憶と YouTube で確認済みの曲があるとき、LLM の表記で上書きしない。
          title: groundedSong?.title ?? song.title,
          artist: groundedSong?.artist ?? song.artist,
          comment: song.comment || "お気に入りの曲を選んだよ！"
        };
      },
      "BSKY_RECOMMENDED_SONG"
    );

  try {
    return await withNarrativeCareGuard<Recommendation>({
      route: "recommended_song",
      japanese,
      generate: write,
      mapText: (song, fn) => ({
        ...song,
        comment: fn(song.comment) || (japanese ? "この曲を選んだよ。ゆっくり聴いてね。" : "I picked this song for you. Take it easy and enjoy."),
      }),
    });
  } catch (e) {
    console.error("[ERROR] Failed to generate recommended song after retries:", e);
    return groundedSong
      ? {
          ...groundedSong,
          comment: userinfo.langStr === "日本語"
            ? "記憶に残っていた曲から、今のリクエストに合いそうな一曲を選んだよ！"
            : "I picked a verified song from my memory that fits your request!",
        }
      : {
          title: "",
          artist: "",
          comment: "ごめんね、実在を確認できる曲を見つけられなかったよ。",
        };
  }
}

const PROMPT_DJ = (
  userinfo: UserInfoGemini,
  groundedSong?: Pick<MemorySongCandidate, "title" | "artist">,
  correction?: string,
) => {
  const requestPost = userinfo.posts?.[0];
  const japanese = userinfo.langStr === "日本語";
  const care = `${careNarrativeRules(japanese)}${correction ? `\n\n${correction}` : ""}`;
  // 書き直しでは過去の投稿を外す。リクエストそのものは、選曲に要るので残す。
  const pastPosts = (!correction && userinfo.posts && userinfo.posts.length > 1) ? userinfo.posts?.slice(1) : undefined;
  const groundedRuleJa = groundedSong
    ? `\n* 選曲は検証済みの「${groundedSong.title}」/ ${groundedSong.artist} に固定し、titleとartistを一字も変えないでください。`
    : "";
  const groundedRuleEn = groundedSong
    ? `\n* Use the verified song "${groundedSong.title}" by ${groundedSong.artist}. Copy title and artist exactly.`
    : "";

  return userinfo.langStr === "日本語" ?
    `以下のユーザが流す曲をリクエストしています。
ユーザの指定する雰囲気に合った曲を選曲してあげてください。
以下のJSON形式で出力してください。
\`\`\`json
[
  {
    "title": "曲名",
    "artist": "アーティスト名",
    "comment": "コメント"
  }
]
\`\`\`

# ルール
* 実在しない曲は挙げてはいけません
* titleに曲名、artistにアーティスト名を、正確に出力してください
* commentには選曲に関するあなたのコメントを出力してください
* 選曲の際には過去のユーザのポストも参考にしてください: ${pastPosts ?? "（なし）"}
${groundedRuleJa}

${care}
-----この下がユーザからのリクエストです-----
ユーザ名: ${userinfo.follower.displayName}
リクエスト: ${requestPost}
` :
    `The following user is requesting a song.
Please select a song that matches the atmosphere the user specifies.
Please output in the following JSON format.
\`\`\`json
[
  {
    "title": "Song Title",
    "artist": "Artist Name",
    "comment": "Comment"
  }
]
\`\`\`

# Rules
If the user mentions any anime or game references, please choose a song related to those.
Do not suggest any songs that do not actually exist.
When choosing songs, please refer to past user posts: ${pastPosts ?? "(none)"}
The output should be in ${userinfo.langStr}.
${groundedRuleEn}

${care}
-----Below is the user's request-----  
Username: ${userinfo.follower.displayName}  
Request: ${requestPost}
`;
};
