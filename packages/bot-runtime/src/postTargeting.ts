import { hasDrawingHint } from "@bsky-affirmative-bot/shared-configs";
import { isJudgeByFreq, normalizeReplyFreq, replyFreqRoll } from "./replyFreq.js";

export type PostRecordLike = {
  facets?: Array<{
    features?: Array<{ $type?: string; did?: string } | null> | null;
  } | null> | null;
  reply?: {
    root?: { uri?: string } | null;
    parent?: { uri?: string } | null;
  } | null;
};

export type PostThreadKind =
  | "top-level"
  | "self-thread"
  | "bot-thread"
  | "bot-thread-third-party"
  | "third-party-thread";

/** AT URI の authority DID を返す。不正な値は安全側で undefined にする。 */
export function didFromAtUri(uri: unknown): string | undefined {
  if (typeof uri !== "string" || !uri.startsWith("at://")) return undefined;
  const did = uri.slice("at://".length).split("/")[0];
  return did || undefined;
}

/** 本文中の全 Mention Facet を走査して、出現順にDIDを返す。 */
export function mentionedDids(record: PostRecordLike): string[] {
  if (!Array.isArray(record?.facets)) return [];
  const dids: string[] = [];
  for (const facet of record.facets) {
    if (!Array.isArray(facet?.features)) continue;
    for (const feature of facet.features) {
      if (
        feature?.$type === "app.bsky.richtext.facet#mention" &&
        typeof feature.did === "string"
      ) {
        dids.push(feature.did);
      }
    }
  }
  return dids;
}

export function mentionsDid(record: PostRecordLike, did: string): boolean {
  return mentionedDids(record).includes(did);
}

/**
 * 投稿者・bot・第三者のどれがスレッドを所有し、誰への返信かを分類する。
 * root が欠けたレコードは parent を代用し、判定不能なら第三者扱いに倒す。
 */
export function classifyPostThread(
  record: PostRecordLike,
  authorDid: string,
  botDid: string,
): PostThreadKind {
  if (!record.reply) return "top-level";

  const parentDid = didFromAtUri(record.reply.parent?.uri);
  const rootDid = didFromAtUri(record.reply.root?.uri) ?? parentDid;
  if (rootDid === authorDid) return "self-thread";
  if (rootDid === botDid) {
    return parentDid === botDid || parentDid === authorDid
      ? "bot-thread"
      : "bot-thread-third-party";
  }
  return "third-party-thread";
}

export type NagiReplyJobRecord = PostRecordLike & {
  botSilent?: unknown;
  replyGate?: unknown;
  text?: unknown;
};

/** 返信確率の判定に使う材料。replyFreq は followers.reply_freq の保存値そのまま。 */
export type NagiReplyFreqInput = {
  sourceUri: string;
  replyFreq: unknown;
};

export type NagiReplyJobDecision =
  | { enqueue: true; toBot: boolean }
  | {
      enqueue: false;
      reason:
        | "own-post"
        | "unregistered"
        | "bot-silent"
        | "not-addressed"
        | "third-party-thread";
    }
  | { enqueue: false; reason: "freq"; userFreq: number };

/**
 * 新規投稿（トップレベル）への能動的な返信を、本人の返信確率で見送るか。
 * 見送るなら正規化した確率（ログ用）、返すなら undefined。
 *
 * botたんをメンションしたお絵描きの依頼らしい投稿は機能の返事なので確率をかけない。
 * メンション無しで「絵」「描」を含むだけの投稿まで外すと、絵を載せる人には設定が
 * 効かなくなるので、メンションを条件にする。乱数は投稿 URI から作るので、
 * 積み手が何か所あっても同じ投稿には同じ結論になる（replyFreqRoll）。
 * bot 宛の返信（会話）には呼ばないこと。
 */
export function nagiReplyFreqSkip(
  record: Pick<NagiReplyJobRecord, "text" | "facets">,
  botDid: string,
  freq: NagiReplyFreqInput,
): number | undefined {
  if (
    typeof record.text === "string" &&
    hasDrawingHint(record.text) &&
    mentionsDid(record, botDid)
  )
    return undefined;
  const userFreq = normalizeReplyFreq(freq.replyFreq);
  return isJudgeByFreq(userFreq, replyFreqRoll(freq.sourceUri)) ? undefined : userFreq;
}

/**
 * Nagi の公開投稿に botたんの返信ジョブを積むかを決める。
 *
 * 積む側が nagi_bot_server（Jetstream）と nagi_appview（取り込み）の2か所にあるので、
 * 条件がずれると片方だけ返信する投稿ができてしまう。判定はここ1か所に置く。
 * こっそり投稿は URI から親の書き手を辿れないため対象外（AppView の作成経路が積む）。
 *
 * authorRegistered は nagi.registrations に書き手の行があるか（isNagiRegistered）。
 * 登録の無い人の投稿は AppView が取り込まないので、返信もしない。
 *
 * freq は本人の返信確率（Nagi と Bluesky で共用の followers.reply_freq）。
 * 新規投稿への能動的な返信だけに効かせ、botたんへの返信（会話）には効かせない
 * （nagiReplyFreqSkip）。
 */
export function decideNagiReplyJob(
  record: NagiReplyJobRecord,
  authorDid: string,
  botDid: string,
  authorRegistered: boolean,
  freq: NagiReplyFreqInput,
): NagiReplyJobDecision {
  if (authorDid === botDid) return { enqueue: false, reason: "own-post" };
  if (!authorRegistered) return { enqueue: false, reason: "unregistered" };
  // botたんサイレント機能がONの投稿には返信しない。
  // 返信不可（replyGate: nobody）は botたんの返信も AppView が受け付けないので、同じく返さない。
  if (record.botSilent || record.replyGate === "nobody")
    return { enqueue: false, reason: "bot-silent" };
  if (!record.reply) {
    const skippedFreq = nagiReplyFreqSkip(record, botDid, freq);
    if (skippedFreq !== undefined)
      return { enqueue: false, reason: "freq", userFreq: skippedFreq };
    return { enqueue: true, toBot: false };
  }

  const parentDid = didFromAtUri(record.reply.parent?.uri);
  const toBot = parentDid === botDid || mentionsDid(record, botDid);
  if (!toBot) return { enqueue: false, reason: "not-addressed" };
  // 他人のスレッド内で bot に話しかけられても割り込まない。bot の定期ポストへの返信は
  // 会話に乗せたいので、root が bot の場合は許可する。
  const kind = classifyPostThread(record, authorDid, botDid);
  if (kind === "third-party-thread" || kind === "bot-thread-third-party")
    return { enqueue: false, reason: "third-party-thread" };
  return { enqueue: true, toBot: true };
}
