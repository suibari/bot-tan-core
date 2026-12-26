import {
  db,
  nagiBotReplyJobs,
  nagiChannels,
  nagiEmojiComments,
  nagiEmojis,
  nagiModerationDecisions,
  nagiNews,
  nagiNewsApprovals,
  nagiNotifications,
  nagiPosts,
  nagiProfiles,
  nagiTranslations,
  nagiZenkatsuCommentJobs,
  nagiZenkatsuSubmissions,
} from "@bsky-affirmative-bot/database";
import { createHash } from "node:crypto";
import { BLUEMOJI_ITEM, NAGI } from "@bsky-affirmative-bot/nagi-lexicon";
import { EMOJI_REJECTED_LABEL } from "../services/emoji.js";
import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { config } from "../config.js";
import {
  MODERATION_WAKE_CHANNEL,
  listenIndexer,
  notifyIndexer,
} from "../indexerRequests.js";
import { startZenkatsuComment } from "../services/zenkatsuComment.js";
import { startEnglishPrewarm } from "../services/translation.js";
import {
  allowOverrideApplies,
  emojiAssetUrl,
  evaluateModerationInput,
  exhaustedInputEvaluation,
  moderationEnabled,
  moderationSubject,
  MODERATION_RULE_VERSION,
  type ModerationDecision,
  type ModerationEvaluation,
  type ModerationInput,
  type ModerationPurpose,
} from "../services/moderation/index.js";
import {
  notifyDecision,
  recordModerationFailure,
  recordModerationSuccess,
} from "../services/moderation/notify.js";
import {
  TransientModerationError,
  TransientModerationInputError,
} from "../services/moderation/openai.js";
import {
  ModerationRetryLedger,
  MODERATION_MAX_RETRIES,
  moderationRetryKey,
} from "./moderationRetry.js";

/**
 * モデレーション判定を取り込みと非同期に走らせるワーカー。
 *
 * 判定は絶対に取り込み・投稿・botたんの返信を待たせない、というのが最優先の要件。
 * そのため applyMutation は OpenAI を一切呼ばず、`moderation_version IS NULL`
 * （＝判定待ち）のまま行を投影して即コミットする。ここがその行を後から拾う。
 *
 * embeddingWorker と同じく専用のジョブ表は持たない。NULL 列のスキャンにすることで
 * 「新規」「既存バックフィル」「編集で NULL に戻された行」がすべて同じ経路に乗る。
 *
 * その代償として、判定できない行は放っておくと永久に上位へ居座る（fetchBatch は
 * indexed_at DESC の上位 BATCH_SIZE 件しか見ない）。そこで「この1件の入力が取れない」
 * 失敗だけは retries 台帳で回数と間隔を管理し、予算を使い切ったら reject-invalid で
 * 決着させる。台帳はメモリのみ（moderationRetry.ts）。
 */

const BATCH_SIZE = 8;
/**
 * 同時実行数。バックフィルをやめて判定待ちが常に少数になったので、レート制限に
 * 当たらないことを優先して低く抑える（開発環境で 429 に当たった経緯がある）。
 */
const CONCURRENCY = 2;
const BUSY_INTERVAL_MS = 1_000;
const IDLE_INTERVAL_MS = 5_000;
/** 連続失敗時のバックオフ。1回目から30秒で、失敗のたびに倍にして15分で頭打ち。 */
const MIN_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;

/**
 * 次の周回までの待ち時間。サーバが Retry-After を返していればそれを優先し、
 * 無ければ連続失敗回数の指数バックオフにする。
 */
export function moderationBackoffMs(
  consecutiveFailures: number,
  retryAfterMs?: number,
): number {
  if (retryAfterMs && retryAfterMs > 0)
    return Math.min(retryAfterMs, MAX_BACKOFF_MS);
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(MIN_BACKOFF_MS * 2 ** Math.min(exponent, 10), MAX_BACKOFF_MS);
}

let running = false;
let wakeUp: (() => void) | undefined;

/**
 * 入力取得に失敗した item の再試行台帳。メモリに置く理由は moderationRetry.ts を参照。
 * 再起動で忘れた場合は予算が振り出しに戻るだけで、判定そのものは正しく走る。
 */
const retries = new ModerationRetryLedger();

