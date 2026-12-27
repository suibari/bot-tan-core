/**
 * Web Push で端末へ送る payload の唯一の定義。
 *
 * ⚠ この型は nagi_client/src/service-worker.ts の PushPayload と対になっている。
 *    両者は別リポジトリなので型を共有できない。フィールドを足す・変える・消すときは
 *    必ず両方を更新すること。加えて受信側（SW）には常に「古いサーバーが送った payload」
 *    が届きうる前提でフォールバックを残す。SW の更新は端末に行き渡るまで時間がかかり、
 *    サーバーだけ先に進む状況が普通に起きる。
 *
 * ⚠ tag は「通知1件ごとに一意」でなければならない。
 *    Notifications 仕様では、同じ tag の通知がすでに表示されている状態で
 *    showNotification すると、既存の通知を静かに置き換えるだけで再アラートしない。
 *    音もバイブもバナーも出ないので、ユーザーからは「通知が来ない」ように見える。
 *    かつてここが種別名（reply/diary/...）だったため、2通目以降がすべて無音で
 *    潰れるという障害を起こした。tag には必ず通知レコードの id を含めること。
 *
 *    通知の同一性を決めるのはこの payload を作るサーバー側であって、SW ではない。
 *    SW に「何をもって同じ通知とみなすか」を判断させると、判断材料が足りないまま
 *    推測することになり、同じ事故が再発する。
 */

/** 通知種別。nagi.notifications.type と対応する。 */
export type PushNotificationType =
  | "reply"
  | "reaction"
  | "mention"
  | "diary"
  | "analysis"
  | "gift"
  | "emoji"
  | "chronicle"
  | "mood"
  | "advent";

export interface PushPayload {
  title: string;
  body: string;
  type: PushNotificationType | BlueskyPushType | "announcement" | "homeDigest";
  /** 通知1件ごとに一意。理由は上のコメントを必ず読むこと。 */
  tag: string;
  /** 通知タップ時に開くパス。 */
  url: string;
  /**
   * 宛先。同じ端末で複数アカウントが購読するため、SWが宛先の表示と開くときの
   * アカウント切り替えに使う（NOTIFY-10）。deliverPush が付ける。
   */
  recipientDid?: string;
  recipientHandle?: string;
}

/**
 * 通知の文面の言語。購読ごとにクライアントのUI言語を保存し、送るときにその言語で組み立てる。
 * 言語を知らない旧クライアントの購読は日本語。
 */
export type PushLocale = "ja" | "en";

export function normalizePushLocale(value: unknown): PushLocale | undefined {
  return value === "ja" || value === "en" ? value : undefined;
}

/**
 * 言語で変わる短い文字列。投稿本文のように言語を持たないものは string のまま渡す。
 */
export type PushText = string | { ja: string; en: string };

export function pushText(text: PushText | undefined, locale: PushLocale): string {
  if (text === undefined) return "";
  return typeof text === "string" ? text : text[locale];
}

/** 通知一覧ページ。今はすべての通知がここへ着地する。 */
const NOTIF_URL = "/notifications";
const ADVENT_URL = "/advent";

const CONTENT_WARNING_BODY = { ja: "Content Warning付き投稿", en: "Post with a content warning" };
const IMAGE_POST_BODY = { ja: "画像付きの投稿", en: "Post with images" };
const VIDEO_POST_BODY = { ja: "動画付きの投稿", en: "Post with a video" };
const QUOTE_POST_BODY = { ja: "引用付きの投稿", en: "Post with a quote" };

/**
 * 投稿を端末通知へ安全に載せるための共通プレビュー。
 *
 * 本文は80文字に詰め、CW本文は露出しない。本文が空でも添付の種類だけは伝え、
 * 「何に対する通知か」が空欄にならないようにする。
 */
export function postPushBody(input: {
  text: unknown;
  contentWarning?: boolean;
  hasImages?: boolean;
  hasVideo?: boolean;
  hasQuote?: boolean;
}): PushText {
  if (input.contentWarning) return CONTENT_WARNING_BODY;
  const text =
    typeof input.text === "string"
      ? input.text.replace(/\s+/g, " ").trim()
      : "";
  if (text) return text.length > 80 ? `${text.slice(0, 80)}…` : text;
  if (input.hasImages) return IMAGE_POST_BODY;
  if (input.hasVideo) return VIDEO_POST_BODY;
  if (input.hasQuote) return QUOTE_POST_BODY;
  return "";
}

/**
 * payload を組み立てる唯一の入口。文面はサーバー側で、購読に保存した言語で作る。
 *
 * @param notificationId nagi.notifications.id（uuid）。tag の一意性の担保はこれだけ
 *   なので、呼び出し側で必ず実レコードの id を渡すこと。
 */
