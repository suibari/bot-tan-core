/**
 * careGuard.ts が使う語の一覧のうち、言語ごとの死・喪失・強い悪態と、笑いの表現（#464）。
 *
 * 2027-01-02、ペットの死を皮肉と強い悪態で書いたフランス語の投稿に、笑い（MDR）だけで返した。
 * careGuard.ts の CARE_CONTEXT は日英だけで、「死んだ」「is dead」も入っていなかった。
 *
 * **返信の経路だけで使う。** 日記や総評は CARE_CONTEXT を見て文面や材料を変えるので、ここの語を
 * CARE_CONTEXT へ移さないこと（悪態を書いただけの日が「つらい日」になる）。
 * 語を足すときは、当たる例と当たってはいけない例の両方を careMultilingual.test.ts へ足す。
 */

/** 語の境目。`\b` は é や ß を文字と見なさないので使えない。 */
const words = (source: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, 'iu');
const allWords = (source: string): RegExp => new RegExp(words(source).source, 'giu');

/** 死の語を使うが、死の話ではない言い回し。判定の前に取り除く。笑いすぎ・空腹・疲れ・ゲームなど。 */
const FIGURATIVE_DEATH = [
  // 日本語
  /(?:すぎ|過ぎ)て(?:もう|、|\s)*(?:笑い)?死|笑い死|死んだ(?:ように|ふり|魚の目|目)|[0-9]+回(?:も|くらい|ぐらい)?死ん|死んでも(?!らっ)|死亡(?:フラグ|遊戯)/g,
  // 英語
  allWords(
    "died (?:laughing|of (?:laughter|cuteness|embarrassment|cringe|boredom))|(?:i|we) (?:almost |nearly |literally |just |basically )*(?:died|(?:am |'m |was |were )dead)|died (?:[0-9]+|so many|a (?:few|million)) times|" +
      'dead (?:serious|set|on|tired|wrong|right|last|end|ends|inside|simple|easy|sexy)|(?:battery|phone|laptop|server|internet|meme|chat|game|twitter|punk|rock|chivalry|romance) (?:is|was|just) (?:dead|died)|(?:battery|phone|laptop|server) died',
  ),
  // フランス語
  allWords(
    "mort(?:e|s|es)? de (?:rire|faim|soif|fatigue|froid|chaud|trouille|peur|honte|sommeil)|(?:je suis|j'suis|chui|on est) (?:trop |tellement |juste |littéralement )*mort(?:e|s|es)?|point mort|nature morte|temps morts?|ivres? morts?|à mort",
  ),
  // スペイン語・ポルトガル語
  allWords(
    'muert[oa]s? de (?:la )?(?:risa|hambre|sueño|cansancio|miedo|calor|frío|amor|ganas|vergüenza)|(?:estoy|estamos) (?:muy |re ?|medio )*muert[oa]s?|d[ií]a de (?:los )?muertos|' +
      'mort[oa]s? de (?:rir|fome|sono|cansaço|medo|vergonha|saudades?|frio|calor|amor|vontade)|(?:estou|tô|to|tou|estamos) (?:muito |tão )*mort[oa]s?|morre(?:u|ram) de (?:rir|amores?)|eu luto|ponto morto|punto muerto',
  ),
  // ドイツ語
  allWords('vor lachen (?:fast )?gestorben|(?:fast )?gestorben vor lachen|(?:für|fuer) mich gestorben|(?:die )?hose ist tot'),
  // 韓国語・中国語
  /(?:웃|배고프|배고파|더워|추워|피곤해|졸려|귀여워|좋아|힘들어|심심해|부끄러워)[가-힣]{0,2}\s?죽(?:었|은)|죽은\s?듯|(?:나|난|저)\s?(?:진짜\s?)?죽었/g,
  /(?:笑|累|热|熱|冷|饿|餓|困|美|爱|愛|气|氣|烦|煩|忙|帅|帥|甜|香|酷|萌|渴|疼|痛|急|吓|嚇|可爱|可愛|开心|開心|高兴|高興|无聊|無聊|羡慕|羨慕|尴尬|尷尬)死(?:了|我|掉)|我(?:真的|真|要|快|快要)*死了/g,
];

