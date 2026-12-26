/**
 * 通報通知の措置ボタンまわりの純粋関数（nagi_client change add-report-actions、API-19・API-20）。
 * discord.js に触れないのでそのままテストできる。
 */

/**
 * AppView が送ってくる、ボタンの対象。embed のフッターに書いて押下時に読み戻す。
 * emoji_comment はえもじずかんのコメント（bot-tan-core #386）。u はコメントの URI。
 */
export type ReportSubject = {
  t: 'post' | 'reaction' | 'emoji' | 'emoji_comment';
  u: string;
  r?: string;
  a?: string[];
};

export type ReportButtonAction = 'blur' | 'hide' | 'exclude';

export type OperatorTarget = {
  targetType: 'post' | 'reaction' | 'emoji' | 'emoji_author' | 'emoji_comment';
  targetKey: string;
  action: ReportButtonAction;
};

const FOOTER_PREFIX = 'report: ';
const DID = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;
const AT_URI = /^at:\/\/\S+$/;

export function reportFooter(subject: ReportSubject): string {
  return `${FOOTER_PREFIX}${JSON.stringify(subject)}`;
}

/** bot 自身の投稿のフッターだけを渡すこと（他人は編集できない）。形が崩れていれば null。 */
export function parseReportSubject(footer: string | null | undefined): ReportSubject | null {
  if (!footer?.startsWith(FOOTER_PREFIX)) return null;
  try {
    return normalizeReportSubject(JSON.parse(footer.slice(FOOTER_PREFIX.length)));
  } catch {
    return null;
  }
}

export function normalizeReportSubject(value: unknown): ReportSubject | null {
  const v = value as Partial<ReportSubject> | null;
  if (!v || (v.t !== 'post' && v.t !== 'reaction' && v.t !== 'emoji' && v.t !== 'emoji_comment'))
    return null;
  if (typeof v.u !== 'string' || !AT_URI.test(v.u)) return null;
  if (v.t === 'reaction' && (typeof v.r !== 'string' || !DID.test(v.r))) return null;
  const authors = Array.isArray(v.a) ? v.a.filter((did) => typeof did === 'string' && DID.test(did)) : [];
  return {
    t: v.t,
    u: v.u,
    ...(v.t === 'reaction' ? { r: v.r } : {}),
    ...(authors.length ? { a: authors.slice(0, 3) } : {}),
  };
}

/** ボタンの custom_id。対象はフッターから読むので、操作と作者の添字だけを持つ。 */
export const reportCustomId = (action: ReportButtonAction, index?: number) =>
  `rep:${action}${index === undefined ? '' : `:${index}`}`;
export const reportUndoCustomId = (action: ReportButtonAction, index?: number) =>
  `rep:undo:${action}${index === undefined ? '' : `:${index}`}`;
/** 作者単位の除外の確認（押した人にだけ見える）。元の通知を読み戻すためメッセージ ID を持つ。 */
export const reportConfirmCustomId = (index: number, messageId: string) =>
  `repc:${index}:${messageId}`;

export type ParsedReportCustomId =
  | { kind: 'apply' | 'undo'; action: ReportButtonAction; index?: number }
  | { kind: 'confirm'; index: number; messageId: string };

export function parseReportCustomId(customId: string): ParsedReportCustomId | null {
  let match = /^rep:(undo:)?(blur|hide|exclude)(?::(\d))?$/.exec(customId);
  if (match) {
    const action = match[2] as ReportButtonAction;
    const index = match[3] === undefined ? undefined : Number(match[3]);
    if ((action === 'exclude') !== (index !== undefined)) return null;
    return { kind: match[1] ? 'undo' : 'apply', action, ...(index !== undefined ? { index } : {}) };
  }
  match = /^repc:(\d):(\d{5,25})$/.exec(customId);
  return match ? { kind: 'confirm', index: Number(match[1]), messageId: match[2] } : null;
}

/** 押したボタンが指す措置の対象。対象に合わない操作なら null。 */
export function reportTarget(
  subject: ReportSubject,
  action: ReportButtonAction,
  index?: number,
): OperatorTarget | null {
  if (action === 'exclude') {
    const did = index === undefined ? undefined : subject.a?.[index];
    return did ? { targetType: 'emoji_author', targetKey: did, action } : null;
  }
  if (subject.t === 'post') return { targetType: 'post', targetKey: subject.u, action };
  if (action !== 'hide') return null;
  if (subject.t === 'reaction') return { targetType: 'reaction', targetKey: `${subject.r} ${subject.u}`, action };
  if (subject.t === 'emoji_comment') return { targetType: 'emoji_comment', targetKey: subject.u, action };
  return { targetType: 'emoji', targetKey: subject.u, action };
}

/** 投稿以外の対象に付ける全体非表示のボタン。 */
const HIDE_LABEL: Record<Exclude<ReportSubject['t'], 'post'>, string> = {
  reaction: 'リアクションを全体非表示',
  emoji: '絵文字を全体非表示',
  emoji_comment: 'コメントを全体非表示',
};

