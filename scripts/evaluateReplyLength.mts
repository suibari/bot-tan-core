/**
 * Nagi の返事の長さ設定（replyLength）を、本番と同じ Ollama のモデルで実際に振らせて比べる。
 *
 * 投稿はしない。肯定返信（generateAffirmativeWord と同じ組み立て）と会話返信（conversation）を、
 * 長さの段階ごとに同じ投稿で生成し、文字数・文数と本文を出す。切り詰めは Nagi の送信経路と同じ
 * `limitReplyLength` を通した後の本文で数える（切る前の文数も出す）。
 *
 * 使い方:
 *   pnpm reply:length -- --levels=short,normal,long --n=1
 *   pnpm reply:length -- --levels=baseline --n=1     # 長さを渡さない（今の本番と同じ）
 *   pnpm reply:length -- --out=/tmp/reply-length.json
 *
 * 1回の出力で決めないこと。temperature は 0 ではないので --n で複数回振る。
 */
import { writeFile } from "node:fs/promises";
import type { UserInfoGemini } from "@bsky-affirmative-bot/shared-configs";
import { generateSingleResponseWithScore } from "../packages/bot_brain/src/ai/util.js";
import {
  buildAffirmativeInstructions,
  buildAffirmativeUserPost,
} from "../packages/bot_brain/src/ai/generateAffirmativeWord.js";
import { conversation } from "../packages/bot_brain/src/ai/conversation.js";
import * as replyLengthModule from "../packages/bot_brain/src/ai/replyLength.js";

type Level = "baseline" | "short" | "normal" | "long";

const { countSentences, limitReplyLength } = replyLengthModule as {
  countSentences: (text: string) => number;
  limitReplyLength: (text: string, length?: string) => string;
};

const POSTS: { id: string; mode: "affirmative" | "conversation"; text: string }[] = [
  { id: "short", mode: "affirmative", text: "今日はカレー作った！" },
  {
    id: "hobby",
    mode: "affirmative",
    text: "週末ずっと積んでたプラモ組んでた。ガンプラのRGって細かすぎて目がしぱしぱするけど、パーツがはまる瞬間が気持ちよすぎる。あと2体残ってる",
  },
  {
    id: "work",
    mode: "affirmative",
    text: "新しいプロジェクトのリーダーを任された。正直不安のほうが大きいけど、チームのみんなが頼りになる人たちなので、自分は調整役に徹しようと思う。来週キックオフ。",
  },
  {
    id: "heavy",
    mode: "affirmative",
    text: "最近ずっと眠れない。仕事のことを考えると夜中に目が覚めて、そのまま朝になる。誰かに相談したほうがいいのはわかってるんだけど、うまく言葉にできない",
  },
  {
    id: "long",
    mode: "affirmative",
    text: "今日は朝から近所の公園まで散歩して、帰りにパン屋で焼きたてのクロワッサンを買った。午後は図書館で前から読みたかった本を借りて、夕方は友達と電話で一時間くらい話した。何も特別なことはしてないけど、こういう一日がいちばん好きかもしれない。明日からまた仕事だけど、なんとかなりそう。",
  },
  { id: "chat", mode: "conversation", text: "botたんって休みの日は何してるの？" },
  { id: "chat2", mode: "conversation", text: "最近寒くなってきたね。こたつ出した？" },
];

function argValue(name: string, fallback: string) {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? fallback;
}

function userinfoFor(text: string, level: Level): UserInfoGemini {
  return {
    follower: { did: "did:plc:probe", handle: "probe.example", displayName: "すいばり" },
    posts: [text],
    langStr: "日本語",
    ...(level === "baseline" ? {} : { replyLength: level }),
  } as UserInfoGemini;
}

async function generate(post: (typeof POSTS)[number], level: Level) {
  const userinfo = userinfoFor(post.text, level);
  if (post.mode === "conversation") {
    const result = await conversation({ ...userinfo, history: [], isSubscriber: true } as UserInfoGemini);
    return result.text_bot ?? "";
  }
  const result = await generateSingleResponseWithScore(
    {
      instructions: await buildAffirmativeInstructions(userinfo),
      userPost: buildAffirmativeUserPost(userinfo),
    },
    userinfo,
    {},
    { maxTextLength: 1_000 },
  );
  return result?.comment ?? "";
}

async function main() {
  const levels = argValue("levels", "short,normal,long").split(",") as Level[];
  const times = Number(argValue("n", "1")) || 1;
  const out = argValue("out", "");
  console.log(`model=${process.env.OLLAMA_MODEL ?? "(未設定)"} levels=${levels.join(",")} n=${times}\n`);

  const rows: Record<string, unknown>[] = [];
  for (const level of levels) {
    for (const post of POSTS) {
      for (let attempt = 1; attempt <= times; attempt++) {
        const startedAt = Date.now();
        try {
          const raw = await generate(post, level);
          const text = level === "baseline" ? raw : limitReplyLength(raw, level);
          const row = {
            level,
            post: post.id,
            mode: post.mode,
            attempt,
            ms: Date.now() - startedAt,
            rawChars: [...raw].length,
            rawSentences: countSentences(raw),
            chars: [...text].length,
            sentences: countSentences(text),
            trimmed: text !== raw,
            text,
          };
          rows.push(row);
          console.log(
            `--- [${level}] ${post.id} #${attempt} ${row.chars}字/${row.sentences}文` +
              (row.trimmed ? `（切る前 ${row.rawChars}字/${row.rawSentences}文）` : "") +
              ` ${row.ms}ms`,
          );
          console.log(text);
          console.log("");
        } catch (error) {
          console.error(`--- [${level}] ${post.id} #${attempt} 失敗:`, error instanceof Error ? error.message : error);
        }
      }
    }
  }

  console.log("=== 段階ごとの平均 ===");
  for (const level of levels) {
    const subset = rows.filter((row) => row.level === level);
    if (!subset.length) continue;
    const avg = (key: string) =>
      (subset.reduce((sum, row) => sum + Number(row[key]), 0) / subset.length).toFixed(1);
    const trimmed = subset.filter((row) => row.trimmed).length;
    console.log(`${level}: ${avg("chars")}字 / ${avg("sentences")}文（切り詰め ${trimmed}/${subset.length}件）`);
  }
  if (out) await writeFile(out, JSON.stringify(rows, null, 2));
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