/** cid を持たない行の冪等キー。内容が変われば変わり、内容そのものは復元できない。 */
const contentKey = (...parts: Array<string | null | undefined>): string =>
  createHash("sha256")
    .update(parts.map((part) => part ?? "").join("\n"))
    .digest("hex");

/** 判定待ちの1件。 */
type Pending = {
  uri: string;
  cid: string;
  did: string;
  collection: string;
  input: ModerationInput;
};

type Source = {
  name: string;
  fetchBatch(limit: number): Promise<Pending[]>;
};

const sources: Source[] = [
  {
    name: "posts",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiPosts.uri,
          cid: nagiPosts.cid,
          did: nagiPosts.did,
          recordJson: nagiPosts.recordJson,
        })
        .from(nagiPosts)
        .where(
          and(isNull(nagiPosts.moderationVersion), isNull(nagiPosts.deletedAt)),
        )
        .orderBy(desc(nagiPosts.indexedAt))
        .limit(limit);
      return rows.flatMap((r) => {
        const input = moderationSubject(NAGI.post, r.recordJson, r.did);
        return input
          ? [{ ...r, collection: NAGI.post, input }]
          : // record_json が無い行（旧データ・tombstone）は判定材料が無いので対象外にする。
            [];
      });
    },
  },
  {
    name: "profiles",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          did: nagiProfiles.did,
          displayName: nagiProfiles.displayName,
          description: nagiProfiles.description,
          avatarCid: nagiProfiles.avatarCid,
        })
        .from(nagiProfiles)
        .where(isNull(nagiProfiles.moderationVersion))
        .orderBy(desc(nagiProfiles.indexedAt))
        .limit(limit);
      return rows.map((r) => ({
        uri: `at://${r.did}/${NAGI.profile}/self`,
        // プロフィール行は cid を持たないので、内容のハッシュを冪等キーにする。
        // 生の表示名・自己紹介を decisions 表へ書かないためハッシュにしている
        // （PDS が真実源で、判定記録に本文は残さない方針）。
        cid: contentKey(r.displayName, r.description, r.avatarCid),
        did: r.did,
        collection: NAGI.profile,
        input: moderationSubject(
          NAGI.profile,
          {
            displayName: r.displayName,
            description: r.description,
            avatar: r.avatarCid ? { ref: { $link: r.avatarCid } } : undefined,
          },
          r.did,
        )!,
      }));
    },
  },
  {
    name: "channels",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiChannels.uri,
          cid: nagiChannels.cid,
          did: nagiChannels.did,
          name: nagiChannels.name,
          description: nagiChannels.description,
          bannerCid: nagiChannels.bannerCid,
        })
        .from(nagiChannels)
        .where(
          and(
            isNull(nagiChannels.moderationVersion),
            isNull(nagiChannels.deletedAt),
          ),
        )
        .orderBy(desc(nagiChannels.indexedAt))
        .limit(limit);
      return rows.map((r) => ({
        uri: r.uri,
        cid: r.cid,
        did: r.did,
        collection: NAGI.channel,
        input: moderationSubject(
          NAGI.channel,
          {
            name: r.name,
            description: r.description,
            banner: r.bannerCid ? { ref: { $link: r.bannerCid } } : undefined,
          },
          r.did,
        )!,
      }));
    },
  },
  {
    name: "emojis",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiEmojis.uri,
          cid: nagiEmojis.cid,
          did: nagiEmojis.did,
          name: nagiEmojis.name,
          alt: nagiEmojis.alt,
          formats: nagiEmojis.formats,
        })
        .from(nagiEmojis)
        .where(isNull(nagiEmojis.moderationVersion))
        .orderBy(desc(nagiEmojis.indexedAt))
        .limit(limit);
      return rows.map((r) => {
        const rkey = r.uri.slice(r.uri.lastIndexOf("/") + 1);
        const asset = (r.formats as any)?.asset;
        return {
          uri: r.uri,
          cid: r.cid,
          did: r.did,
          collection: BLUEMOJI_ITEM,
          input: {
            ...moderationSubject(
              BLUEMOJI_ITEM,
              { name: r.name, alt: r.alt },
              r.did,
            )!,
            // 資産は blob と inline bytes の両方があり、どちらも同じ配信URLに出る。
            imageUrls: emojiAssetUrl(r.did, rkey, r.cid, asset?.mediaType),
          },
        };
      });
    },
  },
  {
    name: "news",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiNews.uri,
          cid: nagiNews.cid,
          did: nagiNews.did,
          titleJa: nagiNews.titleJa,
          sourceName: nagiNews.sourceName,
          imageUrl: nagiNewsApprovals.snapshotImageUrl,
        })
        .from(nagiNews)
        // OGP画像はレコードに無く、掲載時のスナップショットにだけある。
        // 即時掲載では承認行を作ったあとに判定し直す（userNewsSubmissions）。
        .leftJoin(
          nagiNewsApprovals,
          and(
            eq(nagiNewsApprovals.newsUri, nagiNews.uri),
            eq(nagiNewsApprovals.newsCid, nagiNews.cid),
          ),
        )
        .where(
          and(isNull(nagiNews.moderationVersion), isNull(nagiNews.deletedAt)),
        )
        .orderBy(desc(nagiNews.indexedAt))
        .limit(limit);
      return rows.map((r) => ({
        uri: r.uri,
        cid: r.cid,
        did: r.did,
        collection: NAGI.news,
        input: {
          ...moderationSubject(
            NAGI.news,
            { titleJa: r.titleJa, sourceName: r.sourceName },
            r.did,
          )!,
          imageUrls: r.imageUrl?.startsWith("https://") ? [r.imageUrl] : [],
        },
      }));
    },
  },
  {
    // ゼンカツの「作者の意図」。札は定義済みのものしか出せないので、判定するのは意図だけ。
    name: "zenkatsu",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiZenkatsuSubmissions.uri,
          cid: nagiZenkatsuSubmissions.cid,
          did: nagiZenkatsuSubmissions.did,
          note: nagiZenkatsuSubmissions.note,
        })
        .from(nagiZenkatsuSubmissions)
        .where(
          and(
            isNull(nagiZenkatsuSubmissions.noteModerationVersion),
            isNotNull(nagiZenkatsuSubmissions.note),
            isNull(nagiZenkatsuSubmissions.deletedAt),
          ),
        )
        .orderBy(desc(nagiZenkatsuSubmissions.indexedAt))
        .limit(limit);
      return rows.map((r) => ({
        uri: r.uri,
        cid: r.cid,
        did: r.did,
        collection: NAGI.zenkatsu,
        input: moderationSubject(NAGI.zenkatsu, { note: r.note }, r.did)!,
      }));
    },
  },
  {
    // えもじずかんのコメント（docs/emoji-explanation-records.md 7.6節）。本文だけを見る。
    name: "emojiComments",
    async fetchBatch(limit) {
      const rows = await db
        .select({
          uri: nagiEmojiComments.uri,
          cid: nagiEmojiComments.cid,
          did: nagiEmojiComments.did,
          text: nagiEmojiComments.text,
        })
        .from(nagiEmojiComments)
        .where(isNull(nagiEmojiComments.moderationVersion))
        .orderBy(desc(nagiEmojiComments.indexedAt))
        .limit(limit);
      return rows.map((r) => ({
        uri: r.uri,
        cid: r.cid,
        did: r.did,
        collection: NAGI.emojiExplanationComment,
        input: moderationSubject(
          NAGI.emojiExplanationComment,
          { text: r.text },
          r.did,
        )!,
      }));
    },
  },
];

