import { createHash } from "node:crypto";
import { hasDrawingHint } from "@bsky-affirmative-bot/shared-configs";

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

/**
 * 返信確率（0〜100）で、この投稿に返信するか。未設定・数でない・範囲外は 100 扱い。
 *
 * Nagi の返信ジョブは3か所（nagi_bot_server の Jetstream、AppView の取り込み、
 * こっそり投稿の作成）が積む。それぞれで Math.random() を振ると、どれかが当たれば
 * ジョブができて確率が水増しされる（50% の設定で約75%）。投稿 URI の sha256 から
 * 決めるので、同じ投稿ならどこで何度判定しても同じ結果になる。
 */
export function replyFreqAllows(sourceUri: string, freq: unknown): boolean {
  const n = freq === null || freq === undefined || freq === "" ? 100 : Number(freq);
  const probability = Number.isFinite(n) && n >= 0 && n <= 100 ? n : 100;
  const bucket = createHash("sha256").update(sourceUri).digest().readUInt32BE(0) % 100;
  return bucket < probability;
}

/**
 * お絵描きの依頼かもしれない投稿か（足切り語 hasDrawingHint を含む）。
 *
 * お絵描きは返信とは別の機能なので、返信確率の対象外（Bluesky の占いと同じ扱い）。
 * ただし依頼かどうかは返信ワーカーの LLM（judgeDrawingRequest）が決めるので、
 * 積む時点では確率で落とさずに積み、依頼でないと分かった時点でワーカーが
 * 同じ replyFreqAllows で判定し直す。足切り語は「絵」「picture」なども拾う粗い網なので、
 * ここで対象外にしきると、絵を載せる人には設定が効かなくなる。
 */
export function isPossibleNagiDrawingRequest(record: { text?: unknown }): boolean {
  return typeof record.text === "string" && hasDrawingHint(record.text);
}

/** 返信確率の判定に使う材料。freq は本人の followers.reply_freq（loadReplyFreq）。 */
export type NagiReplyFreqInput = {
  sourceUri: string;
  freq: unknown;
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
        | "third-party-thread"
        | "freq";
    };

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
 * replyFreq は本人の返信確率（Nagi と Bluesky で共用の followers.reply_freq）。
 * 新規投稿（トップレベル）への能動的な返信だけに効かせ、botたん宛の会話には効かせない。
 * 外れた投稿はジョブを作らないので、返信もリアクションも付かない（Bluesky と同じ扱い）。
 * お絵描きの依頼かもしれない投稿は積んで、ワーカーで判定する（isPossibleNagiDrawingRequest）。
 */
export function decideNagiReplyJob(
  record: NagiReplyJobRecord,
  authorDid: string,
  botDid: string,
  authorRegistered: boolean,
  replyFreq: NagiReplyFreqInput,
): NagiReplyJobDecision {
  if (authorDid === botDid) return { enqueue: false, reason: "own-post" };
  if (!authorRegistered) return { enqueue: false, reason: "unregistered" };
  // botたんサイレント機能がONの投稿には返信しない。
  // 返信不可（replyGate: nobody）は botたんの返信も AppView が受け付けないので、同じく返さない。
  if (record.botSilent || record.replyGate === "nobody")
    return { enqueue: false, reason: "bot-silent" };
  if (!record.reply) {
    if (
      !replyFreqAllows(replyFreq.sourceUri, replyFreq.freq) &&
      !isPossibleNagiDrawingRequest(record)
    )
      return { enqueue: false, reason: "freq" };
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
