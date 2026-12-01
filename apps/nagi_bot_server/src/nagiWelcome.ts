/**
 * Nagi へ初めて投稿した人へのようこそ。
 *
 * 初投稿への返信にだけ、通常の返信のあとへ名前入りのお礼のひと言を LLM で足し（createNagiReply）、
 * リアクションはようこそ系のカスタム絵文字にする（nagiAutoReaction の welcome）。
 *
 * 「初投稿」は、その人の投稿（返信・ブログ記事・3行日記・削除済みを含む）のうち、
 * この投稿より前に書かれたものが AppView に1件も無いこと。導入時点で投稿のある既存ユーザーには
 * 何も起きない。返信ジョブを処理する時点で2件目が届いていても、作成時刻で比べるので
 * 1件目は初投稿のまま、2件目は初投稿にならない。
 */
import { db, nagiPosts } from "@bsky-affirmative-bot/database";
import { generateNagiWelcome } from "@bsky-affirmative-bot/bot-brain";
import { BLUEMOJI_NAME_RE } from "@bsky-affirmative-bot/nagi-lexicon";
import { and, eq, lt, ne } from "drizzle-orm";

type WelcomeJob = {
  sourceUri: string;
  authorDid: string;
  createdAt: Date;
  recordJson: unknown;
};

/** 比べる基準の時刻。レコードの createdAt が読めなければジョブを積んだ時刻にする。 */
export function welcomeReferenceTime(job: Pick<WelcomeJob, "createdAt" | "recordJson">) {
  const raw = (job.recordJson as { createdAt?: unknown } | null)?.createdAt;
  const parsed = typeof raw === "string" ? new Date(raw) : undefined;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : job.createdAt;
}

export async function isNagiFirstPost(job: WelcomeJob): Promise<boolean> {
  if (job.authorDid === process.env.NAGI_BOT_DID) return false;
  const [earlier] = await db
    .select({ uri: nagiPosts.uri })
    .from(nagiPosts)
    .where(
      and(
        eq(nagiPosts.did, job.authorDid),
        ne(nagiPosts.uri, job.sourceUri),
        lt(nagiPosts.recordCreatedAt, welcomeReferenceTime(job)),
      ),
    )
    .limit(1);
  return !earlier;
}

/** 判定に失敗したらようこそを諦める（返信そのものは止めない）。 */
export async function detectNagiWelcome(job: WelcomeJob): Promise<boolean> {
  try {
    const welcome = await isNagiFirstPost(job);
    if (welcome) console.info("[nagi-welcome]", { event: "first_post", sourceUri: job.sourceUri });
    return welcome;
  } catch (error) {
    console.warn(`[WARN][NAGI][WELCOME] first post check failed for ${job.sourceUri}:`, error);
    return false;
  }
}

/**
 * 生成に失敗したときの名前入りの定型文。言語は返信と同じ判定（日本語以外は英語）。
 * 名前が無ければ呼びかけを省く。
 */
export function fallbackNagiWelcomeLine(name: string, langCode: string) {
  const trimmed = name.trim();
  if (langCode === "ja") {
    return trimmed
      ? `あと、${trimmed}、Nagiに来てくれてありがとう！これからもよろしくね`
      : "あと、Nagiに来てくれてありがとう！これからもよろしくね";
  }
  return trimmed
    ? `Also, ${trimmed}, thank you for coming to Nagi! I'm really glad you're here.`
    : "Also, thank you for coming to Nagi! I'm really glad you're here.";
}

/**
 * 返信のあとへ足すひと言を作る。LLM で名前入りに書かせ（bot_brain の generateNagiWelcome）、
 * 壊れていたら名前入りの定型文にする。ここで投げると返信ごと再試行になるので投げない。
 */
export async function createNagiWelcomeLine(input: {
  name: string;
  langCode: string;
  langName: string;
  reply: string;
}): Promise<string> {
  const name = input.name.trim();
  if (name) {
    try {
      return await generateNagiWelcome({ name, langName: input.langName, reply: input.reply });
    } catch (error) {
      console.warn("[WARN][NAGI][WELCOME] generation failed, using the fallback line:", error);
    }
  }
  return fallbackNagiWelcomeLine(name, input.langCode);
}

/** 返信本文のあとへ空行を挟んでひと言を足す。 */
export function appendNagiWelcome(comment: string, line: string) {
  const body = comment.trimEnd();
  return body ? `${body}\n\n${line}` : line;
}

const WELCOME_NAME_RE = /^:(welcome|youkoso|yokoso)(_\d+)?:$/i;
const WELCOME_TEXT_RE = /ようこそ|welcome/i;

/**
 * ようこそ系の絵文字か。名前か、画像に書かれた文字（search_text の1行目）か alt で見る。
 * 連想語（3行目以降）は見ない。「おかえり」にも「歓迎」が付いているので広すぎる。
 */
export function isWelcomeEmoji(emoji: {
  name: string;
  alt: string | null;
  searchText: string | null;
}) {
  if (!BLUEMOJI_NAME_RE.test(emoji.name)) return false;
  const writtenText = (emoji.searchText ?? "").split("\n")[0] ?? "";
  return (
    WELCOME_NAME_RE.test(emoji.name) ||
    WELCOME_TEXT_RE.test(writtenText) ||
    WELCOME_TEXT_RE.test(emoji.alt ?? "")
  );
}
