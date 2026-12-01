/**
 * 投稿前に、Misskey が本文から自動で作るメンション・ハッシュタグ・MFM 関数を無効にする。
 *
 * Bluesky では facet を自分で付けるので `sanitizeBotPostFacets` で絞れるが、Misskey は
 * 本文の `@user` / `@user@host` を通知付きのメンションに、`#tag` をハッシュタグにする。
 * 表示名や生成文に混ざった第三者のハンドルで通知を飛ばさないこと、返信がハッシュタグの
 * タイムラインに出ないことが目的。返信先への通知は replyId で届くので、本文にメンションは要らない。
 *
 * `@` と `#` は全角に置き換える（Misskey の構文解析は半角しか拾わない）。ゼロ幅スペースでは
 * ハッシュタグが切れない（`#` の直後の文字としてタグ名に含まれてしまう）ため使わない。
 */
export function sanitizeMisskeyText(
  text: string,
  options: {
    /**
     * ハッシュタグを残す。定期ポスト（朝の質問の #全肯定質問コーナー など）はタグで
     * 見つけてもらうのが目的なので残す。返信では残さない。
     */
    keepHashtags?: boolean;
  } = {},
): string {
  // メンション: 行頭か英数字以外の直後の @ + ユーザー名
  let result = text.replace(/(^|[^\p{L}\p{N}_])@(?=[A-Za-z0-9_])/gu, "$1＠");
  if (!options.keepHashtags) {
    // ハッシュタグ: 行頭か英数字以外の直後の # + 空白以外
    result = result.replace(/(^|[^\p{L}\p{N}_&])#(?=[^\s#])/gu, "$1＃");
  }
  // MFM 関数 $[x2 ...] は $ と [ の間を切る
  return result.replace(/\$\[/g, "$​[");
}
