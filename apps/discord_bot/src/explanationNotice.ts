/**
 * 絵文字の解説の通知（確認待ち・利用者の報告・作り直しの結果・解説なし）のボタンと入力欄の純粋関数（nagi_client #480）。
 * discord.js に触れないのでそのままテストできる。
 */
import {
  EMOJI_EXPLANATION_DESCRIPTION_MAX,
  EMOJI_EXPLANATION_HINT_MAX,
  EMOJI_EXPLANATION_PHRASE_MAX,
} from '@bsky-affirmative-bot/shared-configs';
import type { ButtonSpec } from './reportNotice.js';

/**
 * AppView が送ってくる、ボタンの対象。embed のフッターに書いて押下時に読み戻す。
 * k: 確認待ち（held）・公開中（published）・解説なし（failed）のどれか、u: 絵文字の URI、c: 画像の cid、
 * v: 通知に載せた文（failed は失敗の記録）のハッシュ。
 */
export type ExplanationSubject = { k: 'held' | 'published' | 'failed'; u: string; c: string; v: string };

export type ExplanationAction = 'approve' | 'reject' | 'dismiss' | 'withdraw' | 'regenerate';

const FOOTER_PREFIX = 'explanation: ';

export const explanationFooter = (subject: ExplanationSubject) =>
  `${FOOTER_PREFIX}${JSON.stringify(subject)}`;

export function normalizeExplanationSubject(value: unknown): ExplanationSubject | null {
  const v = value as Partial<ExplanationSubject> | null;
  if (!v || (v.k !== 'held' && v.k !== 'published' && v.k !== 'failed')) return null;
  if (typeof v.u !== 'string' || !/^at:\/\/did:[^/\s]+\/blue\.moji\.collection\.item\/[^/\s]+$/.test(v.u)) return null;
  if (typeof v.c !== 'string' || !/^[A-Za-z0-9]+$/.test(v.c)) return null;
  if (typeof v.v !== 'string' || !/^[0-9a-f]+$/.test(v.v)) return null;
  return { k: v.k, u: v.u, c: v.c, v: v.v };
}

/** bot 自身の投稿のフッターだけを渡すこと（他人は編集できない）。形が崩れていれば null。 */
export function parseExplanationSubject(footer: string | null | undefined): ExplanationSubject | null {
  if (!footer?.startsWith(FOOTER_PREFIX)) return null;
  try {
    return normalizeExplanationSubject(JSON.parse(footer.slice(FOOTER_PREFIX.length)));
  } catch {
    return null;
  }
}

/** ボタンの custom_id。作り直しは入力欄を開くだけで、送信（MODAL_ID）で実行する。 */
export const explanationCustomId = (action: ExplanationAction) => `exp:${action}`;
export const EXPLANATION_MODAL_ID = 'expm:regenerate';
export const EXPLANATION_HINT_INPUT_ID = 'hint';
export const EXPLANATION_PHRASE_INPUT_ID = 'phrase';
export const EXPLANATION_DESCRIPTION_INPUT_ID = 'description';

export function parseExplanationCustomId(customId: string): ExplanationAction | null {
  const match = /^exp:(approve|reject|dismiss|withdraw|regenerate)$/.exec(customId);
  return match ? (match[1] as ExplanationAction) : null;
}

const LABELS: Record<ExplanationAction, ButtonSpec> = {
  approve: { customId: explanationCustomId('approve'), label: '承認（このまま公開）', style: 'secondary' },
  reject: { customId: explanationCustomId('reject'), label: '却下（公開しない）', style: 'danger' },
  dismiss: { customId: explanationCustomId('dismiss'), label: 'そのままにする', style: 'secondary' },
  withdraw: { customId: explanationCustomId('withdraw'), label: '取り下げる', style: 'danger' },
  regenerate: { customId: explanationCustomId('regenerate'), label: '作り直す（言葉・元ネタを書く）…', style: 'secondary' },
};

const ACTIONS: Record<ExplanationSubject['k'], ExplanationAction[]> = {
  held: ['approve', 'reject', 'regenerate'],
  published: ['dismiss', 'withdraw', 'regenerate'],
  failed: ['regenerate'],
};

export const explanationButtons = (subject: ExplanationSubject): ButtonSpec[] =>
  ACTIONS[subject.k].map((action) => LABELS[action]);

/** その通知に出したボタンの操作か（確認待ちの通知に「取り下げる」は無い）。 */
export const explanationAllows = (subject: ExplanationSubject, action: ExplanationAction) =>
  ACTIONS[subject.k].includes(action);

/**
 * 処理した後に残すボタン。却下・取り下げの後は作り直しだけを押せるようにし、ほかはすべて押せなくする
 * （二度押し・別の人との重なりは AppView も断る）。別の人が先に決めていたとき（already）も、
 * それが却下・取り下げなら作り直せるので残す。
 */
export const stillEnabled = (action: ExplanationAction, status: ExplanationStatus): ExplanationAction[] =>
  (status === 'done' && (action === 'reject' || action === 'withdraw')) ||
  (status === 'already' && action !== 'regenerate')
    ? ['regenerate']
    : [];

/** AppView が付けるヒントの欄の名前の先頭（nagi_appview の services/moderation/notify.ts の hintFields）。 */
const HINT_FIELD_PREFIX = 'ヒント：';

/** 同じく、正しい言葉の欄（phraseFields）。運営が前回書いたものだけで、利用者の報告には付かない。 */
const PHRASE_FIELD_PREFIX = '正しい言葉：';

type NoticeFields = readonly { name: string; value: string }[] | undefined;