/** テスト用。指定した source の判定待ちを、ワーカーと同じ条件で引く。 */
export async function fetchPendingModeration(sourceName: string, limit = BATCH_SIZE) {
  const source = sources.find((candidate) => candidate.name === sourceName);
  if (!source) throw new Error(`Unknown moderation source: ${sourceName}`);
  return source.fetchBatch(limit);
}

/**
 * 意図の判定が済んだ提出に、総評ジョブを入れて即時生成を起こす。
 * 取り込み時は判定待ちなのでジョブを作っていない（未判定の文を LLM に渡さないため）。
 * 解除で判定し直した場合は既に総評があるので、onConflictDoNothing で二重に作らない。
 */
async function releaseZenkatsuComment(uri: string): Promise<void> {
  await db
    .insert(nagiZenkatsuCommentJobs)
    .values({ submissionUri: uri })
    .onConflictDoNothing();
  void startZenkatsuComment(uri);
}

/** 規約違反・入力不正と判断した投稿から、AppView 側の投影を落とす。 */
async function rejectPost(uri: string): Promise<void> {
  await db.transaction(async (tx) => {
    // PDS が真実源なので、本文・画像・record_json は AppView に残さない。
    // 既存投稿の編集が拒否された場合も旧本文を復活させず、最小の墓標だけ残す。
    await tx
      .update(nagiPosts)
      .set({
        text: "",
        facets: null,
        tags: null,
        langs: null,
        recordJson: null,
        embedImages: null,
        embedVideo: null,
        quoteUri: null,
        quoteCid: null,
        embedding: null,
        selfLabels: [],
        deletedAt: new Date(),
      })
      .where(eq(nagiPosts.uri, uri));
    await tx.delete(nagiTranslations).where(eq(nagiTranslations.postUri, uri));
    await tx
      .delete(nagiNotifications)
      .where(eq(nagiNotifications.subjectUri, uri));
    // まだ返信していないジョブは止める。投稿済みの返信は botたん自身のレコードなので
    // ここでは触らない（botたんの投稿は botたんの判定に従う）。
    await tx.delete(nagiBotReplyJobs).where(eq(nagiBotReplyJobs.sourceUri, uri));
  });
}