export function buildPushPayload(input: {
  type: PushNotificationType;
  notificationId: string;
  actorName: string;
  /** リアクション絵文字など、操作そのものを説明する短い文字列。 */
  actionText?: PushText;
  /** 新規内容。リアクションだけは対象投稿のプレビュー。 */
  contentText?: PushText;
  locale?: PushLocale;
}): PushPayload {
  const { type, notificationId, actorName, locale = "ja" } = input;
  const actionText = pushText(input.actionText, locale);
  const contentText = pushText(input.contentText, locale);
  return {
    ...(locale === "en"
      ? composeEn(type, actorName, actionText, contentText)
      : compose(type, actorName, actionText, contentText)),
    type,
    tag: `${type}-${notificationId}`,
    // アドカレは開いた先で手紙の開封演出が始まるので、通知一覧ではなくカレンダーへ。
    url: type === "advent" ? ADVENT_URL : NOTIF_URL,
  };
}

function compose(
  type: PushNotificationType,
  name: string,
  actionText = "",
  contentText = "",
): { title: string; body: string } {
  switch (type) {
    case "reply":
      return { title: `${name}さんが返信しました`, body: contentText };
    case "mention":
      return {
        title: `${name}さんがあなたをメンションしました`,
        body: contentText,
      };
    case "reaction":
      return {
        title: actionText
          ? `${name}さんが${actionText}でリアクションしました`
          : `${name}さんがリアクションしました`,
        body: contentText,
      };
    case "diary":
      return { title: "botたんが日記を書きました", body: contentText };
    case "analysis":
      // 分析＝名刺の更新。actorName は常に botたんなので使わない。
      return { title: "botたんがあなたの名刺を更新しました", body: "" };
    case "mood":
      // 新しく始めた人の最初の気持ちが感情グラフに載った。actorName は常に botたんなので使わない。
      return {
        title: "あなたの気持ちが感情グラフに載りました",
        body: "ポストから読み取った気持ちを、アクティビティで振り返れます",
      };
    case "advent":
      // アドカレのカードに選ばれた。actionText は日付（1〜25）。actorName は常に botたん。
      return {
        title: "botたんからクリスマスカードが届きました",
        body: actionText
          ? `あなたのポストがアドベントカレンダー ${actionText} 日目のカードになりました`
          : "あなたのポストがアドベントカレンダーのカードになりました",
      };
    case "chronicle":
      // 年表に週のトピックが載った。actorName は常に botたんなので使わない。
      return { title: "botたんがあなたの年表を更新しました", body: "" };
    case "gift":
      // おすそわけボードに置いたカードが届いた。actionText はカードの名前。
      return {
        title: actionText
          ? `あなたの『${actionText}』が${name}さんに届きました`
          : `あなたのカードが${name}さんに届きました`,
        body: "",
      };
    case "emoji":
      // 絵文字の生成が終わった。actionText は依頼した文字列、contentText は失敗のときだけ "failed"。
      return {
        title:
          contentText === "failed"
            ? `「${actionText}」の絵文字を作れませんでした`
            : `「${actionText}」の絵文字ができました`,
        body: contentText === "failed" ? "" : "候補から選んで登録できます",
      };
  }
}

function composeEn(
  type: PushNotificationType,
  name: string,
  actionText = "",
  contentText = "",
): { title: string; body: string } {
  switch (type) {
    case "reply":
      return { title: `${name} replied`, body: contentText };
    case "mention":
      return { title: `${name} mentioned you`, body: contentText };
    case "reaction":
      return {
        title: actionText
          ? `${name} reacted with ${actionText}`
          : `${name} reacted to your post`,
        body: contentText,
      };
    case "diary":
      return { title: "Bot-tan wrote your diary", body: contentText };
    case "analysis":
      return { title: "Bot-tan updated your name card", body: "" };
    case "mood":
      return {
        title: "Your feelings are now on your mood chart",
        body: "You can look back on the feelings read from your posts in Activity",
      };
    case "advent":
      return {
        title: "A Christmas card from Bot-tan has arrived",
        body: actionText
          ? `Your post became the card for day ${actionText} of the Advent Calendar`
          : "Your post became a card in the Advent Calendar",
      };
    case "chronicle":
      return { title: "Bot-tan updated your timeline", body: "" };
    case "gift":
      return {
        title: actionText
          ? `Your "${actionText}" reached ${name}`
          : `Your card reached ${name}`,
        body: "",
      };
    case "emoji":
      return {
        title:
          contentText === "failed"
            ? `Could not create the emoji for "${actionText}"`
            : `The emoji for "${actionText}" is ready`,
        body: contentText === "failed" ? "" : "Choose from the candidates to add it",
      };
  }
}

/**
 * 全肯定カードまわり（ゼンカツの提出・ドローの控え）への通知本文。
 *
 * `postPushBody` は本文テキストを持つ投稿の形に固定されているが、ゼンカツは自由記述を
 * 持たない（カードでしか喋らない設計）ので、こちらで組み立てる。
 */
