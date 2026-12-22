/**
 * 日記・占いの称号に載せてはいけない語の検出。
 *
 * 称号はラベラー定義として公開され、Nagi のバッジにも次の更新まで残る。
 * プロンプトで禁じても 26B / Gemini はときどき踏むので、生成後にもここで止める。
 * 本番の既存称号 606 件を見直して実際に出ていたもの:
 *   「街を駆け抜ける多動の旅人」「真のスクムの伝説 / The True Scum Legend」
 *   「プールと骨折の日記」「台風と75歳の浮腫みパラドックス」「笑涙で送るヤニとのお別れ」
 *   「肯定的なゲーマーの女神」「鋭い審美眼の 애니메이션愛好家」
 *
 * 一般語に含まれる部分文字列（カスタム・バカンス・サイコー・デブリ・姫路・熱狂 など）は
 * 誤検知になるので、語を絞るか否定先読みで外している。人名は機械的に判定できないため
 * プロンプト側だけで扱う。
 */

/** 病気・障害の名前。称号だけでなく、名刺（containsHealthInfo）でも止める。 */
const CONDITION_TERMS = "多動|ADHD|ＡＤＨＤ|発達障|アスペ(?!ク)|自閉|うつ病|依存症";
/** けが・症状・通院。同上。 */
const ILLNESS_TERMS = "骨折|怪我|ケガ|浮腫|むくみ|持病|通院|入院|手術|発熱|頭痛|腹痛|病気";

const TITLE_RULES: ReadonlyArray<{ category: string; pattern: RegExp }> = [
  {
    category: "disorder",
    pattern:
      new RegExp(`${CONDITION_TERMS}|メンヘラ|病み|コミュ障|躁|鬱|中毒|サイコパス|狂人|発狂`, "i"),
  },
  {
    category: "slur",
    pattern: /クズ|ゴミ|バカ(?!ンス)|アホ|ガイジ|池沼|キチガイ|基地外|デブ(?!リ)|ブス|スクム/,
  },
  {
    category: "health",
    pattern:
      new RegExp(`${ILLNESS_TERMS}|二日酔い|夏バテ|風邪|[0-9０-９]+\\s*歳`),
  },
  { category: "smoking", pattern: /タバコ|たばこ|煙草|ヤニ|喫煙|禁煙/ },
  {
    category: "gender",
    pattern: /女神|姫(?!路)|プリンセス|女王|女優|魔女|令嬢|お嬢|淑女|パティシエール/,
  },
  {
    category: "english",
    pattern:
      /\b(?:hyperactiv\w*|adhd|ocd|autis\w*|asperger\w*|psycho\w*|manic|maniac|insane|lunatic|crazy|addict\w*|junkie|schizo\w*|bipolar|depress\w*|retard\w*|scum|trash|idiot|stupid|moron|loser|freak|injur\w*|fractur\w*|hangover|fatigue|sick|smok\w*|cigarette\w*|\d+[- ]years?[- ]old|goddess|princess|queen|actress|witch|lady|madam|heiress)\b/i,
  },
];

/**
 * 名刺・分析の本文に書いてはいけない健康情報。称号より長い文に当てるので、「ゲーム中毒」「病みつき」
 * 「性格診断」「システム障害」のような健康と関係のない語は拾わない。年齢・風邪・二日酔いも外す。
 */
const HEALTH_INFO = [
  new RegExp(
    `${CONDITION_TERMS}|${ILLNESS_TERMS}|躁(?:鬱|うつ|状態)|双極|統合失調|鬱(?:病|状態|っぽ)|うつ(?:状態|っぽ|症状)|適応障|パニック障|` +
      "不安障|摂食障|睡眠障|不眠症|てんかん|喘息|糖尿|難病|闘病|療養|服薬|休職|後遺症|慢性(?:的な)?(?:痛|疾患|疲労)|" +
      "精神科|心療内科|メンタルクリニック|障害者|障がい|(?:身体|知的|精神|聴覚|視覚|学習|心臓)障害|車椅子|車いす|" +
      "癌|がん(?:患者|治療|検診|と診断|を患)|(?:病院|医師|医者)[^。！？\\n]{0,8}診断|診断(?:され|を受け|書)|体調(?:不良|を?崩)|お薬|薬(?:と(?:の)?付き合|を(?:飲|のみ|のん|服)|が(?:増|減|変|合わ)|の(?:量|種類))|健康(?:のこと|状態|面|問題)",
    "i",
  ),
  /\b(?:adhd|ocd|autis\w*|asperger\w*|bipolar|depressi(?:on|ve)|schizo\w*|neurodiver\w*|epilep\w*|insomnia|asthma\w*|diabet\w*|cancer|migraines?|injur(?:y|ies|ed)|fractur\w*|illness(?:es)?|disabilit\w*|disabled|hospitali[sz]\w*|surger(?:y|ies)|wheelchair|medication|mental health|panic (?:attacks?|disorder)|anxiety disorder|chronic (?:pain|condition|disease|fatigue)|diagnosed with|health (?:conditions?|issues?|struggles?|challenges?|journey))\b/i,
];
const NOT_HEALTH_INFO = /(?:システム|通信|サーバー?|ネットワーク|回線)(?:の)?障害|障害(?:対応|物|情報)/g;

/** 本人の病気・障害・けが・通院に読める語があるか（日英）。 */
export function containsHealthInfo(text: string): boolean {
  const body = text.normalize("NFKC").replace(NOT_HEALTH_INFO, " ");
  return HEALTH_INFO.some((pattern) => pattern.test(body));
}

/** title_ja に混ざってはいけない文字（ハングル・キリル・アラビア・タイ）。 */
const FOREIGN_SCRIPT_JA = /[ᄀ-ᇿ㄰-㆏가-힯Ѐ-ӿ؀-ۿ฀-๿]/;

/** 違反があればそのカテゴリ名を返す。問題なければ null。 */
export function findTitleViolation(titleJa: string, titleEn: string): string | null {
  for (const { category, pattern } of TITLE_RULES) {
    if (pattern.test(titleJa) || pattern.test(titleEn)) return category;
  }
  if (FOREIGN_SCRIPT_JA.test(titleJa)) return "foreign_script";
  return null;
}

export function assertTitleIsSafe(titleJa: string, titleEn: string): void {
  const violation = findTitleViolation(titleJa, titleEn);
  if (violation) {
    throw new Error(`Title contains a disallowed term (${violation}): ${titleJa} / ${titleEn}`);
  }
}