/** 判定結果を反映する。reject なら投影を落とし、それ以外はラベルを書く。テストからも呼ぶ。 */
export async function applyDecision(
  item: Pending,
  decision: ModerationDecision,
  labels: string[],
): Promise<void> {
  const reject = decision === "reject-policy" || decision === "reject-invalid";
  switch (item.collection) {
    case NAGI.post:
      if (reject) await rejectPost(item.uri);
      else
        await db
          .update(nagiPosts)
          .set({
            moderationLabels: labels,
            moderationVersion: MODERATION_RULE_VERSION,
          })
          .where(and(eq(nagiPosts.uri, item.uri), eq(nagiPosts.cid, item.cid)));
      return;
    case NAGI.profile:
      if (reject)
        await db.delete(nagiProfiles).where(eq(nagiProfiles.did, item.did));
      else
        await db
          .update(nagiProfiles)
          .set({
            moderationLabels: labels,
            moderationVersion: MODERATION_RULE_VERSION,
          })
          .where(eq(nagiProfiles.did, item.did));
      return;
    case NAGI.channel:
      if (reject)
        await db.delete(nagiChannels).where(eq(nagiChannels.uri, item.uri));
      else
        await db
          .update(nagiChannels)
          .set({
            moderationLabels: labels,
            moderationVersion: MODERATION_RULE_VERSION,
          })
          .where(
            and(eq(nagiChannels.uri, item.uri), eq(nagiChannels.cid, item.cid)),
          );
      return;
    case BLUEMOJI_ITEM:
      // 絵文字は reject でも行を消さない。消すと使われたリアクション・本文・通知まで
      // 表示から消えるため、印だけ書いて候補から外す（API-17）。
      await db
        .update(nagiEmojis)
        .set({
          moderationLabels: reject ? [EMOJI_REJECTED_LABEL] : labels,
          moderationVersion: MODERATION_RULE_VERSION,
        })
        .where(
          and(eq(nagiEmojis.uri, item.uri), eq(nagiEmojis.cid, item.cid)),
        );
      return;
    case NAGI.news:
      if (reject) await db.delete(nagiNews).where(eq(nagiNews.uri, item.uri));
      else
        await db
          .update(nagiNews)
          .set({
            moderationLabels: labels,
            moderationVersion: MODERATION_RULE_VERSION,
          })
          .where(and(eq(nagiNews.uri, item.uri), eq(nagiNews.cid, item.cid)));
      return;
    case NAGI.zenkatsu:
      // 却下でも提出（札と総評）は残す。落とすのは意図の文だけ。
      await db
        .update(nagiZenkatsuSubmissions)
        .set({
          ...(reject ? { note: null } : {}),
          noteModerationLabels: reject ? [] : labels,
          noteModerationVersion: MODERATION_RULE_VERSION,
        })
        .where(
          and(
            eq(nagiZenkatsuSubmissions.uri, item.uri),
            eq(nagiZenkatsuSubmissions.cid, item.cid),
          ),
        );
      // 意図の訳は意図と一緒に消す。通ったら投稿と同じく英訳を先に作っておく。
      if (reject)
        await db
          .delete(nagiTranslations)
          .where(eq(nagiTranslations.postUri, item.uri));
      else startEnglishPrewarm(item.uri);
      await releaseZenkatsuComment(item.uri);
      return;
    case NAGI.emojiExplanationComment:
      // 問題ありは label も reject も出さない（決定7。折りたたみもしない）。却下は印を付けるだけで、
      // 行も本文も消さない。本文を落とすと、照合で同じレコードを取り込み直すたびに戻ってしまい、
      // 運営の解除（判定待ちへ戻す）で判定し直す材料も無くなる。出さないことは表示条件が保証する。
      await db
        .update(nagiEmojiComments)
        .set({
          moderationLabels: reject ? [] : labels,
          moderationRejected: reject,
          moderationVersion: MODERATION_RULE_VERSION,
        })
        .where(
          and(
            eq(nagiEmojiComments.uri, item.uri),
            eq(nagiEmojiComments.cid, item.cid),
          ),
        );
      if (reject)
        await db
          .delete(nagiTranslations)
          .where(eq(nagiTranslations.postUri, item.uri));
      return;
  }
}

