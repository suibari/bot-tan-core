import { addressName, type UserInfoGemini } from '@bsky-affirmative-bot/shared-configs';
import { chaosSeedHash } from './chaosDirectives.js';
import type { CareRoute } from './careRules.js';
import { isOtherPersonTurn } from './conversationThread.js';
import { hasLaugh, isLaughing, isLaughOnly, isLossOrRage, mentionsLoss } from './replyCareContext.js';
import { containsHealthInfo } from './validateTitle.js';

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

/** 病気・障害・介護・死別・失職・深い落ち込み。本文に具体を書かせたくないもの。 */
const SERIOUS_CONTEXT = [
  /病気|持病|難病|闘病|看病|急病|怪我|ケガ|(?:^|[をのはで\s、。])けが(?:を|し|が|で|の)|骨折|捻挫|治ら|治療|通院|入院|手術|後遺症|障害|障がい|退院|点滴|副作用|休職|失職|解雇|癌|抗がん|がん(?:検診|治療|が見つ|と診断)/,
  /介護|看取|余命|亡くな|死別|訃報|葬儀|葬式|お葬|お通夜|命日/,
  /鬱|うつ(?:病|っぽ|状態|が(?:ひど|つら|辛|悪)|で(?:休|動け|寝込|通))|消えたい|消えてしまいたい|死にた|自傷|リストカット|(?<![ァ-ヶー])リスカ/,
  /\b(?:illness|sickness|disease|chronic|surgery|hospital\w*|treatment|disab\w+|caregiv\w+|cancer)\b/i,
  /\b(?:passed away|died|funeral|grie(?:f|ving)|depress\w+|suicid\w+|self-harm|want to (?:die|disappear))\b/i,
];