function noticeField(fields: NoticeFields, prefix: string, max: number): string {
  const field = fields?.find((item) => item.name.startsWith(prefix));
  const match = field && /^```\n([\s\S]*)\n```$/.exec(field.value);
  return match ? clip(match[1].trim(), max) : '';
}

/** 通知に載せたヒント（報告した人の記入・前回使ったもの）。入力欄の初期値にする。 */
export const noticeHint = (fields: NoticeFields) =>
  noticeField(fields, HINT_FIELD_PREFIX, EMOJI_EXPLANATION_HINT_MAX);

/** 通知に載せた、前回の作り直しで運営が書いた正しい言葉。入力欄の初期値にする。 */
export const noticePhrase = (fields: NoticeFields) =>
  noticeField(fields, PHRASE_FIELD_PREFIX, EMOJI_EXPLANATION_PHRASE_MAX);

/** Discord は UTF-16 の長さで数えるので、文字の途中で切らずに収める。 */
function clip(value: string, max: number): string {
  let out = '';
  for (const char of value) {
    if (out.length + char.length > max) break;
    out += char;
  }
  return out;
}

const COMPONENT_ACTION_ROW = 1;
const COMPONENT_TEXT_INPUT = 4;
const TEXT_INPUT_SHORT = 1;
const TEXT_INPUT_PARAGRAPH = 2;

/**
 * 作り直しの入力欄。どれも任意で、空のまま送れば添えずに作り直す。
 * 言葉と描写は運営が確かめたものとして使うので、初期値は運営が前回書いたものだけ。報告の記入は元ネタの欄にだけ入れる。
 */
export const explanationModal = (hint: string, phrase = '', description = '') => ({
  title: '絵文字の解説を作り直す',
  custom_id: EXPLANATION_MODAL_ID,
  components: [
    {
      type: COMPONENT_ACTION_ROW,
      components: [
        {
          type: COMPONENT_TEXT_INPUT,
          custom_id: EXPLANATION_PHRASE_INPUT_ID,
          style: TEXT_INPUT_SHORT,
          label: '正しい言葉（任意。文字の読み違い・別の表記を直す）',
          placeholder: '絵文字が表す言葉だけを書く（作品名は元ネタの欄へ）。例: 全肯定',
          required: false,
          max_length: EMOJI_EXPLANATION_PHRASE_MAX,
          ...(phrase ? { value: phrase } : {}),
        },
      ],
    },
    {
      type: COMPONENT_ACTION_ROW,
      components: [
        {
          type: COMPONENT_TEXT_INPUT,
          custom_id: EXPLANATION_DESCRIPTION_INPUT_ID,
          style: TEXT_INPUT_PARAGRAPH,
          label: '描写・使う場面（任意。確かめたことだけを書く）',
          placeholder: '作品名は下の欄へ。例: botたんが喜んでいる。うれしいときに使う（英語名があれば添える）',
          required: false,
          max_length: EMOJI_EXPLANATION_DESCRIPTION_MAX,
          ...(description ? { value: clip(description, EMOJI_EXPLANATION_DESCRIPTION_MAX) } : {}),
        },
      ],
    },
    {
      type: COMPONENT_ACTION_ROW,
      components: [
        {
          type: COMPONENT_TEXT_INPUT,
          custom_id: EXPLANATION_HINT_INPUT_ID,
          style: TEXT_INPUT_PARAGRAPH,
          label: '正しい元ネタ（任意。検索で裏が取れた分だけ使います）',
          placeholder: '作品名・人物名・曲名・話の題名・元の表記など。元の表記は「」で囲む。例: 作品名「元の台詞」',
          required: false,
          max_length: EMOJI_EXPLANATION_HINT_MAX,
          ...(hint ? { value: hint } : {}),
        },
      ],
    },
  ],
});

export type ExplanationStatus = 'done' | 'already' | 'stale' | 'not-found';

const DONE: Record<ExplanationAction, string> = {
  approve: '承認し、公開しました',
  reject: '却下しました（公開しません）',
  dismiss: 'そのままにしました（報告を閉じました）',
  withdraw: '取り下げました（解説を外しました）',
  regenerate: '作り直しを頼みました（書けるまで解説は出ません。公開できたときも書けなかったときも、新しい通知が届きます）',
};

/** 結果の1行。ヒントは利用者の記入を含むので、中身は書かず、付けたかどうかだけを示す（正しい言葉・描写も同じ）。 */
export function explanationResultLine(
  action: ExplanationAction,
  status: ExplanationStatus,
  actor: string,
  hinted = false,
  corrected = false,
  described = false,
): string {
  const who = `（${actor}）`;
  const notes = `${corrected ? '。正しい言葉あり' : ''}${described ? '。描写あり' : ''}${hinted ? '。ヒントあり' : '。ヒントなし'}`;
  switch (status) {
    case 'done':
      return `✅ ${DONE[action]}${action === 'regenerate' ? notes : ''}${who}。`;
    case 'already':
      return `ℹ️ もう処理されています${who}。`;
    case 'stale':
      return `⚠️ この通知の後で画像か解説が変わっています。新しい通知を確認してください${who}。`;
    case 'not-found':
      return `⚠️ 解説が見つかりません（絵文字が削除されたか、表示の対象から外れています）${who}。`;
  }
}

/** 長い本文でも、結果の行は必ず残す（Discord の上限は2,000字）。 */
export function appendResult(content: string, line: string): string {
  const room = 2_000 - line.length - 1;
  return `${content.length > room ? `${content.slice(0, Math.max(0, room - 1))}…` : content}\n${line}`;
}