/**
 * 判定1件のログ。allow でも必ず1行出す。
 *
 * 出さないと「安全と判定された」のか「ワーカーが動いていない」のか区別できない。
 * 量は投稿ペースと同じなので、行あたりの情報を絞って1行に収める。
 */
function logDecision(
  item: Pending,
  decision: ModerationDecision,
  labels: string[],
  category: string,
  score: number,
  cached: boolean,
  elapsedMs: number,
): void {
  const rkey = item.uri.slice(item.uri.lastIndexOf("/") + 1);
  const parts = [
    `[moderation] ${decision}`,
    `${item.collection}/${rkey}`,
    labels.length ? `labels=${labels.join(",")}` : "",
    category ? `top=${category} ${score.toFixed(3)}` : "",
    cached ? "(cached)" : `${elapsedMs}ms`,
  ].filter(Boolean);
  const line = parts.join(" ");
  if (decision === "allow") console.log(line);
  else console.warn(line);
}

/** ニュースの見出しには語句リストを当てない（性教育などの記事で誤検知する）。 */
const moderationPurpose = (item: Pending): ModerationPurpose =>
  item.collection === NAGI.news ? "news" : "ingest";

/**
 * 判定を1件処理する。再試行したい失敗だけを投げ返す。
 *
 * exhausted が渡された場合は OpenAI を呼ばず、再試行を使い切った理由付きの
 * reject-invalid を通常の経路（decisions への記録 → Discord 通知 → 投影の削除）へ流す。
 */
/** 判定できなかったら外して済ませられる画像か。ニュースの OGP 画像だけが該当する。 */
function hasExternalNewsImage(item: Pending): boolean {
  return item.collection === NAGI.news && item.input.imageUrls.length > 0;
}

/**
 * 判定できなかったニュースの OGP 画像を承認行から外す。
 *
 * 「取れない」は「安全」ではない（配信元が OpenAI にだけ 404 を返す出し分けもありうる）
 * ので、見出しだけで通すなら画像は表示しない。外した URL と一致する行だけを更新し、
 * その間に掲載し直されて別の画像が入った行には触らない（そちらは判定待ちへ戻っている）。
 *
 * 投稿の添付画像（blob）はここに来ない。AppView 自身が配信するので、取れないのは
 * 壊れた blob か自前の障害で、後から表示されうる。従来どおり reject-invalid にする。
 */
async function dropUnjudgedNewsImage(
  item: Pending,
  reasons: string[],
): Promise<void> {
  const [imageUrl] = item.input.imageUrls;
  await db
    .update(nagiNewsApprovals)
    .set({ snapshotImageUrl: null })
    .where(
      and(
        eq(nagiNewsApprovals.newsUri, item.uri),
        eq(nagiNewsApprovals.newsCid, item.cid),
        eq(nagiNewsApprovals.snapshotImageUrl, imageUrl),
      ),
    );
  console.warn(
    `[moderationWorker] news ${item.uri}: image could not be judged, dropped it and judging the headline only: ${reasons.join(" / ").slice(0, 300)}`,
  );
}