/** 身近な人やペット。「なくした」を死別と読んでよい相手に限るために使う。 */
const FR_KIN =
  'père|mère|papa|maman|fils|fille|frère|sœur|soeur|mari|femme|grand-(?:père|mère)|papy|mamie|ami|amie|bébé|chat|chatte|chien|chienne|lapin|hamster|oiseau';
const ES_KIN =
  'padre|madre|papá|mamá|hij[oa]|herman[oa]|espos[oa]|marido|mujer|abuel[oa]|amig[oa]|bebé|gat[oa]|perr[oa]|mascota|conejo|pájaro';
const PT_KIN =
  'pai|mãe|filh[oa]|irmão|irmã|marido|esposa|avô|avó|vó|vô|amig[oa]|bebê|gat[oa]|cachorr[oa]|cão|coelho|passarinho';
const DE_KIN =
  'vater|mutter|papa|mama|sohn|tochter|bruder|schwester|mann|frau|opa|oma|freund|freundin|baby|katze|kater|hund|hündin|hase|vogel';

/** 人やペットの死・死別。 */
const LOSS = [
  /亡くな|死別|訃報|葬儀|葬式|お葬|お通夜|命日|看取|死ん(?:だ|で|じゃ)|死亡|死去|死産|流産|他界(?!隈)|急逝|息を引き取|虹の橋/,
  words(
    "passed away|died|funeral|grief|grieving|in mourning|(?:is|are|was|were|'s|he's|she's|found \\p{L}+) (?:now |really |actually |fucking )?dead|my dead \\p{L}+|(?:the )?death of (?:my|our)|" +
      '(?:put|putting) (?:him|her|them|(?:my|our) \\p{L}+) (?:down|to sleep)|lost (?:my|our) (?:mom|mum|dad|mother|father|grand\\p{L}+|husband|wife|sister|brother|son|daughter|baby|best friend|dog|cat|pet|puppy|kitten|rabbit|bird)|rainbow bridge|miscarriage|stillborn',
  ),
  words(
    `mort(?:e|s|es)?|décès|décédée?s?|decedee?s?|deuil|enterrement|funérailles|obsèques|fausse couche|(?:nous a|m'a) quittée?s?|(?:j'ai|on a|nous avons) perdu (?:mon|ma|mes|notre) (?:${FR_KIN})`,
  ),
  words(
    `muri[óo]|murieron|muert[oa]s?|muerte|falleci(?:ó|o|eron|do|da|miento)|entierro|velorio|de luto|(?:perdí|perdimos) a (?:mi|nuestr[oa]) (?:${ES_KIN})`,
  ),
  words(
    `morreu|morreram|mort[oa]s?|morte|falec(?:eu|eram|ido|ida|imento)|velório|enterro|luto|(?:perdi|perdemos) (?:o |a )?(?:meu|minha|nosso|nossa) (?:${PT_KIN})`,
  ),
  words(
    `gestorben|verstorben\\p{L}*|verstarb|starb|(?:ist|sind|war|waren) (?:\\p{L}+ ){0,2}tot|(?:der|den|dem|vom|zum|sein|seinen|ihr|ihren) tod|todes(?:fall|anzeige)|beerdigung|trauer(?:feier)?|eingeschläfert|` +
      `(?:mein(?:e|en)?|unser(?:e|en)?) (?:${DE_KIN}) verloren`,
  ),
  /죽었|죽은|죽어\s?(?:버렸|있)|돌아가셨|돌아가신|세상을\s?떠|별세|사망|장례|무지개\s?다리|떠나보냈|하늘나라/,
  /去世|过世|過世|逝世|离世|離世|病逝|葬礼|葬禮|喪禮|丧礼|追悼|流产|流產|彩虹桥|彩虹橋|死了|死掉/,
];

