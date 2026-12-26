import { config } from "../../config.js";
import { operatorActionsFor } from "../../queries/reportActions.js";
import { nagiRecordUrl } from "../nagiLinks.js";

/**
 * ユーザーからの通報・フィードバックを運営の Discord へ送る。
 * 送れなかったら呼び出し側へ失敗を返す（通報はユーザーが「送れた」と信じる操作なので、
 * モデレーション通知のように握りつぶさない）。
 */

const TIMEOUT_MS = 10_000;

export const REPORT_REASONS = [
  "spam",
  "harassment",
  "sensitive",
  "botResponse",
  "other",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

const REASON_LABEL: Record<ReportReason, string> = {
  spam: "スパム・宣伝",
  harassment: "攻撃的・いやがらせ",
  sensitive: "不適切・センシティブ",
  botResponse: "botたんの返答へのFB",
  other: "その他",
};

/**
 * 措置のボタンが対象を読み戻すための情報（API-19・API-20）。discord_bot が embed のフッターに書く。
 * t: 対象の種類、u: 投稿・絵文字・えもじずかんのコメントの URI、r: リアクションの送り手、
 * a: 絵文字の作者（候補から外す対象）。
 */
export type ReportActionSubject = {
  t: "post" | "reaction" | "emoji" | "emoji_comment";
  u: string;
  r?: string;
  a?: string[];
};

export type ReportNotice = {
  reporterDid: string;
  reason: ReportReason;
  comment: string;
  /**
   * space / spaceMember は Nagi Space の Space とその参加者。emoji は絵文字そのもの。
   * emojiComment はえもじずかんのコメント（contextText・contextUri にコメント先の絵文字）。
   */
  subjectType: "post" | "reaction" | "emoji" | "emojiComment" | "space" | "spaceMember";
  subjectUri: string;
  /** 対象の作者（リアクションならリアクションした人）。 */
  authorDid: string;
  authorIsBot: boolean;
  /** 投稿の本文。リアクションなら絵文字。 */
  content: string;
  /** リアクションのときだけ、リアクションが付いた投稿の本文。 */
  contextText?: string;
  /** 絵文字の作者。リアクションでは付けた人と別のことがある。 */
  emojiAuthorDids?: string[];
  /** 措置のボタンの対象。無ければボタンを付けない（Space など）。 */
  action?: ReportActionSubject;
  /** 作者・通報者のハンドル。AppView が知らなければ無い（DID だけを出す）。 */
  authorHandle?: string;
  reporterHandle?: string;
  /** リアクションのときだけ、リアクションが付いた投稿の URI。 */
  contextUri?: string;
  /** 投稿が返信なら、直接の返信先。 */
  parent?: ReportRelatedPost;
  /** スレッドのルート。返信先と同じなら付けない。 */
  root?: ReportRelatedPost;
};

/** 通報対象の投稿の元ポスト（返信先・スレッドのルート）。 */
export type ReportRelatedPost = {
  uri: string;
  authorHandle?: string;
  /** 削除済み、または AppView に取り込まれていないときは無い。 */
  text?: string;
  missing?: boolean;
};

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

/** 本文中の @everyone などで運営チャンネルを鳴らさないよう、コードブロックに入れる。 */
const quote = (value: string, max: number) =>
  `\`\`\`\n${truncate(value.replaceAll("```", "ˋˋˋ") || "(本文なし)", max)}\n\`\`\``;

/** Discord の上限。フィールドの値は1024字、embed 全体（タイトル・フィールド・フッター）は6000字。 */
const FIELD_VALUE_MAX = 1024;
/** discord_bot がフッターに措置の対象（最大で URI と DID 4つ）を書くので、そのぶんを残す。 */
const EMBED_BUDGET = 5400;
/** 切り詰めても残す本文の長さ。 */
const QUOTE_MIN = 80;

type Field = { name: string; value: string; inline: boolean };
/** 切り詰められる本文。prefix（URL など）は残し、本文のコードブロックだけを縮める。 */
type DraftField = Field & { body?: { text: string; max: number; prefix: string } };

const field = (name: string, value: string, inline = false): DraftField => ({ name, value, inline });

const quoted = (name: string, text: string, max: number, prefix = ""): DraftField => ({
  name,
  value: `${prefix}${quote(text, max)}`,
  inline: false,
  body: { text, max, prefix },
});

/** `@handle (did)`。ハンドルが分からなければ DID だけ。 */
const who = (did: string, handle?: string) =>
  handle && handle !== did ? `@${handle} (${did})` : did;

const didOfUri = (uri: string) => /^at:\/\/(did:[^/]+)\//.exec(uri)?.[1];

function relatedField(name: string, post: ReportRelatedPost): DraftField {
  const url = nagiRecordUrl(post.uri);
  const author = didOfUri(post.uri);
  const prefix = [
    `${url ?? post.uri}${post.missing ? " (削除済み/未取り込み)" : ""}`,
    ...(url ? [post.uri] : []),
    ...(author ? [`作者: ${who(author, post.authorHandle)}`] : []),
  ].join("\n") + "\n";
  return post.missing || post.text === undefined
    ? field(name, prefix.trimEnd())
    : quoted(name, post.text, 300, prefix);
}

/** 1024字と embed 全体の予算に収める。長い本文から順に縮め、それでも溢れたら値ごと切る。 */
export function fitFields(title: string, drafts: DraftField[], budget = EMBED_BUDGET): Field[] {
  const fields = drafts.map((draft) => ({ ...draft }));
  const size = () =>
    title.length + fields.reduce((sum, f) => sum + f.name.length + Math.min(f.value.length, FIELD_VALUE_MAX), 0);
  for (const f of fields) {
    while (f.body && f.value.length > FIELD_VALUE_MAX && f.body.max > QUOTE_MIN) {
      f.body.max = Math.max(QUOTE_MIN, f.body.max - (f.value.length - FIELD_VALUE_MAX));
      f.value = `${f.body.prefix}${quote(f.body.text, f.body.max)}`;
    }
  }
  for (let over = size() - budget; over > 0; over = size() - budget) {
    const longest = fields
      .filter((f) => f.body && f.body.max > QUOTE_MIN && f.body.text.length > QUOTE_MIN)
      .sort((a, b) => b.value.length - a.value.length)[0];
    if (!longest?.body) break;
    longest.body.max = Math.max(QUOTE_MIN, Math.min(longest.body.max, longest.body.text.length) - over);
    longest.value = `${longest.body.prefix}${quote(longest.body.text, longest.body.max)}`;
  }
  return fields.map(({ name, value, inline }) => ({
    name,
    value: truncate(value, FIELD_VALUE_MAX),
    inline,
  }));
}

export function buildReportPayload(notice: ReportNotice) {
  const target =
    notice.subjectType === "post"
      ? notice.authorIsBot
        ? "botたんの投稿"
        : "投稿"
      : notice.subjectType === "reaction"
        ? "リアクション"
        : notice.subjectType === "emoji"
          ? "カスタム絵文字"
          : notice.subjectType === "emojiComment"
            ? "えもじずかんのコメント"
            : notice.subjectType === "space"
              ? "Nagi Space の Space"
              : "Nagi Space の参加者";
  const isSpace = notice.subjectType === "space" || notice.subjectType === "spaceMember";
  const subjectUrl = notice.subjectType === "post" ? nagiRecordUrl(notice.subjectUri) : undefined;
  const contextUrl = notice.contextUri ? nagiRecordUrl(notice.contextUri) : undefined;
  const title = `${target}への${REASON_LABEL[notice.reason]}`;
  const drafts: DraftField[] = [
    field("理由", REASON_LABEL[notice.reason], true),
    field("対象", target, true),
    field(
      isSpace ? (notice.subjectType === "space" ? "ホスト" : "参加者") : "作者",
      who(notice.authorDid, notice.authorHandle),
    ),
    field("通報者", who(notice.reporterDid, notice.reporterHandle)),
    field(
      isSpace ? "URL" : "URI",
      subjectUrl ? `${subjectUrl}\n${notice.subjectUri}` : notice.subjectUri,
    ),
    quoted(
      isSpace
        ? "Space のタイトル"
        : notice.subjectType === "post" || notice.subjectType === "emojiComment"
          ? "本文"
          : "絵文字",
      notice.content,
      900,
    ),
    ...(notice.parent ? [relatedField("元ポスト（返信先）", notice.parent)] : []),
    ...(notice.root ? [relatedField("スレッドのルート", notice.root)] : []),
    ...(notice.contextText !== undefined
      ? [
          quoted(
            isSpace
              ? "Space"
              : notice.subjectType === "emojiComment"
                ? "コメント先の絵文字"
                : "リアクション先の投稿",
            notice.contextText,
            600,
            notice.contextUri ? `${contextUrl ?? notice.contextUri}\n` : "",
          ),
        ]
      : []),
    ...(notice.emojiAuthorDids?.length
      ? [field("絵文字の作者", notice.emojiAuthorDids.join("\n"))]
      : []),
    ...(notice.comment ? [quoted("コメント", notice.comment, 1000)] : []),
  ];
  const url = subjectUrl ?? contextUrl;
  return {
    content: notice.reason === "botResponse"
      ? "💬 ユーザーからのフィードバック"
      : "🚩 ユーザーからの通報",
    embeds: [{ title, ...(url ? { url } : {}), fields: fitFields(title, drafts) }],
    allowed_mentions: { parse: [] },
  };
}

/**
 * discord_bot 経由で措置のボタン付きに投稿する。通常の Webhook は components を受け付けない。
 * bot が落ちている・未設定なら false を返し、呼び出し側が Webhook へフォールバックする。
 */
async function postViaBot(url: string, payload: object, action: ReportActionSubject) {
  if (!url) return false;
  try {
    const form = new FormData();
    form.append("payload_json", JSON.stringify(payload));
    form.append("report_subject", JSON.stringify(action));
    const response = await fetch(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return true;
    console.warn(`[report] discord_bot returned HTTP ${response.status}; falling back to webhook`);
  } catch (error) {
    console.warn(`[report] discord_bot unreachable; falling back to webhook: ${String(error)}`);
  }
  return false;
}

export async function sendReport(notice: ReportNotice): Promise<void> {
  const webhook = config.reports.discordWebhookUrl;
  const botUrl = config.reports.discordBotInternalUrl;
  if (!webhook && !botUrl) {
    // 開発用 AppView では送らない。届いた体でユーザー側の流れを確かめられるようにする。
    console.info("[report] Discord webhook is not configured; report was not delivered", {
      reason: notice.reason,
      subjectUri: notice.subjectUri,
    });
    return;
  }
  const payload = buildReportPayload(notice);
  if (notice.action && (await postViaBot(botUrl, payload, notice.action))) return;
  if (!webhook) throw new Error("discord_bot failed and no webhook fallback is configured");
  const response = await fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`Discord webhook returned HTTP ${response.status}`);
}

/**
 * 運営が措置した投稿・絵文字が編集されたことを知らせる（API-19）。措置は URI に結び付いていて
 * 編集では外れないので、運営が新しい内容を見て「元に戻す」かを判断できるようにする。
 * 措置が無ければ何もしない。送れなくても取り込みには影響させない。
 */
export async function notifyOperatorEdited(kind: "post" | "emoji", uri: string): Promise<void> {
  try {
    const actions = await operatorActionsFor(kind, [uri]);
    const action = actions.get(uri);
    if (!action) return;
    const webhook = config.reports.discordWebhookUrl;
    const botUrl = config.reports.discordBotInternalUrl;
    const payload = {
      content: "✏️ 運営が措置した内容が編集されました",
      embeds: [
        {
          title: kind === "post" ? "投稿の編集" : "カスタム絵文字の更新",
          fields: [
            { name: "措置", value: action === "blur" ? "全体にぼかす" : "全体非表示", inline: true },
            { name: "URI", value: uri, inline: false },
            {
              name: "対応",
              value: "措置は残っています。新しい内容を確認し、必要なら元の通知から元に戻してください。",
              inline: false,
            },
          ],
        },
      ],
      allowed_mentions: { parse: [] },
    };
    const subject: ReportActionSubject = { t: kind, u: uri };
    if (await postViaBot(botUrl, payload, subject)) return;
    if (!webhook) return;
    await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    console.error("[ERROR][report] failed to notify an edited moderated item:", error);
  }
}
