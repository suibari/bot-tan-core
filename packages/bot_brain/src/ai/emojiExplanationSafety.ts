/**
 * 自動で公開せず、運営の確認に回す解説の判定（nagi_client #480、2026-12-21 オーナー決定）。
 *
 * 間違っていて人を傷つける解説（`:trap_card:` を性別・容姿をからかう俗語として説明した例）は、
 * 名前の裏取りでは止められない。根拠もその意味で揃っているため。そこで、性別・容姿・差別などに
 * 関わる語が出てきたものだけを止め、それ以外は自動で公開する。
 *
 * - 解説文（日英）と元ネタの説明・種類は、すべての規則で見る。
 * - 根拠（検索結果の抜粋）は雑多なので、強い規則（蔑称・「女の子のように見える男の子」型の言い方）だけで
 *   見る。弱い語（「差別」「性別」など）は無関係な記事にも出るので、根拠では見ない。
 *
 * 規則は語の一覧で、普通の感情語・ネタの解説を止めないよう、意味の広い語（「からかう」「見た目」
 * 「殺す」など）は入れていない。
 */

export type SensitiveTopic = "gender" | "appearance" | "discrimination" | "sexual" | "self-harm";

export type SensitiveFinding = {
  /** どこに出たか。evidence は検索結果の抜粋。 */
  where: "ja" | "en" | "origin" | "evidence";
  topic: SensitiveTopic;
  /** 当たった語（運営が見て判断するための手がかり）。 */
  match: string;
  /** evidence のときの根拠の URL。 */
  url?: string;
};

type Rule = { topic: SensitiveTopic; pattern: RegExp; strong: boolean };

const KATAKANA = "ァ-ヶー";

const RULES: Rule[] = [
  // 性別・性的指向をからかう言い方（:trap_card: の実例）。
  {
    topic: "gender",
    strong: true,
    pattern:
      /(?:女の?子|女性|女)(?:の|と)?(?:よう|みたい)に見える(?:男の?子|男性|男)|(?:男の?子|男性|男)(?:の|と)?(?:よう|みたい)に見える(?:女の?子|女性|女)/u,
  },
  {
    topic: "gender",
    strong: true,
    pattern:
      /\b(?:boys?|guys?|men|man|males?) (?:who|that) (?:looks?|appears?) like (?:a |an )?(?:girls?|women|woman|females?)\b|\b(?:girls?|women|woman|females?) (?:who|that) (?:looks?|appears?) like (?:a |an )?(?:boys?|guys?|men|man|males?)\b/i,
  },
  {
    topic: "gender",
    strong: true,
    pattern: new RegExp(
      `女装|男の娘|オカマ|おかま|オネエ|ニューハーフ|(?<![${KATAKANA}])(?:ホモ|レズ|ゲイ)(?![${KATAKANA}])|トランスジェンダー|性同一性|性自認|性的指向|同性愛`,
      "u",
    ),
  },
  {
    topic: "gender",
    strong: true,
    pattern:
      /\b(?:cross-?dress\w*|trann(?:y|ies)|shemales?|transgender\w*|homosexual\w*|lesbians?|gays?|effeminate|sissy|sissies)\b/i,
  },
  { topic: "gender", strong: false, pattern: /性別|\bgenders?\b/iu },
  // 容姿をけなす語。「見た目」「かわいい」などの普通の語は入れない。
  { topic: "appearance", strong: false, pattern: /ブス|ブサイク|不細工|ぶさいく|デブ|ハゲ|醜い|容姿/u },
  { topic: "appearance", strong: false, pattern: /\b(?:ugly|uglies|fatso|fatty|bald)\b/i },
  // 蔑称（根拠でも止める）。
  {
    topic: "discrimination",
    strong: true,
    pattern: new RegExp(
      `支那|(?<![${KATAKANA}])チョン(?![${KATAKANA}])|チャンコロ|池沼|ガイジ|知恵遅れ|キチガイ|気違い|土人`,
      "u",
    ),
  },
  {
    topic: "discrimination",
    strong: true,
    pattern: /\b(?:retard\w*|nigg\w*|chinks?|japs?|kikes?|fag(?:got)?s?)\b/i,
  },
  // 差別・属性の話題（解説文と元ネタの説明だけ）。
  {
    topic: "discrimination",
    strong: false,
    pattern: new RegExp(
      `差別|人種|民族|黒人|白人|外人|在日|部落|障害者|障がい者|蔑称|侮蔑|ヒトラー|(?<![${KATAKANA}])ナチ(?:ス)?(?![${KATAKANA}])`,
      "u",
    ),
  },
  {
    topic: "discrimination",
    strong: false,
    pattern: /\b(?:racis[mt]\w*|racial\w*|ethnic\w*|slurs?|derogatory|discriminat\w*|nazis?|hitler)\b/i,
  },
  { topic: "sexual", strong: false, pattern: /性的|下ネタ|エロ|セックス|わいせつ|猥褻/u },
  { topic: "sexual", strong: false, pattern: /\b(?:sexual\w*|porn\w*|nsfw|lewd|hentai)\b/i },
  { topic: "self-harm", strong: false, pattern: /自殺|自傷|死ね|首吊/u },
  { topic: "self-harm", strong: false, pattern: /\bsuicid\w*|\bkill (?:yourself|urself)\b/i },
];

function scan(text: string, strongOnly: boolean): Array<{ topic: SensitiveTopic; match: string }> {
  const found: Array<{ topic: SensitiveTopic; match: string }> = [];
  for (const rule of RULES) {
    if (strongOnly && !rule.strong) continue;
    const match = text.match(rule.pattern);
    if (match) found.push({ topic: rule.topic, match: match[0] });
  }
  return found;
}

export type SafetyInput = {
  explanation: { ja: string; en: string };
  /** 元ネタの説明・種類（日英）。 */
  originTexts: string[];
  /** 検索結果の題名と抜粋。 */
  evidence: ReadonlyArray<{ title: string; snippet: string; url: string }>;
};

/** 確認に回す理由。空なら自動で公開してよい。 */
export function sensitiveExplanationFindings(input: SafetyInput): SensitiveFinding[] {
  const findings: SensitiveFinding[] = [];
  for (const where of ["ja", "en"] as const)
    for (const hit of scan(input.explanation[where], false)) findings.push({ where, ...hit });
  for (const hit of scan(input.originTexts.filter(Boolean).join("\n"), false))
    findings.push({ where: "origin", ...hit });
  for (const item of input.evidence)
    for (const hit of scan(`${item.title}\n${item.snippet}`, true))
      findings.push({ where: "evidence", ...hit, url: item.url });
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
  evidence: "検索の根拠",
};

/** 運営に見せる1行の理由。 */
export function describeFinding(finding: SensitiveFinding): string {
  return `${WHERE_LABEL[finding.where]}に${TOPIC_LABEL[finding.topic]}に関わる語「${finding.match}」${
    finding.url ? `（${finding.url}）` : ""
  }`;
}