/** 悪態の語を使うが、喜びや強調として言っているもの。判定の前に取り除く。 */
const JOYFUL_SWEARING = [
  allWords(
    "fuck(?:ing)? (?:yes|yeah|yea)|hell yeah|fuck (?:this|that|these) (?:is|was|are|song|slaps|rocks)|fuck it,? we ball|goddamn(?:ed)? (?:good|great|beautiful|delicious|adorable|cute|amazing)|" +
      "(?:putain )?(?:de merde )?(?:c'est|c’est) (?:trop )?(?:génial|bon|bien|beau|ouf)|de puta madre|schei(?:ß|ss)e? (?:geil|gut|schön|egal|cool|lecker)",
  ),
  /(?:씨발|시발|씨팔)\s?(?:존나\s?|너무\s?|개\s?)*(?:좋|최고|귀여|맛있|재밌|재미있|행복|예쁘|이쁘|멋)|시발(?:점|역)/g,
  /(?:他)?[妈媽]的?(?:也|真的?|太|好)*(?:好(?!难|難|烦|煩|累|气|氣)|爽|棒|帅|帥|酷|香|可爱|可愛)/g,
];

/**
 * 怒りや悲しみをぶつける強い悪態。「putain」「fuck」1語のように、喜びでも言うものは入れない。
 * 判定の前に NFKC で正規化するので、ㅅㅂ・ㅆㅂ（互換字母）は U+1109 などの字母で書く。
 */
const STRONG_SWEARING = [
  /ふざけん?な|ふざけるな|ざけんな|くそったれ|(?:クソ|糞)(?:が(?=$|[\s。、！!？?…])|野郎|ったれ)|(?<![生必])死ね(?![るばなたてん])|ぶっ殺|くたばれ/,
  words(
    "fuck (?:you|off|this|that|my life|everything|everyone|them|him|her|it all|all of (?:this|you|it)|cancer|death)|fucking (?:hate|sucks?|bullshit|awful)|motherfuck\\p{L}*|(?:piece|pieces|load) of shit|goddamn(?:ed|it)?|son of a bitch|fml",
  ),
  words(
    "put(?:e|es)|(?:putain|bordel|saloperie|vie|journée|monde) de (?:\\p{L}+ de )?m+e+r+d+e+|m+e{2,}r+d+e+|fils de p(?:ute)?|nique (?:ta|sa|leur|la)|ntm|encul\\p{L}+|(?:va|allez) (?:te|vous) faire (?:foutre|enculer)|connards?|connasses?|salopes?|saloperie|(?:fait|font) chier",
  ),
  words(
    'hij[oa]s? de (?:la gran )?puta|hijueputa|me cago en \\p{L}+|put[oa] (?:mierda|vida|asco)|(?:a la|qué|que|vaya|una|de) mierda|la (?:concha|puta) (?:de tu madre|madre|que te parió)|chinga (?:tu|a tu) madre',
  ),
  words(
    'filh[oa]s? da puta|vai se f[ou]der|v[ãa]o se f[ou]der|vai (?:tomar no cu|à merda|a merda|pra puta que (?:te|o) pariu)|(?:que|puta|vida de) merda|merda de \\p{L}+|foda-se|vsf|fdp',
  ),
  words('\\p{L}*schei(?:ß|ss)e?|fick(?:t|en)? (?:dich|euch)|hurensohn|arschl[oö]ch(?:er)?|verfickt\\p{L}*|wichser|verpiss\\p{L}*'),
  /씨발|시발|씨팔|[\u1109\u110a]\u1107|개새끼|좆같|지랄|꺼져/,
  /[妈媽]的(?![\p{L}])|他[妈媽]的|操你|草泥马|狗屎|王八蛋|混蛋|去死|该死|該死|傻[逼屄]|煞笔|[滚滾]蛋/u,
];

/**
 * 笑いの表現。日本語の「笑」は「笑顔」「笑って」を拾わないよう、文末の記号として使うときだけにする。
 * ㅋ・ㅎ は NFKC で U+110F・U+1112 に変わるので、両方を書く。
 */
