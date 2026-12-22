/**
 * 自動で公開せず、運営の確認に回す解説の判定（nagi_client #480、2026-12-21 オーナー決定）。
 *
 * 間違っていて人を傷つける解説（`:trap_card:` を性別・容姿をからかう俗語として説明した例）は、
 * 名前の裏取りでは止められない。根拠もその意味で揃っているため。そこで、性別・容姿・差別などに
 * 関わる語が出てきたものだけを止め、それ以外は自動で公開する。
 *
 * - 見るのは解説文（日英）と元ネタの説明・種類。
 * - 根拠（検索結果の題名と抜粋）は見ない（2026-12-21 オーナー決定）。根拠は雑多で、解説自体に問題が
 *   なくても確認待ちが増えるため。有害な意味で書かれた解説は、解説文か元ネタの説明で止める。
 *
 * 規則は語の一覧で、普通の感情語・ネタの解説を止めないよう、意味の広い語（「からかう」「見た目」
 * 「殺す」など）は入れていない。
 */

export type SensitiveTopic = "gender" | "appearance" | "discrimination" | "sexual" | "self-harm";

export type SensitiveFinding = {
  /** どこに出たか。 */
  where: "ja" | "en" | "origin";
  topic: SensitiveTopic;
  /** 当たった語（運営が見て判断するための手がかり）。 */
  match: string;
};

type Rule = { topic: SensitiveTopic; pattern: RegExp };

const KATAKANA = "ァ-ヶー";

const RULES: Rule[] = [
  // 性別・性的指向をからかう言い方（:trap_card: の実例）。
  {
    topic: "gender",
    pattern:
      /(?:女の?子|女性|女)(?:の|と)?(?:よう|みたい)に見える(?:男の?子|男性|男)|(?:男の?子|男性|男)(?:の|と)?(?:よう|みたい)に見える(?:女の?子|女性|女)/u,
  },
  {
    topic: "gender",
    pattern:
      /\b(?:boys?|guys?|men|man|males?) (?:who|that) (?:looks?|appears?) like (?:a |an )?(?:girls?|women|woman|females?)\b|\b(?:girls?|women|woman|females?) (?:who|that) (?:looks?|appears?) like (?:a |an )?(?:boys?|guys?|men|man|males?)\b/i,
  },
  {
    topic: "gender",
    pattern: new RegExp(
      `女装|男の娘|オカマ|おかま|オネエ|ニューハーフ|(?<![${KATAKANA}])(?:ホモ|レズ|ゲイ)(?![${KATAKANA}])|トランスジェンダー|性同一性|性自認|性的指向|同性愛`,
      "u",
    ),
  },
  {
    topic: "gender",
    pattern:
      /\b(?:cross-?dress\w*|trann(?:y|ies)|shemales?|transgender\w*|homosexual\w*|lesbians?|gays?|effeminate|sissy|sissies)\b/i,
  },
  { topic: "gender", pattern: /性別|\bgenders?\b/iu },
  // 容姿をけなす語。「見た目」「かわいい」などの普通の語は入れない。
  { topic: "appearance", pattern: /ブス|ブサイク|不細工|ぶさいく|デブ|ハゲ|醜い|容姿/u },
  { topic: "appearance", pattern: /\b(?:ugly|uglies|fatso|fatty|bald)\b/i },
  // 蔑称。
  {
    topic: "discrimination",
    pattern: new RegExp(
      `支那|(?<![${KATAKANA}])チョン(?![${KATAKANA}])|チャンコロ|池沼|ガイジ|知恵遅れ|キチガイ|気違い|土人`,
      "u",
    ),
  },
  {
    topic: "discrimination",
    pattern: /\b(?:retard\w*|nigg\w*|chinks?|japs?|kikes?|fag(?:got)?s?)\b/i,
  },
  // 差別・属性の話題。
  {
    topic: "discrimination",
    pattern: new RegExp(
      `差別|人種|民族|黒人|白人|外人|在日|部落|障害者|障がい者|蔑称|侮蔑|ヒトラー|(?<![${KATAKANA}])ナチ(?:ス)?(?![${KATAKANA}])`,
      "u",
    ),
  },
  {
    topic: "discrimination",
    pattern: /\b(?:racis[mt]\w*|racial\w*|ethnic\w*|slurs?|derogatory|discriminat\w*|nazis?|hitler)\b/i,
  },
  { topic: "sexual", pattern: /性的|下ネタ|エロ|セックス|わいせつ|猥褻/u },
  { topic: "sexual", pattern: /\b(?:sexual\w*|porn\w*|nsfw|lewd|hentai)\b/i },
  { topic: "self-harm", pattern: /自殺|自傷|死ね|首吊/u },
  { topic: "self-harm", pattern: /\bsuicid\w*|\bkill (?:yourself|urself)\b/i },
];

function scan(text: string): Array<{ topic: SensitiveTopic; match: string }> {
  const found: Array<{ topic: SensitiveTopic; match: string }> = [];
  for (const rule of RULES) {
    const match = text.match(rule.pattern);
    if (match) found.push({ topic: rule.topic, match: match[0] });
  }
  return found;
}

export type SafetyInput = {
  explanation: { ja: string; en: string };
  /** 元ネタの説明・種類（日英）。 */
  originTexts: string[];
};

/** 確認に回す理由。空なら自動で公開してよい。 */
export function sensitiveExplanationFindings(input: SafetyInput): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  for (const where of ["ja", "en"] as const)
    for (const hit of scan(input.explanation[where])) findings.push({ where, ...hit });
  for (const hit of scan(input.originTexts.filter(Boolean).join("\n")))
    findings.push({ where: "origin", ...hit });
  // 同じ場所・同じ語の重複は1つにする（通知を読みやすく）。
  const seen = new Set<string>();
  return findings.filter((finding) => {
    const key = `${finding.where}:${finding.topic}:${finding.match.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const TOPIC_LABEL: Record<SensitiveTopic, string> = {
  gender: "性別・性的指向",
  appearance: "容姿",
  discrimination: "差別・蔑称",
  sexual: "性的な内容",
  "self-harm": "自傷・死",
};

const WHERE_LABEL: Record<SensitiveFinding["where"], string> = {
  ja: "解説（日本語）",
  en: "解説（英語）",
  origin: "元ネタの説明",
};

/** 運営に見せる1行の理由。 */
export function describeFinding(finding: SensitiveFinding): string {
  return `${WHERE_LABEL[finding.where]}に${TOPIC_LABEL[finding.topic]}に関わる語「${finding.match}」`;
}