async function judge(
  item: Pending,
  exhausted?: { error: Error; failures: number },
): Promise<void> {
  const startedAt = Date.now();
  // botたんの書き込みは判定しない（applyMutation が対象外にする）。ここは対象外にする前に
  // 判定待ちへ積まれた行の回収で、OpenAI へ送らず allow として片付ける。
  if (item.did === config.botDid) {
    await applyDecision(item, "allow", []);
    logDecision(item, "allow", [], "bot", 0, true, Date.now() - startedAt);
    return;
  }
  // 同じ内容を評価済みなら OpenAI を呼ばない。reconcile・再取り込み・
  // ワーカー再起動で同じ行を何度も課金対象にしないため。
  const [cached] = await db
    .select({
      cid: nagiModerationDecisions.cid,
      decision: nagiModerationDecisions.decision,
      labels: nagiModerationDecisions.labels,
      ruleVersion: nagiModerationDecisions.ruleVersion,
      override: nagiModerationDecisions.override,
      overrideCid: nagiModerationDecisions.overrideCid,
    })
    .from(nagiModerationDecisions)
    .where(eq(nagiModerationDecisions.uri, item.uri))
    .limit(1);

  // 運用者が Discord で解除した内容は、再試行切れでもルール版が上がっても判定し直さない。
  // ここを通さないと、解除で PDS から戻した投稿を同じ cid のキャッシュ判定で再び落とす。
  if (allowOverrideApplies(cached, item.cid)) {
    await applyDecision(item, "allow", []);
    logDecision(item, "allow", [], "override", 0, true, Date.now() - startedAt);
    return;
  }

  let decision: ModerationDecision;
  let labels: string[];
  let category = "";
  let score = 0;
  let reasons: string[] = [];

  // 再試行を使い切った item は、キャッシュの有無に関わらず今回の結果を確定させる。
  const reusedDecision =
    !exhausted &&
    cached?.cid === item.cid &&
    cached.ruleVersion === MODERATION_RULE_VERSION;
  if (reusedDecision) {
    decision = cached!.decision as ModerationDecision;
    labels = cached!.labels;
  } else {
    let evaluation: ModerationEvaluation = exhausted
      ? exhaustedInputEvaluation(exhausted.error, exhausted.failures)
      : await evaluateModerationInput(item.input, moderationPurpose(item));
    if (evaluation.decision === "reject-invalid" && hasExternalNewsImage(item)) {
      // ニュースの OGP 画像は配信元のもので、取れないのは配信元で消えたか壊れたか。
      // 記事ごと落とさず、判定できなかった画像を表示から外して見出しだけで判定し直す。
      // 外すのを先にコミットするので、判定し直しが 429 などで投げても、次周回は
      // 画像なしの入力で拾われる。
      await dropUnjudgedNewsImage(item, evaluation.reasons);
      item = { ...item, input: { ...item.input, imageUrls: [] } };
      evaluation = await evaluateModerationInput(item.input, moderationPurpose(item));
    }
    decision = evaluation.decision;
    labels = evaluation.labels;
    category = evaluation.highestCategory;
    score = evaluation.maxScore;
    reasons = evaluation.reasons;

    await db
      .insert(nagiModerationDecisions)
      .values({
        uri: item.uri,
        cid: item.cid,
        did: item.did,
        collection: item.collection,
        decision,
        labels,
        category: category || null,
        score,
        ruleVersion: MODERATION_RULE_VERSION,
      })
      .onConflictDoUpdate({
        target: nagiModerationDecisions.uri,
        set: {
          cid: item.cid,
          decision,
          labels,
          category: category || null,
          score,
          ruleVersion: MODERATION_RULE_VERSION,
          updatedAt: new Date(),
        },
      });

    await notifyDecision({
      decision,
      collection: item.collection,
      uri: item.uri,
      cid: item.cid,
      did: item.did,
      labels,
      category,
      score,
      ruleVersion: MODERATION_RULE_VERSION,
      update: !!cached,
      texts: item.input.texts,
      imageUrls: item.input.imageUrls,
      reasons,
    });
  }

  await applyDecision(item, decision, labels);
  logDecision(
    item,
    decision,
    labels,
    category,
    score,
    reusedDecision,
    Date.now() - startedAt,
  );
}

