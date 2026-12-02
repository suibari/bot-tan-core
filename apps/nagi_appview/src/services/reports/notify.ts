import { config } from "../../config.js";
import { operatorActionsFor } from "../../queries/reportActions.js";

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
 * t: 対象の種類、u: 投稿または絵文字の URI、r: リアクションの送り手、a: 絵文字の作者（候補から外す対象）。
 */
export type ReportActionSubject = {
  t: "post" | "reaction" | "emoji";
  u: string;
  r?: string;
  a?: string[];
};

export type ReportNotice = {
  reporterDid: string;
  reason: ReportReason;
  comment: string;
  /** space / spaceMember は Nagi Space の Space とその参加者。emoji は絵文字そのもの。 */
  subjectType: "post" | "reaction" | "emoji" | "space" | "spaceMember";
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
};

const truncate = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

/** 本文中の @everyone などで運営チャンネルを鳴らさないよう、コードブロックに入れる。 */
const quote = (value: string, max: number) =>
  `\`\`\`\n${truncate(value.replaceAll("```", "ˋˋˋ") || "(本文なし)", max)}\n\`\`\``;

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
          : notice.subjectType === "space"
            ? "Nagi Space の Space"
            : "Nagi Space の参加者";
  const isSpace = notice.subjectType === "space" || notice.subjectType === "spaceMember";
  const fields = [
    { name: "理由", value: REASON_LABEL[notice.reason], inline: true },
    { name: "対象", value: target, inline: true },
    { name: isSpace ? (notice.subjectType === "space" ? "ホスト" : "参加者") : "作者", value: notice.authorDid, inline: false },
    { name: "通報者", value: notice.reporterDid, inline: false },
    { name: isSpace ? "URL" : "URI", value: notice.subjectUri, inline: false },
    {
      name: isSpace ? "Space のタイトル" : notice.subjectType === "post" ? "本文" : "絵文字",
      value: quote(notice.content, 900),
      inline: false,
    },
    ...(notice.contextText !== undefined
      ? [
          {
            name: isSpace ? "Space" : "リアクション先の投稿",
            value: quote(notice.contextText, 600),
            inline: false,
          },
        ]
      : []),
    ...(notice.emojiAuthorDids?.length
      ? [
          {
            name: "絵文字の作者",
            value: notice.emojiAuthorDids.join("\n").slice(0, 1000),
            inline: false,
          },
        ]
      : []),
    ...(notice.comment
      ? [{ name: "コメント", value: quote(notice.comment, 1000), inline: false }]
      : []),
  ];
  return {
    content: notice.reason === "botResponse"
      ? "💬 ユーザーからのフィードバック"
      : "🚩 ユーザーからの通報",
    embeds: [{ title: `${target}への${REASON_LABEL[notice.reason]}`, fields }],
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
