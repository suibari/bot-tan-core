import { PartListUnion, Type } from "@google/genai";
import { SYSTEM_INSTRUCTION, safeFetch } from "@bsky-affirmative-bot/shared-configs";
import { UserInfoGemini, GeminiScore } from "@bsky-affirmative-bot/shared-configs";
import { generateContentForFeature } from "./routedGeneration.js";


type GeminiJudgeResult = {
  result: boolean;
  comment: string;
}

/**
 * 拡散してよい投稿か。つらい話の告白を拡散すると、本人が思っていたより遠くの人にまで届いてしまう。
 * 断るときは無反応のまま（本人には何も返さない）。
 */
export async function judgeCheerSubject(userinfo: UserInfoGemini) {
  const SCHEMA_CHECKCHEER = {
    type: Type.ARRAY,
    items: {
      type: Type.OBJECT,
      properties: {
        result: {
          type: Type.BOOLEAN,
        },
        comment: {
          type: Type.STRING,
        }
      },
      propertyOrdering: ["result", "comment"],
    }
  }

  const prompt =
    `
以下のユーザのポストおよび画像を拡散してよいかどうか、ジャッジを行ってください。
resultに、拡散してよいならtrue, 拡散NGならfalseを出力してください。
commentには、そう判断した理由を出力してください。
ジャッジのポイントは以下です。
* イラスト、音楽、ブログ、撮影した写真のほか、チーム活動やコミュニティ（Discordサーバーなど）の宣伝・紹介などの活動が含まれており、「ユーザの創作活動やコミュニティ活動の拡散」という目的にあっているか
* 上記内容（創作活動・チーム活動・コミュニティの紹介など）のないポストはNG
* イラストで、あまりに直接的なR-18はNG(微エロくらいはOK)
* 政治宗教などの活動はNG
* 病気・障害・死別などのつらい題材を扱った**作品**（闘病記の漫画、体験をもとにした曲やエッセイなど）はOK。題材が重いことを理由にNGにしない
* 作品や活動の紹介ではなく、本人のつらい気持ちや体調の**告白そのものが主題**のポストはNG。作品の告知の中で、つらかったことに触れているだけならOK
-----この下がユーザのポストです-----
ユーザ名: ${userinfo.follower.displayName}
文章: ${userinfo.posts?.[0] || ""}`;

  const contents: PartListUnion = [prompt];
  if (userinfo?.image) {
    for (const img of userinfo.image) {
      const response = await safeFetch(img.image_url);
      const imageArrayBuffer = await response.arrayBuffer();
      const base64ImageData = Buffer.from(imageArrayBuffer).toString("base64");
      contents.push({
        inlineData: {
          mimeType: img.mimeType,
          data: base64ImageData,
        }
      });
    }
  }
  const response = await generateContentForFeature("BSKY_CHEER_SUBJECT", {
    contents,
    config: {
      responseMimeType: "application/json",
      responseSchema: SCHEMA_CHECKCHEER,
    }
  });
  const result = JSON.parse(response.text || "") as GeminiJudgeResult[];

  // Geminiリクエスト数加算


  return result[0];
}