export function cardSubjectPushBody(
  subject:
    | {
        kind: "zenkatsu";
        theme?: { ja: string; en: string };
        cardNames: { ja: string; en: string }[];
      }
    | { kind: "cardGet"; cardName: { ja: string; en: string } },
): PushText {
  if (subject.kind === "cardGet")
    return { ja: `${subject.cardName.ja} をゲット`, en: `Got ${subject.cardName.en}` };
  const cardsJa = subject.cardNames.map((c) => c.ja).join("・");
  const cardsEn = subject.cardNames.map((c) => c.en).join(", ");
  return {
    ja: subject.theme ? `「${subject.theme.ja}」に ${cardsJa}` : cardsJa,
    en: subject.theme ? `${cardsEn} for "${subject.theme.en}"` : cardsEn,
  };
}

/** Bluesky の通知の Push を開いた先。通知画面の Bluesky タブ。 */
const BLUESKY_NOTIF_URL = "/notifications?tab=bluesky";

export type BlueskyPushType =
  | "blueskyReply"
  | "blueskyMention"
  | "blueskyQuote"
  | "blueskyLike"
  | "blueskyRepost"
  | "blueskyFollow";

/**
 * Bluesky の通知の Push（クライアント仕様 NOTIFY-08・09）。文面は Nagi の通知と同じ形にし、
 * Bluesky での出来事だと分かるようにする。件数は出さず、1件ずつ送る。
 *
 * Nagi の通知の行は無いので、イベントの AT-URI と宛先の DID で tag を区別する。
 * 同じ端末の2アカウントに同じイベントが届いても、通知が上書きされないようにする。
 */
export function buildBlueskyPushPayload(input: {
  type: BlueskyPushType;
  recordUri: string;
  recipientDid: string;
  actorName: string;
  body: PushText;
  locale?: PushLocale;
}): PushPayload {
  const { type, recordUri, recipientDid, actorName: name, locale = "ja" } = input;
  const body = pushText(input.body, locale);
  const title = locale === "en" ? blueskyTitleEn(type, name) : blueskyTitleJa(type, name);
  return {
    title,
    body: type === "blueskyFollow" ? "" : body,
    type,
    tag: `${type}-${recipientDid}-${recordUri}`,
    url: BLUESKY_NOTIF_URL,
  };
}

function blueskyTitleEn(type: BlueskyPushType, name: string): string {
  switch (type) {
    case "blueskyReply":
      return `${name} replied on Bluesky`;
    case "blueskyMention":
      return `${name} mentioned you on Bluesky`;
    case "blueskyQuote":
      return `${name} quoted you on Bluesky`;
    case "blueskyLike":
      return `${name} liked your post on Bluesky`;
    case "blueskyRepost":
      return `${name} reposted your post on Bluesky`;
    case "blueskyFollow":
      return `${name} followed you on Bluesky`;
  }
}

function blueskyTitleJa(type: BlueskyPushType, name: string): string {
  return type === "blueskyReply"
      ? `${name}さんがBlueskyで返信しました`
      : type === "blueskyMention"
        ? `${name}さんがBlueskyであなたをメンションしました`
        : type === "blueskyQuote"
          ? `${name}さんがBlueskyで引用しました`
          : type === "blueskyLike"
            ? `${name}さんがBlueskyでいいねしました`
            : type === "blueskyRepost"
              ? `${name}さんがBlueskyでリポストしました`
              : `${name}さんにBlueskyでフォローされました`;
}

/**
 * お知らせの Push（クライアント仕様 NOTIFY-13）。本文は記号を外したものを受け取る。
 * 全員に同じ内容なので宛先は付けず、開いてもアカウントを切り替えない。
 */
export function buildAnnouncementPushPayload(
  announcement: {
    id: string;
    title: { ja: string; en: string };
    body: { ja: string; en: string };
  },
  locale: PushLocale = "ja",
): PushPayload {
  return {
    title: announcement.title[locale],
    body: announcement.body[locale],
    type: "announcement",
    tag: `announcement-${announcement.id}`,
    url: `/settings/announcements#${announcement.id}`,
  };
}

/**
 * おるすばんbotたん（#423）の Push。文面は決まった1文で、投稿の中身・名前・件数は載せない
 * （通知の本文はロック画面に出るため）。tag は要約ごとに一意（要約は「わかった」で消え、次は別の id になる）。
 */
export function buildHomeDigestPushPayload(digestId: string, locale: PushLocale = "ja"): PushPayload {
  return {
    // 英語の機能名は未定なので、英語は名前を出さない。
    title: locale === "en" ? "Bot-tan" : "おるすばんbotたん",
    body: locale === "en" ? "Bot-tan summarized new posts on your home." : "ホームの新しい投稿をまとめました",
    type: "homeDigest",
    tag: `homeDigest-${digestId}`,
    url: "/",
  };
}