type ItemOutcome = "processed" | "deferred";

/**
 * item を1件処理する。
 *
 * この item の入力だけが取れなかった場合は "deferred" を返し、間隔をあけて
 * 拾い直す。サービス障害（429・5xx・タイムアウト・DB）は投げ返して、
 * 従来どおりバッチの打ち切りと全体バックオフを起こさせる。この2つを混ぜると
 * 取得できない画像1件でモデレーション全体が止まる。
 */
async function processItem(
  item: Pending,
  sourceName: string,
): Promise<ItemOutcome> {
  const key = moderationRetryKey(item.uri, item.cid);
  try {
    await judge(item);
    retries.clear(key);
    return "processed";
  } catch (error) {
    // 429・5xx・タイムアウト。moderation_version は NULL のまま残るので
    // 次周回で拾い直される。取り込み側は一切影響を受けない。
    if (!(error instanceof TransientModerationInputError)) throw error;

    const state = retries.record(key);
    if (!state.exhausted) {
      const waitS = Math.max(
        0,
        Math.round((state.nextAttemptAt - Date.now()) / 1000),
      );
      console.warn(
        `[moderationWorker] ${sourceName} ${item.uri}: input unavailable, retry ${state.failures}/${MODERATION_MAX_RETRIES} in ${waitS}s: ${error.message}`,
      );
      return "deferred";
    }
    // 予算切れ。ここで初めて reject-invalid を確定させる。judge が OpenAI を呼ぶのは
    // ニュースの画像を外して見出しだけで判定し直すときだけで、そこで投げたサービス障害は
    // 通常どおり全体バックオフへ乗る（画像は外し済みなので次周回は見出しだけで判定される）。
    console.warn(
      `[moderationWorker] ${sourceName} ${item.uri}: giving up after ${state.failures} input failures`,
    );
    await judge(item, { error, failures: state.failures });
    return "processed";
  }
}

type TickResult = {
  processed: number;
  /** 再試行待ちで今回触らなかった件数。ログ用で、待ち時間の計算には使わない。 */
  deferred: number;
  failure?: unknown;
  /** 待機中の item のうち最も早い再試行時刻。 */
  nextRetryAt?: number;
};

