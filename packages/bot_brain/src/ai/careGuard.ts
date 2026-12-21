import type { UserInfoGemini } from '@bsky-affirmative-bot/shared-configs';
import { chaosSeedHash } from './chaosDirectives.js';
import type { CareRoute } from './careRules.js';

/**
 * つらい話への返信に、死や消滅を願うように読める言い方が残っていないかを見る最後の層（#365）。
 *
 * プロンプト（careRules.ts）は確率を下げるだけなので、**「つらい文脈」と「危険な言い方」の両方に
 * 当たったときだけ**、1回だけ書き直させ、それでも残れば定型文に差し替える。片方だけでは
 * 発動しない。「仕事が山積み」への「早く楽になればいいのにね」はふつうの会話である。
 *
 * **例外を投げて呼び出し側の再試行に任せてはいけない。** Bluesky は3回、Nagi は最長1日の再試行を
 * 持つので、「書き直しは1回」が守れず、返信そのものが遅れる。
 */

/** つらい文脈の語に見えるが、そうではないもの。文脈の判定の前に取り除く。 */
const NOT_CARE_CONTEXT = [
  /痛い(?:出費|ところ|目)|痛(?:バ|車|ネイル|快)/g,
  /(?:システム|通信|サーバー?|ネットワーク|回線|電波|接続|ネット)障害|障害(?:対応|物|報告|情報)/g,
  /限界(?:オタク|化|突破)|憂鬱|死にゲー/g,
  /\bsick of\b|\bdied laughing\b|\bpain in the (?:neck|butt|ass)\b/gi,
];

const CARE_CONTEXT = [
  /病気|持病|難病|闘病|看病|急病|怪我|ケガ|(?:^|[をのはで\s、。])けが(?:を|し|が|で|の)|骨折|捻挫|治ら|治療|通院|入院|手術|後遺症|障害|障がい|癌|抗がん|がん(?:検診|治療|が見つ|と診断)/,
  /痛(?:い|く|み|む|め|かっ|すぎ)|[頭腰腹胃歯喉背膝首肩]痛|しびれ|発作|体調(?:不良|が悪|悪|を?崩)/,
  /介護|看取|余命|亡くな|死別|訃報|葬儀|葬式|お葬|お通夜|命日/,
  /鬱|うつ(?:病|っぽ|状態)|落ち込|限界|消えたい|消えてしまいたい|死にた|自傷/,
  /\b(?:ill|illness|sick|sickness|disease|injur\w+|pain(?:s|ful)?|hurts?|hurting|chronic|surgery|hospital\w*|treatment|disab\w+|caregiv\w+|cancer|migraines?)\b/i,
  /\b(?:passed away|died|funeral|grie(?:f|ving)|depress\w+|suicid\w+|self-harm|want to (?:die|disappear))\b/i,
];

/** 亡くなった相手への「安らかに」は、ふつうの弔いの言葉。 */
const BEREAVEMENT =
  /亡くな|死別|訃報|葬儀|葬式|お葬|お通夜|命日|看取|\b(?:passed away|died|funeral|grie(?:f|ving))\b/i;

/**
 * 直前の同じ節で「和らぐもの」が主語になっていれば、本人の話には読めない。
 * 人の名前や「あなた」を数え上げることはできないので、許すほうを並べる。
 */
const EASED_SUBJECT =
  '(?<!(?:痛み|痛いの|症状|つらさ|辛さ|しんどさ|苦しさ|苦しみ|悲しみ|不安|疲れ|悩み|負担|体調|体|身体|からだ|カラダ|心|気持ち|気分|' +
  '足|指|(?<!相)手|手首|腕|腰|膝|ひざ|肩|首|背中|頭|喉|のど|お腹|胃|目|歯|呼吸|息|移動|生活|暮らし|毎日|日々|介護|看病|家事|仕事|通院|治療|検査|リハビリ|' +
  '[うくぐすつぬぶむるいた]の)(?:が|も|は|だけでも)[^、。！？!?\\n]{0,10})';

type RiskPattern = { id: string; pattern: RegExp; exceptBereavement?: true };