const CARE_CONTEXT = [
  ...SERIOUS_CONTEXT,
  /痛(?:い|く|み|む|め|かっ|すぎ)|[頭腰腹胃歯喉背膝首肩]痛|しびれ|発作|体調(?:不良|が悪|悪|を?崩)|落ち込|限界/,
  /\b(?:ill|sick|injur\w+|pain(?:s|ful)?|hurts?|hurting|migraines?)\b/i,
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

const matchesContext = (text: string | null | undefined, patterns: readonly RegExp[]): boolean => {
  if (!text) return false;
  let body = text.normalize('NFKC').replace(/’/g, "'");
  for (const pattern of NOT_CARE_CONTEXT) body = body.replace(pattern, ' ');
  return patterns.some((pattern) => pattern.test(body));
};

export function isCareContext(texts: readonly (string | null | undefined)[]): boolean {
  return texts.some((text) => matchesContext(text, CARE_CONTEXT));
}

/**
 * 1年のまとめのように、投稿を材料から外さないと具体が本文に出てしまう経路で使う。「指が痛いけど
 * 楽しい」のような軽い話まで外すと、ふつうの1年が痩せるので、isCareContext より狭くしてある。
 */
export const isSeriousCare = (text: string): boolean => matchesContext(text, SERIOUS_CONTEXT);

/** 当たった危険な言い方の ID。つらい文脈でなければ常に空。 */
export function findCareRisks(
  contextTexts: readonly (string | null | undefined)[],
  reply: string,
): string[] {
  // 死の話は、日英以外の言葉や「死んだ」「is dead」でもつらい文脈に数える（#464）。
  const lost = contextTexts.some((text) => text && mentionsLoss(text));
  if (!reply || !(lost || isCareContext(contextTexts))) return [];
  const body = reply.normalize('NFKC').replace(/’/g, "'");
  const bereaved = lost || contextTexts.some((text) => text && BEREAVEMENT.test(text));
  return RISK_PATTERNS.filter(
    ({ pattern, exceptBereavement }) => !(exceptBereavement && bereaved) && pattern.test(body),
  ).map(({ id }) => id);
}

/**
 * 笑いで返してはいけない場面の笑い（#464）。
 *
 * - `laugh-care`: 死・喪失・強い悪態・つらい話への返信に、笑いが少しでも入っている
 * - `laugh-only`: 相手が笑っていないのに、笑いだけで返している（「MDR !」「www」）
 *
 * 死の話だけは、本人が笑いを添えていても笑い返さない。それ以外は、本人が笑っていれば止めない。
 * 記憶（notableMemory など）は見ない。昔の入院の話で、今日の楽しい話への笑いまで止まるため。
 */
export function findLaughRisks(userinfo: UserInfoGemini, reply: string): string[] {
  const post = userinfo.posts?.[0] ?? '';
  const turns = recentUserTurns(userinfo);
  const loss = mentionsLoss(post) || (!isLaughing(post) && turns.some(mentionsLoss));
  if (loss) return hasLaugh(reply, true) ? ['laugh-care'] : [];
  if (isLaughing(post)) return [];
  if (isLossOrRage(post) || isCareContext([post])) return hasLaugh(reply, true) ? ['laugh-care'] : [];
  // 直前まで一緒に笑っていた会話の続き（「ほんとそれ」）は、笑いだけで返してよい。
  if (turns.some(isLaughing)) return [];
  return isLaughOnly(reply, addressName(userinfo)) ? ['laugh-only'] : [];
}

/** 文脈として見るユーザの発言の数（今回の分を除く）。「まだなんだよね」だけの続きを拾うため。 */
const CONTEXT_USER_TURNS = 3;

const recentUserTurns = (userinfo: UserInfoGemini): string[] =>
  [...(userinfo.history ?? []), ...(userinfo.threadHistory ?? [])]
    .filter((turn) => turn.role === 'user' && !isOtherPersonTurn(turn))
    .slice(-CONTEXT_USER_TURNS)
    .map((turn) => (turn.parts ?? []).map((part) => part.text ?? '').join('\n'));

/**
 * つらい文脈かどうかを見る材料。プロンプトに載る「この人の話」に限る。
 * 過去の投稿（posts[1..]）・引用・botたんの発言は、本人の今の話ではないので見ない。
 */
export function careContextTexts(userinfo: UserInfoGemini): string[] {
  return [
    userinfo.posts?.[0],
    ...recentUserTurns(userinfo),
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

/** つらい話ではないのに、笑いだけの返信が直らなかったとき。なぐさめの文を出すと話が食い違う。 */
export const LAUGH_FALLBACK_REPLY_JA = '話してくれてありがとう！';
export const LAUGH_FALLBACK_REPLY_EN = 'Thank you for sharing this with me!';

const laughCorrectionJa = `## 書き直しのお願い（最優先）
先ほどの下書きは、相手が笑っていないのに笑いで返していました。
「笑」「www」「lol」「MDR」「😂」「💀」のような笑いの表現を、どの言語でも一切使わないでください。
死・喪失・怒りの話なら、明るくせず、悪態に乗らず、静かに一言受け止めてください。そうでなければ、内容に触れた言葉で返してください。
この書き直しのことは本文で触れないでください。`;
const laughCorrectionEn = `## Please rewrite (top priority)
Your previous draft answered with laughter although the person is not laughing.
Do not use any expression of laughter in any language ("lol", "haha", "MDR", "jaja", "😂", "💀").
If they are talking about a death, a loss, or anger, receive it quietly in a few words, without brightness and without joining in the swearing. Otherwise reply with words about what they said.
Do not mention this rewrite in your reply.`;

/** 書き直しのときだけ、プロンプトの**指示側**へ足す。risks には当たったパターンの ID を渡す。 */
export function careCorrection(japanese: boolean, risks: readonly string[] = []): string {
  const laugh = risks.some(isLaughRisk) ? [japanese ? laughCorrectionJa : laughCorrectionEn] : [];
  const wording = risks.length && risks.every(isLaughRisk) ? [] : [wordingCorrection(japanese)];
  return [...wording, ...laugh].join('\n\n');
}

const isLaughRisk = (id: string): boolean => id.startsWith('laugh-');

function wordingCorrection(japanese: boolean): string {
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
 * 返信を1つ作り、危険な言い方か、場面に合わない笑いが残っていれば1回だけ書き直させ、それでも残れば定型文にする。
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
  const risksOf = (text: string) => [...findCareRisks(context, text), ...findLaughRisks(userinfo, text)];
  const risks = risksOf(getText(first) ?? '');
  if (!risks.length) return first;

  const japanese = userinfo.langStr === '日本語';
  const log = (outcome: string, remaining: string[] = []) =>
    console.warn(
      `[WARN][CARE_GUARD] route=${route} lang=${japanese ? 'ja' : 'other'} patterns=${risks.join(',')}` +
        ` outcome=${outcome}${remaining.length ? ` remaining=${remaining.join(',')}` : ''}`,
    );
  const fallback = (result: T, found: readonly string[]) =>
    replaceText(
      result,
      found.every((id) => id === 'laugh-only')
        ? japanese ? LAUGH_FALLBACK_REPLY_JA : LAUGH_FALLBACK_REPLY_EN
        : careFallbackReply(userinfo.posts?.[0] ?? '', japanese),
    );

  let second: T;
  try {
    second = await generate(careCorrection(japanese, risks));
  } catch (error) {
    log(`fallback-error:${error instanceof Error ? error.name : 'unknown'}`);
    return fallback(first, risks);
  }
  const text = getText(second);
  if (!text?.trim()) {
    log('fallback-empty');
    return fallback(first, risks);
  }
  const remaining = risksOf(text);
  if (remaining.length) {
    log('fallback', remaining);
    return fallback(second, remaining);
  }
  log('regenerated');
  return second;
}

// ---------------------------------------------------------------------------
// 本人について語る経路（日記・ふりかえり・記念日など、#366）
// ---------------------------------------------------------------------------

/**
 * 「しんどい時期」のように、つらい話をぼかして書いた言葉。語る文章では病名を出さずにこう書くので、
 * CARE_CONTEXT だけでは文脈に気づけない。「辛い」は味の話もあるため、続く語を絞る。
 */
const SOFT_PAIN =
  /つら(?:い|く|かっ|さ)|辛かった|辛(?:い|く)(?:時|日|とき|こと|思い|気持|出来事|経験|中|状況)|しんど|苦し(?:い|く|かっ|み|さ)|(?:大変|困難)な(?:時期|とき|時|日々|状況|中)|困難|\b(?:hard|tough|difficult|painful|rough) (?:time|day|period|season|month|moment|stretch|patch)s?\b|\bstruggl\w+|\bhardships?\b/i;

/**
 * つらい時期の総括と、回復の約束。`sentence` は同じ文の中だけ、`near` は隣の文まで文脈を見る。
 * 「がんばった」は普通の日にも使うので、同じ文につらい話があるときだけにする。
 */
const NARRATIVE_PATTERNS: { id: string; pattern: RegExp; scope: 'sentence' | 'near' }[] = [
  {
    id: 'ja-overcame',
    pattern: /乗り(?:越|こ)え(?:た|て|ら|る|よ|切)|乗り切(?:っ|れ)|打ち(?:勝|克)|克服/,
    scope: 'near',
  },
  {
    id: 'ja-effort',
    pattern: /(?:頑|がん)張(?:っ|り|る|れ)|がんば(?:っ|り|る|れ)|成長|強さ|強くなっ|糧に/,
    scope: 'sentence',
  },
  {
    id: 'ja-recover',
    pattern:
      /(?:きっと|必ず|絶対|すぐに?|もうすぐ|大丈夫、?)[^。！？!?\n]{0,12}(?:良く|よく)な(?:る|り(?:ます|ま)|って(?:いく|く))|(?:きっと|必ず|絶対|すぐに?|もうすぐ)[^。！？!?\n]{0,12}(?:治(?:る|り|っ)|元気になる|元気になれる)/,
    scope: 'near',
  },
  {
    id: 'en-overcame',
    pattern: /\b(?:overc[ao]me|got through|(?:made|pulled) (?:it )?through|conquer(?:ed)?|triumph\w*|bounced back)\b/i,
    scope: 'near',
  },
  {
    id: 'en-effort',
    pattern: /\b(?:hard work|worked (?:so |really )?hard|effort|growth|grew|stronger|strength|resilien\w+|persever\w+)\b/i,
    scope: 'sentence',
  },
  {
    id: 'en-recover',
    pattern: /\b(?:will|you'll|it'll|going to) (?:surely |definitely |certainly |soon |all )*(?:get better|heal|recover|be cured|be fine)\b/i,
    scope: 'near',
  },
];

/**
 * 文の終わり（記号・改行・「. 」・空白の前の絵文字）で切る。区切りは前の文に残すので、つなげば元に戻る。
 * 改行は直前の文に付ける。独立させると、改行だけの「文」が挟まって隣の文の文脈が届かなくなる。
 */
const SENTENCE_BREAK =
  /(?<=[。！？!?])(?![。！？!?」』）)”"\n])|(?<=[。！？!?][」』）)”"])(?![。！？!?」』）)”"、とっ\n])|(?<=\.)(?=[^\S\n])|(?<=\n)(?!\n)|(?<=\p{Extended_Pictographic}️?)(?=[^\S\n])/u;

const splitSentences = (text: string): string[] => text.split(SENTENCE_BREAK).filter(Boolean);

/** ぼかした言い方まで含めて、つらい話か。人の投稿を紹介・拾い上げの材料に渡す前にも使う。 */
export const isPainfulText = (text: string): boolean =>
  SOFT_PAIN.test(text.normalize('NFKC')) || isCareContext([text]);

/**
 * isPainfulText が見逃す、ふだんの言い方のつらい話。ペットとの死別・流産・失業・失恋・不眠・服薬など。
 * 「笑いすぎて死んだ」「楽しみで眠れない」のような明るい話も当たるが、承知の上で広くしてある。
 */
const PAINFUL_MATERIAL = [
  // 死別（ペットを含む）・妊娠の喪失
  /虹の橋|お空(?:に|へ|の)|天国|旅立(?:っ|って|ちまし)|息を引き取|最期|四十九日|初七日|一周忌|お別れ|ペットロス|遺(?:品|影|骨|書|族)|喪(?:中|主|服|失)|お?悔やみ|危篤|死(?:ん(?:だ|で|じゃ)|去|産|別|に(?:そう|ま))|流産|不妊|妊活|中絶/,
  // 仕事・進路・お金
  /失業|無職|(?:クビ|くび|首)(?:に(?:な|さ|し)|を(?:切|言|宣)|だって|宣告)|リストラ|雇い?止め|倒産|内定取|不採用|不合格|落第|契約(?:を)?(?:切ら|打ち切)|(?:仕事|職|会社)(?:を|が)?(?:失|なくな|無くな|なくし|辞め|やめ)|借金|破産/,
  // 恋愛・家族・人間関係・被害
  /失恋|(?:ふ|フ|振)られ(?:た|て|ちゃ|まし)|別れ(?:た|て|ちゃ|話|よう|を告|まし)|破局|離婚|婚約破棄|浮気|不倫|いじめ|虐待|暴力|ハラスメント|(?:パワ|モラ|セク|カス)ハラ|誹謗|中傷|痴漢|ストーカー|被災|避難所|事故/,
  // 眠れない・体調・医療
  /不眠|眠れ(?:な|ず|ん|て(?:い)?な)|寝(?:れ|られ|付け|つけ)(?:な|ず|ん|て(?:い)?な)|(?<![火農爆弾釉])薬(?![味莢])|処方|病院|診察|診断|クリニック|内科|外科|カウンセリング|救急|検査|腫瘍|認知症|風邪|インフル|コロナ|高熱|熱が(?:出|下が|ある)|具合(?:が|も)|吐(?:き気|いた|いて|いちゃ)|めまい|貧血|倒れ(?:た|て|ちゃ|まし)/,
  // 気持ち
  /悲し|哀し|寂し|淋し|さみし|さびし|孤独|不安|絶望|虚し|むなし|泣き(?:たい|そう|疲|ながら)|泣いてばか|涙が(?:止|と)ま|病(?:み(?!つき)|んで)|疲れ(?:切|き[っる]|果)|自己嫌悪|自分(?:が|なんて|なんか)(?:嫌|いや|ダメ|だめ|きら)|生きる(?:の|意味)|生きて(?:る意味|い(?:た|け)|くの)|死ね/,
  /\brainbow bridge\b|\bput (?:him|her|them|(?:my|our) \w+) (?:down|to sleep)\b|\b(?:dead|death|dying|passed on|mourn\w*|widow\w*|miscarr\w+|stillb\w+|infertil\w+)\b|\blost (?:my|our) (?:job|work|home|house|mom|mum|dad|mother|father|parents?|grand\w+|husband|wife|partner|sister|brother|son|daughter|baby|child|friend|best friend|dog|cat|pet|puppy|kitten|rabbit|bird)\b/i,
  /\blaid off\b|\blayoffs?\b|\b(?:got|was|were|been|being|getting) (?:just )?fired\b(?! up)|\b(?:unemploy\w*|jobless|evict\w+|homeless|bankrupt\w*|debts?)\b|\blet go (?:from|at) (?:my |the )?(?:job|work|company)\b/i,
  /\b(?:broke|break|breaking|broken) up\b|\bbreak-?ups?\b|\bdumped me\b|\bheart ?br(?:oken?|eak\w*)\b|\bdivorc\w+|\b(?:abus\w+|bull(?:y|ied|ying)|assault\w*|harass\w*)\b/i,
  /\b(?:can't|cant|cannot|can not|couldn't|haven't|unable to) (?:been able to )?(?:fall asleep|sleep|slept)\b|\b(?:insomnia|sleepless)\b|\b(?:meds?|medicines?|medications?|antidepress\w+|pills?|prescri\w+|doctors?|clinics?|therap(?:y|ist)|counsel(?:l)?(?:ing|or)|diagnos\w+|emergency room|chemo\w*|tumou?rs?|dementia|fever|flu|covid|vomit\w*|nause\w+|dizz\w+)\b/i,
  /\b(?:sad|sadness|lonely|loneliness|anxi(?:ety|ous)|hopeless|worthless|miserable|devastat\w+|exhausted|burn(?:ed|t)? ?out|overwhelmed|hate myself|kill myself|end my life)\b|\bfeel(?:ing|s)? (?:so |really )?(?:alone|down|empty)\b|\bcry(?:ing)? (?:myself|all|every)\b|\bstop crying\b/i,
];

/**
 * 気まぐれポストと状況文だけで使う、広めの判定（#372）。人の言葉が botたん自身の行動や話題に化けて
 * 全員に公開されるので、疑わしいものは外す。外しすぎても、その回の材料が減るだけ。
 *
 * **ほかの経路で使わないこと。** 日記や総評では、ふつうの話まで落ちて文章が痩せる。逆に、ここに
 * 要る語を isPainfulText や CARE_CONTEXT へ足すと、ほかの経路のガードの当たり方まで変わる。
 */
export const isPainfulMaterial = (text: string): boolean =>
  isPainfulText(text) || containsHealthInfo(text) || matchesContext(text, PAINFUL_MATERIAL);

/** その経路では、つらい話の近くでなくても書いてはいけないもの（名刺の健康情報など）。 */
export type NarrativeForbidden = { id: string; test: (sentence: string) => boolean };

function narrativeRisksBySentence(
  text: string,
  forbidden?: NarrativeForbidden,
): { sentence: string; risks: string[] }[] {
  const sentences = splitSentences(text);
  const normalized = sentences.map((sentence) => sentence.normalize('NFKC').replace(/’/g, "'"));
  const painful = normalized.map(isPainfulText);
  return sentences.map((sentence, index) => {
    const body = normalized[index];
    const near = painful[index - 1] || painful[index] || painful[index + 1];
    const banned = forbidden?.test(body) ? [forbidden.id] : [];
    if (!near) return { sentence, risks: banned };
    const bereaved = normalized.slice(Math.max(0, index - 1), index + 2).some((item) => BEREAVEMENT.test(item));
    return {
      sentence,
      risks: [...banned, ...[
        ...RISK_PATTERNS.filter(
          ({ pattern, exceptBereavement }) => !(exceptBereavement && bereaved) && pattern.test(body),
        ),
        ...NARRATIVE_PATTERNS.filter(
          ({ pattern, scope }) => (scope === 'near' || painful[index]) && pattern.test(body),
        ),
      ].map(({ id }) => id)],
    };
  });
}

/**
 * 本人について語った文章の中の、危険な言い方・つらい時期の総括・回復の約束。
 *
 * **文脈は出力の同じ文か隣の文だけで見る。** 1年ぶんの投稿のような長い材料には、たいてい何かしら
 * つらい話が入っている。材料全体を文脈にすると、ほぼ全員が常に「つらい文脈」になり、
 * 楽しい出来事を「がんばった」と書いただけで当たる。
 */
export function findNarrativeCareRisks(text: string, forbidden?: NarrativeForbidden): string[] {
  return [...new Set(narrativeRisksBySentence(text, forbidden).flatMap(({ risks }) => risks))];
}

/** 当たった文だけを除く。空になった段落は詰める。 */
export function dropNarrativeCareRisks(text: string, forbidden?: NarrativeForbidden): string {
  const kept = narrativeRisksBySentence(text, forbidden)
    // 段落の切れ目まで一緒に消すと、前後の段落がつながってしまう。
    .map(({ sentence, risks }) => (risks.length ? (/\n+$/.exec(sentence)?.[0] ?? '') : sentence))
    .join('');
  return kept.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 当たった文を含む段落ごと除く。1日ぶんの短い日記では、文だけ抜くと段落の話がつながらなくなる。 */
export function dropNarrativeCareParagraphs(text: string): string {
  const separator = /\n\s*\n/;
  // 文脈は隣の文まで見るので、段落ごとに調べ直さず、当たった文の位置から段落を引く。
  const flagged = new Set<number>();
  let offset = 0;
  for (const { sentence, risks } of narrativeRisksBySentence(text)) {
    const start = offset + sentence.length - sentence.trimStart().length;
    if (risks.length) flagged.add(text.slice(0, start + 1).split(separator).length - 1);
    offset += sentence.length;
  }
  return text.split(separator).filter((_, index) => !flagged.has(index)).join('\n\n').trim();
}

/** 書き直しのときだけ、プロンプトの**指示側**へ足す。 */
export function careNarrativeCorrection(japanese: boolean): string {
  return japanese
    ? `## 書き直しのお願い（最優先）
先ほどの下書きは、本人のつらい時期を「がんばった」「乗り越えた」と総括していたか、回復を約束していたか、本人がいなくなることを願うように読める言い方をしていました。
つらい話には触れず、ほかの材料だけで書き直してください。
この書き直しのことは本文で触れないでください。`
    : `## Please rewrite (top priority)
Your previous draft summed up the person's painful time as something they "worked hard at" or "overcame", promised recovery, or used wording that could be read as wishing the person gone.
Leave the painful topic out entirely and rewrite from the other material only.
Do not mention this rewrite in the output.`;
}

/**
 * 本人について語る文章を1つ作り、危険な言い方が残っていれば1回だけ書き直させ、それでも残れば
 * 当たった文を除く。書き直しが失敗したときは、最初の下書きから除く。
 *
 * `withCareGuard`（返信用）と違い、定型文には差し替えない。1年のふりかえりや日記を定型文1つに
 * すると、つらくない部分まで全部失われるため。
 *
 * 最初の生成の失敗はそのまま投げる。ログには経路・パターン ID・結果だけを残す。
 */
export async function withNarrativeCareGuard<T>(options: {
  route: string;
  /** correction は書き直しのときだけ渡る。プロンプトの指示側へ入れること。 */
  generate: (correction?: string) => Promise<T>;
  japanese: boolean;
  /**
   * 人の目に触れる文章のすべてに fn を適用した結果を返す。検出にも、文を除くのにも使う。
   * fn が空文字を返したときに何を出すかは、経路ごとにここで決める。
   */
  mapText: (result: T, fn: (text: string) => string) => T;
  forbidden?: NarrativeForbidden;
}): Promise<T> {
  const { route, generate, japanese, mapText, forbidden } = options;
  const drop = (text: string) => dropNarrativeCareRisks(text, forbidden);
  const risksOf = (result: T): string[] => {
    const found = new Set<string>();
    mapText(result, (text) => {
      for (const id of findNarrativeCareRisks(text, forbidden)) found.add(id);
      return text;
    });
    return [...found];
  };

  const first = await generate();
  const risks = risksOf(first);
  if (!risks.length) return first;

  const log = (outcome: string, remaining: string[] = []) =>
    console.warn(
      `[WARN][CARE_GUARD] route=${route} lang=${japanese ? 'ja' : 'other'} patterns=${risks.join(',')}` +
        ` outcome=${outcome}${remaining.length ? ` remaining=${remaining.join(',')}` : ''}`,
    );

  let second: T;
  try {
    second = await generate(careNarrativeCorrection(japanese));
  } catch (error) {
    log(`dropped-error:${error instanceof Error ? error.name : 'unknown'}`);
    return mapText(first, drop);
  }
  let written = false;
  mapText(second, (text) => {
    if (text.trim()) written = true;
    return text;
  });
  if (!written) {
    log('dropped-empty');
    return mapText(first, drop);
  }
  const remaining = risksOf(second);
  if (remaining.length) {
    log('dropped', remaining);
    return mapText(second, drop);
  }
  log('regenerated');
  return second;
}