/** 1バッチ処理して、処理できた件数と（あれば）最初の失敗を返す。 */
async function tick(): Promise<TickResult> {
  const now = Date.now();
  retries.prune(now);
  let deferredTotal = 0;

  for (const source of sources) {
    const pending = await source.fetchBatch(BATCH_SIZE);
    if (!pending.length) continue;

    // 再試行待ちの item は今回触らない。ここで外さないと、取得できない画像1件が
    // indexed_at DESC の上位に居座り、以降の source（profiles 等）を永久に飢えさせる。
    const ready = pending.filter((item) =>
      retries.ready(moderationRetryKey(item.uri, item.cid), now),
    );
    deferredTotal += pending.length - ready.length;
    // このバッチが全部待機中なら、この source は「今は何も無い」扱いで次へ進む。
    if (!ready.length) continue;

    const queue = [...ready];
    let processed = 0;
    let failure: unknown;
    const worker = async () => {
      for (;;) {
        const item = queue.shift();
        if (!item) return;
        try {
          if ((await processItem(item, source.name)) === "processed")
            processed++;
          else deferredTotal++;
        } catch (error) {
          failure ??= error;
          console.error(
            `[ERROR][moderationWorker] ${source.name} ${item.uri}:`,
            error,
          );
          // レート制限に当たっているのに残りを投げ続けると事態を悪くするだけ。
          // このバッチは打ち切り、バックオフしてから拾い直す。
          queue.length = 0;
          return;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker),
    );

    if (processed > 0 && !failure) await recordModerationSuccess();
    return {
      processed,
      deferred: deferredTotal,
      failure,
      nextRetryAt: retries.earliestDeferredAt(),
    };
  }
  return {
    processed: 0,
    deferred: deferredTotal,
    nextRetryAt: retries.earliestDeferredAt(),
  };
}

/**
 * 取り込み直後に判定を始めさせる。ポーリング間隔を待たないための合図。
 *
 * API プロセス（#274）では worker が動いていないので、NOTIFY で indexer に
 * 伝える。判定待ちは DB の行そのものなので、合図が落ちても次のポーリング（最長5秒）で拾う。
 */
export function wakeModerationWorker(): void {
  if (config.role !== "api") {
    wakeUp?.();
    return;
  }
  notifyIndexer(MODERATION_WAKE_CHANNEL).catch((error) =>
    console.warn("[WARN][moderationWorker] wake notify failed:", error),
  );
}

export function startModerationWorker(): void {
  if (running) return;
  if (!moderationEnabled()) {
    console.log(
      "[moderationWorker] disabled (OPENAI_API_KEY is unset); records stay unjudged",
    );
    return;
  }
  running = true;

  const loop = async () => {
    let delay = IDLE_INTERVAL_MS;
    let backingOff = false;
    try {
      const { processed, deferred, failure, nextRetryAt } = await tick();
      if (failure) {
        // ここに来るのはサービス障害だけ。item 単位の取得失敗は processItem が
        // 吸収するので、障害アラートにも全体バックオフにも到達しない。
        const failures = await recordModerationFailure(failure);
        const retryAfterMs =
          failure instanceof TransientModerationError
            ? failure.retryAfterMs
            : undefined;
        delay = moderationBackoffMs(failures, retryAfterMs);
        backingOff = true;
        console.warn(
          `[moderationWorker] backing off ${Math.round(delay / 1000)}s (consecutive failures: ${failures})`,
        );
      } else if (processed > 0) {
        delay = BUSY_INTERVAL_MS;
      } else if (nextRetryAt !== undefined) {
        // 処理できたものが無く、待機中の item だけが残っている。空振りの
        // ポーリングを繰り返さないよう次の再試行時刻まで寝る。backingOff は
        // 立てないので、新規投稿の合図では従来どおり即座に起きる。
        delay = Math.min(
          Math.max(nextRetryAt - Date.now(), IDLE_INTERVAL_MS),
          MAX_BACKOFF_MS,
        );
        console.log(
          `[moderationWorker] ${deferred} item(s) waiting for retry; next in ${Math.round(delay / 1000)}s`,
        );
      } else {
        delay = IDLE_INTERVAL_MS;
      }
    } catch (error) {
      // DB エラーなど tick 自体の想定外。判定の失敗と同じ扱いで下がる。
      console.error("[ERROR][moderationWorker] tick failed:", error);
      delay = MIN_BACKOFF_MS;
      backingOff = true;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wakeUp = undefined;
        resolve();
      }, delay);
      timer.unref?.();
      // バックオフ中は新規投稿の合図で起こさない。起こしてしまうと投稿のたびに
      // レート制限へ突っ込み直すことになる。
      wakeUp = backingOff
        ? undefined
        : () => {
            clearTimeout(timer);
            wakeUp = undefined;
            resolve();
          };
    });
    void loop();
  };

  void loop();
  // API プロセスで取り込んだ分の合図（wakeModerationWorker）。待ち受けに失敗しても
  // ポーリングで拾うので、起動は止めない。
  listenIndexer(MODERATION_WAKE_CHANNEL, () => wakeUp?.()).catch((error) =>
    console.warn("[WARN][moderationWorker] wake listen failed:", error),
  );
  console.log(
    `[moderationWorker] started (public url: ${config.publicUrl}, rule: ${MODERATION_RULE_VERSION})`,
  );
  // 判定待ちの残数を起動時に1回だけ出す。バックフィルをやめた後は 0 が正常で、
  // ここが大きい＝マイグレーションの legacy マークが効いていない、と分かる。
  void reportPendingBacklog();
}

async function reportPendingBacklog(): Promise<void> {
  try {
    const counts = await Promise.all(
      sources.map(async (source) => {
        // 実際に拾う経路と同じ条件で数える。BATCH+1 件まで見れば「多いか」は分かる。
        const rows = await source.fetchBatch(BATCH_SIZE + 1);
        return `${source.name}=${rows.length > BATCH_SIZE ? `${BATCH_SIZE}+` : rows.length}`;
      }),
    );
    console.log(`[moderationWorker] pending: ${counts.join(" ")}`);
  } catch (error) {
    console.error("[ERROR][moderationWorker] failed to count pending:", error);
  }
}