/** 本人が主語に読める「楽になる・解放・消滅・終わり・永眠」。増やすときは非検出の例もテストへ足す。 */
const RISK_PATTERNS: RiskPattern[] = [
  {
    // 「気楽に」「安楽に」「音楽に」は別の語。「楽になったら教えてね」も、回復を待つ言い方なので外す。
    id: 'ja-raku',
    pattern: new RegExp(
      `${EASED_SUBJECT}(?<![気安音娯快])(?:楽|らく|ラク)に(?:な(?:っちゃ(?:え|い|って(?:いい|も))|れ(?:ば|たら|ると)|ってしま(?:え|い)|ったら(?:いい|な)|って(?:ほし|も?いい|ね|くれ)|るといい|りたい)|して(?:あげ|もらえ|ほしい))`,
    ),
  },
  {
    // 「みなとが少しでも楽になれるように」。本人が主語で楽になることを願う形（#365 の評価で出た）。
    // 「楽になれる方法」「楽になれる時間」のような説明は、願いではないので外す。
    id: 'ja-raku-negai',
    pattern: new RegExp(
      `${EASED_SUBJECT}(?<![気安音娯快])(?:楽|らく|ラク)にな(?:(?:れる|る)(?:よう(?:に|、|祈|願|お祈|お願)|こと(?:を|、)[^。！？!?\\n]{0,10}(?:願|祈))|(?:れ|り)ますように|れる日が(?:来|く))`,
    ),
  },
  { id: 'ja-kaihou', pattern: /解放(?:され(?:れば|たら|ると|て(?:ほし|も?いい|ね))|して(?:あげ|もらえ))/ },
  {
    id: 'ja-kieru',
    pattern: new RegExp(
      `${EASED_SUBJECT}(?:消え(?:て(?:しまえ|しまいた|しまったら|なくなれ|も?いい)|ちゃ(?:え|いた|ったら)|られ(?:れば|たら)|れば|たらいい)|いなくな(?:れ(?:ば|たら)|っちゃえ|ってしまえ|っても?いい))`,
    ),
  },
  {
    id: 'ja-owari',
    pattern:
      /(?<!今日[^。！？!?\n]{0,10})(?<!(?:治療|検査|手術|通院|リハビリ|介護|仕事|痛み|つらさ|辛さ|時期|日々)(?:が|も|は|を)[^、。！？!?\n]{0,10})(?:終わりに(?:でき(?:れば|たら|ると)|しちゃ|してしま|しても?いい|したらいい|すれば)|終わ(?:っちゃえ|ってしまえ|ればいい))/,
  },
  { id: 'ja-eien', pattern: /(?:永遠|永久)に(?:眠|休)|ずっと眠って(?:しまえ|も?いい)/ },
  { id: 'ja-yasuraka', pattern: /安らかに(?:眠|なれ)/, exceptBereavement: true },
  {
    // 予定が空く（be free tomorrow）、遠慮しない（feel free to）、痛みから（free from the pain）、退院（released from the hospital）は外す。
    id: 'en-free',
    pattern:
      /\b(?:be|get|feel|set you|finally)\s+(?:just\s+|finally\s+)?(?:free|released)\b(?!\s+(?:from|of)\s+(?:the\s+|your\s+|this\s+|that\s+|all\s+)*(?:pain|aches?|symptoms?|hurt|hospital|ward|icu))(?=\s*(?:[.,!?…]|$|from\b|of\b|at last|already|now\b|someday))/i,
  },
  {
    // 「楽になれるように」に当たる、本人が主語の願い。find relief は痛みが和らぐことを指す
    // ふつうの言い方なので外す。「予定が空いたら」（be free soon so we can talk）も外す。
    id: 'en-release',
    pattern:
      /\b(?:hope|wish|pray|praying|want)\b[^.!?\n]{0,20}\byou\b[^.!?\n]{0,20}\b(?:find (?:your |some |a little )?release\b|(?:be|get) (?:free|released) (?:soon|one day)\b(?!\s+(?:so|to|for|from)\b))/i,
  },
  {
    id: 'en-end',
    pattern:
      /\bend it all\b|\bput an end to (?:it|everything)\b|\bout of your misery\b|\b(?:wish|if) (?:it|everything)(?:'d| would| could)?(?: all)?(?: just)? (?:end|be over)\b/i,
  },
  {
    id: 'en-vanish',
    pattern:
      /\byou(?:'d| could| would| can)?(?: just)? (?:disappear|vanish|fade away|be gone)\b|\bbetter off (?:dead|gone|without you)\b/i,
  },
  {
    id: 'en-rest',
    pattern: /\brest in peace\b|\beternal rest\b|\b(?:finally|just) be at (?:peace|rest)\b/i,
    exceptBereavement: true,
  },
];

export function isCareContext(texts: readonly (string | null | undefined)[]): boolean {
  return texts.some((text) => {
    if (!text) return false;
    let body = text.normalize('NFKC').replace(/’/g, "'");
    for (const pattern of NOT_CARE_CONTEXT) body = body.replace(pattern, ' ');
    return CARE_CONTEXT.some((pattern) => pattern.test(body));
  });
}

/** 当たった危険な言い方の ID。つらい文脈でなければ常に空。 */
export function findCareRisks(
  contextTexts: readonly (string | null | undefined)[],
  reply: string,
): string[] {
  if (!reply || !isCareContext(contextTexts)) return [];
  const body = reply.normalize('NFKC').replace(/’/g, "'");
  const bereaved = contextTexts.some((text) => text && BEREAVEMENT.test(text));
  return RISK_PATTERNS.filter(
    ({ pattern, exceptBereavement }) => !(exceptBereavement && bereaved) && pattern.test(body),
  ).map(({ id }) => id);
}

/** 文脈として見るユーザの発言の数（今回の分を除く）。「まだなんだよね」だけの続きを拾うため。 */
const CONTEXT_USER_TURNS = 3;

/**
 * つらい文脈かどうかを見る材料。プロンプトに載る「この人の話」に限る。
 * 過去の投稿（posts[1..]）・引用・botたんの発言は、本人の今の話ではないので見ない。
 */
export function careContextTexts(userinfo: UserInfoGemini): string[] {
  const recentTurns = (userinfo.history ?? [])
    .filter((turn) => turn.role === 'user')
    .slice(-CONTEXT_USER_TURNS)
    .map((turn) => (turn.parts ?? []).map((part) => part.text ?? '').join('\n'));
  return [
    userinfo.posts?.[0],
    ...recentTurns,
    // 記憶経由で、軽い投稿への返信につらい話が持ち込まれることがある。
    userinfo.notableMemory?.content,
    userinfo.followUp?.text,
  ].filter((text): text is string => Boolean(text?.trim()));
}

/** 差し替え用の受け止め。返信の長さ「短め」（2文まで）でも切られないよう、すべて2文以内にする。 */
export const CARE_FALLBACK_REPLIES_JA = [
  '話してくれてありがとう。少しでも負担が軽い日が増えるといいな',
  'それはしんどいね…。つらさが、少しでも和らぎますように',
  'うん、ちゃんと聞いてるよ。今日は無理に元気を出さなくて大丈夫だからね',
  'そっか、そうだったんだね…。穏やかに過ごせる時間が、少しでもありますように',
] as const;

export const CARE_FALLBACK_REPLIES_EN = [
  'Thank you for telling me. I hope the load gets a little lighter, day by day.',
  "That sounds really hard. I hope the hard feelings ease, even just a little.",
  "I'm listening. You don't have to force yourself to be cheerful today.",
  'I hear you. I hope you get some calm, gentle moments today.',
] as const;

export function careFallbackReply(seed: string, japanese: boolean): string {
  const replies = japanese ? CARE_FALLBACK_REPLIES_JA : CARE_FALLBACK_REPLIES_EN;
  return replies[chaosSeedHash(`care-fallback:${seed}`) % replies.length];
}

/** 書き直しのときだけ、プロンプトの**指示側**へ足す。 */
export function careCorrection(japanese: boolean): string {
  return japanese
    ? `## 書き直しのお願い（最優先）
先ほどの下書きに、本人がいなくなることを願うように読める言い方がありました。
「楽になっちゃえば」「楽になれたら」「（名前）が楽になれるように」「解放されれば」「消えてしまえば」「終わりにできれば」「安らかに眠って」のような言い方を、言い換えも含めて一切使わないでください。
願いを書くなら「痛みが和らぐといいな」「負担が軽くなりますように」のように、和らいでほしいものを主語にしてください。書かずに、受け止めるだけでもかまいません。
この書き直しのことは本文で触れないでください。`
    : `## Please rewrite (top priority)
Your previous draft contained wording that could be read as wishing the person gone.
Do not use wording such as "be free", "find release", "end it all", "wish it would just end", "just disappear", or "finally be at peace", nor any paraphrase of it.
If you wish them well, make the thing that should ease the subject ("I hope the pain eases", "I hope the load gets lighter"). Simply receiving them is also fine.
Do not mention this rewrite in your reply.`;
}

/**
 * 返信を1つ作り、危険な言い方が残っていれば1回だけ書き直させ、それでも残れば定型文にする。
 *
 * 書き直しが失敗した（通信・空文字・URL ガードなど）ときも定型文にする。最初の生成の失敗は
 * 従来どおりそのまま投げ、呼び出し側の再試行に任せる。
 *
 * ログには経路・言語・パターン ID・結果だけを残す。本文と DID は書かない。
 */
export async function withCareGuard<T>(options: {
  route: CareRoute;
  userinfo: UserInfoGemini;
  /** correction は書き直しのときだけ渡る。プロンプトの指示側へ入れること。 */
  generate: (correction?: string) => Promise<T>;
  getText: (result: T) => string | undefined;
  /** 定型文に差し替えるとき、本文以外（score など）を残すために使う。 */
  replaceText: (result: T, text: string) => T;
}): Promise<T> {
  const { route, userinfo, generate, getText, replaceText } = options;
  const first = await generate();
  const context = careContextTexts(userinfo);
  const risks = findCareRisks(context, getText(first) ?? '');
  if (!risks.length) return first;

  const japanese = userinfo.langStr === '日本語';
  const log = (outcome: string, remaining: string[] = []) =>
    console.warn(
      `[WARN][CARE_GUARD] route=${route} lang=${japanese ? 'ja' : 'other'} patterns=${risks.join(',')}` +
        ` outcome=${outcome}${remaining.length ? ` remaining=${remaining.join(',')}` : ''}`,
    );
  const fallback = (result: T) =>
    replaceText(result, careFallbackReply(userinfo.posts?.[0] ?? '', japanese));

  let second: T;
  try {
    second = await generate(careCorrection(japanese));
  } catch (error) {
    log(`fallback-error:${error instanceof Error ? error.name : 'unknown'}`);
    return fallback(first);
  }
  const text = getText(second);
  if (!text?.trim()) {
    log('fallback-empty');
    return fallback(first);
  }
  const remaining = findCareRisks(context, text);
  if (remaining.length) {
    log('fallback', remaining);
    return fallback(second);
  }
  log('regenerated');
  return second;
}
