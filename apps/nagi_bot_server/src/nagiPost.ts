import { NAGI, type NagiPost, type SelfLabels } from "@bsky-affirmative-bot/nagi-lexicon";
import { agent } from "./agent.js";
import { trackedCreateRecord, trackedPutRecord } from "@bsky-affirmative-bot/clients";
import { buildNagiPostAttachments } from "./nagiLinkCards.js";
import { clipNagiPostText } from "./nagiPostText.js";
import { preferredEmojiSourceFacets, type EmojiResolver } from "./nagiBluemojiFacets.js";
import { ensureNagiBotRecordIndexed } from "./appviewInternal.js";

type NagiPostFields = Omit<
  NagiPost,
  "$type" | "text" | "facets" | "linkCards" | "createdAt"
>;

export type PublishNagiPostRequest = NagiPostFields & {
  text: string;
  /** 返信元が実際に使った同名Bluemojiを優先解決するためのfacet。レコード自体には複製しない。 */
  sourceFacets?: NagiPost["facets"];
  /** 生成側が選んだ絵文字。同名の別絵文字ではなくこの URI に解決させる。レコードには入らない。 */
  preferredEmojis?: Array<{ name: string; uri: string }>;
  /** 呼称として本文へ書くhandleなど、自動URL化させない完全一致文字列。 */
  autoLinkExclusions?: string[];
  /** ログ上で本文切り詰めの発生元を識別するラベル。 */
  label?: string;
  /** 指定時は同じ rkey へ putRecord、未指定時は createRecord する。 */
  rkey?: string;
  /** 呼び出し側が付けたいセルフラベル。ai-generated は buildNagiPostRecord が必ず足す。 */
  labels?: SelfLabels;
};

/**
 * botたんが作る Nagi 投稿の共通レコード生成経路。
 * facet のバイト位置を本文と一致させるため、切り詰め後に必ず自動検出する。
 */
export async function buildNagiPostRecord(
  {
    text: sourceText,
    sourceFacets,
    preferredEmojis,
    autoLinkExclusions,
    label = "NAGI_POST",
    rkey: _rkey,
    labels: requestedLabels,
    ...fields
  }: PublishNagiPostRequest,
  resolver?: EmojiResolver,
): Promise<NagiPost> {
  const text = clipNagiPostText(sourceText, label);
  return {
    $type: NAGI.post,
    text,
    createdAt: new Date().toISOString(),
    ...fields,
    ...(await buildNagiPostAttachments(
      text,
      // 返信元の facet が先（preferredUris は先に見つけたものを優先する）。
      preferredEmojis?.length
        ? [...(sourceFacets ?? []), ...preferredEmojiSourceFacets(preferredEmojis)]
        : sourceFacets,
      resolver,
      autoLinkExclusions,
    )),
    // botたんのNagi投稿は生成経路にかかわらずAI生成であることをレコードへ明記する。
    // 呼び出し側のNSFWラベルは保ちつつ、AIラベルだけは誤って外せないようにする。
    labels: {
      $type: "com.atproto.label.defs#selfLabels",
      values: [
        ...(requestedLabels?.values.filter(({ val }) => val !== "ai-generated") ?? []),
        { val: "ai-generated" },
      ],
    },
  };
}

/**
 * botたんの com.suibari.nagi.post は、投稿種別にかかわらずすべてここを通す。
 */
export async function publishNagiPost(request: PublishNagiPostRequest) {
  const record = await buildNagiPostRecord(request);
  const source = `nagi.post.${request.label ?? "NAGI_POST"}`;
  const common = {
    repo: process.env.NAGI_BOT_DID!,
    collection: NAGI.post,
    validate: false,
    record,
  };
  const response = request.rkey
    ? await trackedPutRecord(agent, {
        ...common,
        rkey: request.rkey,
      } as any, source)
    : await trackedCreateRecord(agent, common as any, source);

  const created = { uri: response.data.uri, cid: response.data.cid };
  // Jetstream を待たずに AppView へ載せる。上流の Jetstream が数十分遅れても、
  // 返信がユーザーの画面に出るまでの時間がそれに引きずられないようにするため。
  // 失敗しても投稿自体は成立しているので、Jetstream と再同期に任せて先へ進む。
  await ensureNagiBotRecordIndexed(created);
  return created;
}