const LAUGH_SOURCE =
  '(?<![\\p{L}\\p{N}])(?:lo+l+(?:ol)*|lmf?ao+|rofl|m+d+r+|ptdr+|xd+|a?(?:ha){2,}h?|a?h(?:ah)+|(?:he){2,}h?|(?:hi){2,}h?|(?:ja){2,}j?|(?:je){2,}j?|k{3,}|(?:rs){2,}|jsjs\\p{L}*)(?![\\p{L}\\p{N}])' +
  '|[（(](?:笑|爆笑|わら)[）)]|(?<![大苦談微])笑(?=$|[\\s。、！!？?…~〜）)\\p{Extended_Pictographic}])|大?爆笑|笑死我?了?|ウケる|[あわ]はは+|[アワ]ハハ+|(?<!は)は{3,}|ハ{3,}' +
  '|(?<![\\p{Script=Latin}\\p{N}./])w{2,}(?![\\p{Script=Latin}\\p{N}.])|(?<=[\\p{Script=Hiragana}\\p{Script=Katakana}ー。！!])w(?![\\p{Script=Latin}\\p{N}.])|(?:(?<=[てで])|^)草(?=$|[\\s。！!w])' +
  '|[ㅋㅎ\\u110f\\u1112]{2,}|[哈呵嘻]{2,}|(?<!\\p{N})233+(?!\\p{N})|[😂🤣😹]';

const LAUGH = new RegExp(LAUGH_SOURCE, 'iu');
const LAUGH_ALL = new RegExp(LAUGH_SOURCE, 'giu');

/** 笑っていると本人が言葉で書いているもの。笑いの記号が無くても、笑いで返してよい。 */
const LAUGHING_WORDS = [
  /笑いすぎ|笑い死|笑いが止ま|笑った|わろた|ワロタ|웃겨|웃다가|好笑|笑死/,
  words(
    "laugh(?:ed|ing) (?:so hard|my ass off|out loud|at)|died laughing|can't stop laughing|cracked me up|mort(?:e|s|es)? de rire|muert[oa]s? de (?:la )?risa|me (?:meo|parto) de risa|(?:mort[oa]s?|morri|morrendo|chorando) de rir|vor lachen|totgelacht",
  ),
];

const normalize = (text: string): string => text.normalize('NFKC').replace(/’/g, "'");
const matches = (text: string, ignored: readonly RegExp[], patterns: readonly RegExp[]): boolean => {
  let body = normalize(text);
  for (const pattern of ignored) body = body.replace(pattern, ' ');
  return patterns.some((pattern) => pattern.test(body));
};

/** 人やペットの死・死別の話か。 */
export const mentionsLoss = (text: string): boolean => matches(text, FIGURATIVE_DEATH, LOSS);

/** 本人が笑っているか。💀 は「笑い死に」にも「死」にも使うので、笑いの根拠にしない。 */
export const isLaughing = (text: string): boolean =>
  LAUGH.test(normalize(text)) || LAUGHING_WORDS.some((pattern) => pattern.test(normalize(text)));

/**
 * 死・喪失・強い悪態の投稿か。笑いながらの悪態は、感情が溢れているのではないので外す。
 * 死・喪失は、笑いを添えていても外さない。
 */
export const isLossOrRage = (text: string): boolean =>
  mentionsLoss(text) || (!isLaughing(text) && matches(text, JOYFUL_SWEARING, STRONG_SWEARING));

/** 笑いを含む返信か。死の話では 💀 も笑いに読めるので、`skull` で含める。 */
export const hasLaugh = (reply: string, skull = false): boolean =>
  LAUGH.test(normalize(reply)) || (skull && /[💀☠]/u.test(reply));

/** 笑いだけの返信か（「MDR !」「www」「😂」）。呼びかけた名前と記号は数えない。 */
export function isLaughOnly(reply: string, name = ''): boolean {
  if (!hasLaugh(reply)) return false;
  const body = name ? normalize(reply).replaceAll(normalize(name), ' ') : normalize(reply);
  const rest = body.replace(LAUGH_ALL, ' ').replace(/(?<!\p{L})(?:so funny|trop drôle|que risa|qué risa|さん|ちゃん|くん)(?!\p{L})/giu, ' ');
  return !/[\p{L}\p{N}]/u.test(rest);
}