export type ButtonSpec = { customId: string; label: string; style: 'danger' | 'secondary' };

const shortDid = (did: string) => (did.length > 24 ? `${did.slice(0, 22)}…` : did);

/** 通知に付ける措置のボタン。BAN は無い。 */
export function reportButtons(subject: ReportSubject): ButtonSpec[] {
  const buttons: ButtonSpec[] =
    subject.t === 'post'
      ? [
          { customId: reportCustomId('blur'), label: '全体にぼかす', style: 'secondary' },
          { customId: reportCustomId('hide'), label: '全体非表示', style: 'danger' },
        ]
      : [
          {
            customId: reportCustomId('hide'),
            label: HIDE_LABEL[subject.t],
            style: 'danger',
          },
        ];
  (subject.a ?? []).forEach((did, index) =>
    buttons.push({
      customId: reportCustomId('exclude', index),
      label: `この人の絵文字をすべて全体非表示（${shortDid(did)}）`,
      style: 'secondary',
    }),
  );
  return buttons;
}

const ACTION_LABEL: Record<ReportButtonAction, string> = {
  blur: '全体にぼかしました',
  hide: '全体非表示にしました',
  exclude: 'この人の絵文字をすべて全体非表示にしました',
};
const UNDO_LABEL: Record<ReportButtonAction, string> = {
  blur: 'ぼかしを元に戻す',
  hide: '全体非表示を元に戻す',
  exclude: '作者の全体非表示を元に戻す',
};

export const undoButton = (action: ReportButtonAction, index?: number): ButtonSpec => ({
  customId: reportUndoCustomId(action, index),
  label: UNDO_LABEL[action],
  style: 'secondary',
});

const UNDONE_LABEL: Record<ReportButtonAction, string> = {
  blur: 'ぼかしを元に戻しました',
  hide: '全体非表示を元に戻しました',
  exclude: '作者の全体非表示を元に戻しました',
};

export function actionResultLine(target: OperatorTarget, actor: string, undone = false): string {
  const who = `（${actor}）`;
  const extra = target.targetType === 'emoji_author' ? `：${target.targetKey}` : '';
  return undone
    ? `↩️ ${UNDONE_LABEL[target.action]}${extra}${who}。`
    : `✅ ${ACTION_LABEL[target.action]}${extra}${who}。`;
}

/** 作者単位の全体非表示の確認文。広く効くので、件数とこれからの分も対象になることを示す。 */
export function excludeConfirmText(did: string, count: number): string {
  return [
    `⚠️ ${did} の絵文字を、すべて全体非表示にします。`,
    `・取り込み済みの ${count} 件と、これから登録する絵文字が対象です。`,
    '・本人を含む全員の候補から外れ、その人の絵文字を使ったリアクションも表示されなくなります。画像の配信も止めます。アカウントは止めません。',
    '実行しますか？',
  ].join('\n');
}

/** 自動判定の通知（絵文字）の作者。Bluemoji の URI でなければ null。 */
export function emojiAuthorOfUri(uri: string): string | null {
  const match = /^at:\/\/(did:[^/]+)\/blue\.moji\.collection\.item\/[^/]+$/.exec(uri);
  return match && DID.test(match[1]) ? match[1] : null;
}

const STYLE = { secondary: 2, success: 3, danger: 4 } as const;
type ButtonJson = { type: 2; style: number; custom_id: string; label: string; disabled?: boolean };
type RowJson = { type: 1; components: ButtonJson[] };

export const buttonJson = (spec: ButtonSpec): ButtonJson => ({
  type: 2,
  style: STYLE[spec.style],
  custom_id: spec.customId,
  label: spec.label.slice(0, 80),
});

/** ボタンを1行5個までに詰める（Discord の上限）。 */
export function rowsJson(buttons: ButtonJson[]): RowJson[] {
  const rows: RowJson[] = [];
  for (let i = 0; i < buttons.length; i += 5)
    rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  return rows;
}

/** 押されたボタンを別のボタンへ差し替えた行。ほかのボタンはそのまま残す。 */
export function replaceButton(rows: RowJson[], fromId: string, to: ButtonSpec): RowJson[] {
  return rows.map((row) => ({
    ...row,
    components: row.components.map((button) =>
      button.custom_id === fromId ? buttonJson(to) : button,
    ),
  }));
}

/** 元の操作ボタン（元に戻したあとに出し直す）。 */
export function applyButton(subject: ReportSubject | null, action: ReportButtonAction, index?: number): ButtonSpec {
  const fromSubject = subject ? reportButtons(subject).find((b) => b.customId === reportCustomId(action, index)) : undefined;
  return (
    fromSubject ?? {
      customId: reportCustomId(action, index),
      label: action === 'exclude' ? 'この人の絵文字をすべて全体非表示' : action === 'blur' ? '全体にぼかす' : '全体非表示',
      style: action === 'hide' ? 'danger' : 'secondary',
    }
  );
}
