import { AppBskyFeedPost } from "@atproto/api"; type Record = AppBskyFeedPost.Record;
import { recordRepoWritePoint } from '@bsky-affirmative-bot/clients';
import { bytes, decodeHtml, limitedFetch } from "@bsky-affirmative-bot/nagi-linkcard";
import { agent } from './agent.js';
import { AppBskyRichtextFacet, BlobRef, RichText } from "@atproto/api";
import ogs from "open-graph-scraper";
import { sanitizeBotPostFacets } from "@bsky-affirmative-bot/shared-configs";

const PREVIEW_MAX_BYTES = 1_000_000;

export interface PostOptions {
  /** メンションとして残してよい DID。返信相手以外への通知を飛ばさないため。 */
  mentionDids?: readonly string[];
  /**
   * コードで組み立てた自前サービスへのリンク（定期ポストの「🌐 English」など）。
   * 本文に URL が無いので facet 検出では作れず、サニタイズの後に足す。リンクカードの元にはしない。
   * 生成文から作ったリンクをここへ渡してはいけない。
   */
  linkFacets?: readonly AppBskyRichtextFacet.Main[];
}

/**
 * postのオーバーライド
 * 開発環境ではなにもしない
 * @param {*} record 
 */
export async function post(record: Record, embedRecord?: Record, options: PostOptions = {}): Promise<{
  uri: string,
  cid: string,
}> {
  if (process.env.NODE_ENV === "production") {
    // リッチテキスト解釈。detectFacets の推測をそのまま使うと、名前に使ったハンドルが
    // リンクになったり、第三者へメンション通知が飛んだりするので、bot 投稿の規則で絞る。
    const rt = new RichText({ text: record.text });
    await rt.detectFacets(agent);
    record.text = rt.text;
    const facets = sanitizeBotPostFacets(rt.text, rt.facets, {
      allowedMentionDids: options.mentionDids,
    });
    const allFacets = [...facets, ...(options.linkFacets ?? [])].sort(
      (a, b) => a.index.byteStart - b.index.byteStart,
    );
    record.facets = allFacets.length ? allFacets : undefined;

    // リンクカードは facet と同じ URL から選ぶ。本文を正規表現で拾い直すと、
    // URL の直後に続く日本語まで含んだ開けない URL で OGP を取りに行ってしまう。
    const urlMatch = facets
      .flatMap((facet) => facet.features)
      .flatMap((feature) => (AppBskyRichtextFacet.isLink(feature) ? [feature.uri] : []))
      .find(url => !url.includes(process.env.SPOTIFY_PLAYLIST_ID!)) ?? null; // Spotifyプレイリストのみは除外(なぜか404が返る)
    // embed: 引用ポスト付与
    if (embedRecord) {
      record.embed = embedRecord;
      // embed: リンクカード付与 (すでに画像などのembedがある場合は上書きしない)
    } else if (urlMatch && !record.embed) {
      const url = urlMatch;

      try {
        // 転送先ごとの検証は共通の取得処理に任せ、OGP パーサには取得済みの HTML を渡す。
        const { response, url: pageUrl } = await limitedFetch(url, "text/html,application/xhtml+xml");
        const contentType = response.headers.get("content-type");
        if (contentType && !contentType.toLowerCase().includes("html")) {
          await response.body?.cancel();
          throw new Error("Link is not an HTML page");
        }
        const html = decodeHtml(await bytes(response, PREVIEW_MAX_BYTES), contentType);
        const { result } = await ogs({ html });
        if (result.success) {
          let thumbBlob: BlobRef | undefined = undefined;
          const imageUrl = result.ogImage?.[0]?.url;

          if (imageUrl) {
            try {
              const { response: imageRes } = await limitedFetch(new URL(imageUrl, pageUrl).href, "image/*");
              const imageBuffer = await bytes(imageRes, PREVIEW_MAX_BYTES);
              const contentType = imageRes.headers.get("content-type") || "image/jpeg";

              const response = await agent.uploadBlob(imageBuffer, {
                encoding: contentType,
              });
              thumbBlob = response.data.blob;
            } catch (err) {
              console.warn(`[WARN] Failed to upload image: ${imageUrl}`, err);
            }
          }

          record.embed = {
            $type: 'app.bsky.embed.external',
            external: {
              uri: url,
              title: result.ogTitle || url,
              description: result.ogDescription || '',
              thumb: thumbBlob,
            }
          };
        }
      } catch (err) {
        console.warn(`[WARN] Failed to fetch OGP for ${url}:`, err);
      }
    }

    // 投稿
    const response = await agent.post(record);
    await recordRepoWritePoint(agent.did, "create", "bsky.post");
    return {
      uri: response.uri,
      cid: response.cid,
    };
  }

  console.log(`[DEBUG] bot>>> ${record.text}`);
  return {
    uri: "dev-stub-uri",
    cid: "dev-stub-cid",
  };
}
