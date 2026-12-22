import { aiModel } from "@bsky-affirmative-bot/shared-configs";

/**
 * 埋め込みモデルごとの較正値。
 *
 * ## なぜ env ではなくここに置くのか
 *
 * これらは「環境ごとに違う設定」ではなく**モデルに紐づく定数**で、dev でも本番でも
 * 正しい値は同じ。しかも4つは独立しておらず、**モデルを変えたら全部が同時に変わる**。
 *
 * env に散らしていた頃、この結合はドキュメント上の約束でしかなかった。実際それが原因で
 * 「`query: ` 接頭辞は効かない」という誤った結論がコードコメントに残っていた
 * （接頭辞だけ入れて semDistMax を据え置いたので、改善が絶対ガードの裏に隠れていた）。
 * さらに env が1つでも欠けると arctic 時代の既定へ落ち、qwen3 で埋め込んだ DB に対して
 * arctic でクエリを埋め込む状態になる。次元がどちらも 1024 なので例外は出ず、
 * **検索結果が静かに無意味になる**。テーブルにすれば、この結合が構造として担保される。
 *
 * ## 値の根拠
 *
 * 3,000件のコーパス × 27クエリの実測（docs/evaluations/embedding/ と
 * docs/evaluations/embedding-semantic/）。距離しきい値には**関連/無関係を選り分ける
 * 能力は無い**（関連と無関係の距離分布がどのモデルでも重なる）。実際に品質を決めるのは
 * ランキングと SEMANTIC_LIMIT の打ち止めで、ここは「関連を取りこぼさない」側に置く。
 *
 * ## モデルを足すとき
 *
 * 接頭辞はモデル公式の形に揃え、しきい値は実コーパスの上位ヒット距離を測って決めること。
 * 手元で作った文とクエリの cosine を根拠にすると誤る（実測で 0.67 が出たが、
 * 実際の上位ヒットは 0.27〜0.47 だった）。
 */
export type EmbeddingProfile = {
  /** クエリ側だけに付ける接頭辞。文書側には付けない。 */
  queryPrefix: string;
  /** 投稿などの意味検索の距離しきい値（cosine 距離）。 */
  semDistMax: number;
  /** relativeCut のマージン。「最良ヒット + これ」を超えたら切る。 */
  semRelMargin: number;
  /** プロフィール検索用。短文で距離が出やすいので投稿より緩める。 */
  actorDistMax: number;
  /**
   * 絵文字検索のクエリ接頭辞。検索対象が投稿ではないので指示文を分ける
   * （投稿用の「日本語のSNS投稿を探す」指示のままだと、短い絵文字の説明文から遠ざかる）。
   */
  emojiQueryPrefix: string;
  /** 絵文字検索の距離しきい値。 */
  emojiDistMax: number;
  /** 絵文字検索の relativeCut のマージン。 */
  emojiRelMargin: number;
  /**
   * 文章（書きかけ・投稿・ブログの代表部分）から絵文字の候補を探すときの距離しきい値（#380）。
   * 文章は単語より遠くに出る（英文はさらに遠い）ので、単語用とは別に持つ。接頭辞は emojiQueryPrefix と同じ。
   */
  emojiTextDistMax: number;
  /** 文章から探すときの relativeCut のマージン。 */
  emojiTextRelMargin: number;
  /**
   * おたすけbotたんが書きかけに添える絵文字の候補1件の距離しきい値（nagi_client #492）。
   * 一覧の候補（emojiTextDistMax）と違い1件だけを黙って差し出すので、自信が低いときは出さない側に寄せる。
   * 負なら出さない。
   */
  emojiAssistDistMax: number;
  /**
   * えもじずかんの「似た絵文字」（#381）。絵文字の埋め込みどうし（どちらも文書側、接頭辞なし）の
   * cosine 距離がこれ未満のものだけを似ているとみなす。検索と違って相対カットはかけない
   * （同じ絵文字の作り直しが 0.03 で並ぶと、そこを基準に本当に似たものまで切ってしまう）。
   * 件数の打ち止め（5個）はあるが、下限を超えるものが無ければ空で返すので、これが出すかどうかを決める。
   * 負の値は「似た絵文字を出さない」。
   */
  emojiSimilarDistMax: number;
  /**
   * おすすめで「興味に近い」とみなす、閲覧者の材料（投稿どうし、接頭辞なし）との最近傍距離。
   * 検索と違い順位で打ち止めできず、これがそのまま候補の可否になるので狭めに置く。
   */
  recommendDistMax: number;
};

const PROFILES: Record<string, EmbeddingProfile> = {
  // 2026-09-04 から本番。1024次元。instruction-aware なのでクエリ側に指示文を付ける。
  // 上位ヒットの実距離は walpurgis 0.332〜0.404 / madomagi 0.409〜0.469 / walk 0.274〜0.401
  // で、0.60 なら関連を100%拾える（0.55 でも99%）。
  "qwen3-embedding:0.6b": {
    queryPrefix:
      "Instruct: Given a search query, retrieve relevant social media posts written in Japanese\nQuery: ",
    semDistMax: 0.6,
    semRelMargin: 0.08,
    // 投稿側 + 0.15。プロフィールは displayName + description + 分析の短文なので遠くなる。
    actorDistMax: 0.75,
    // 2026-10-28 実測（本番のカスタム絵文字30件 + Unicode 1,923件 × 18クエリ）。
    // 関連ヒットはカスタム 0.36〜0.51（「おめでとう」→:medetai: 0.36、「怒り」→:mou_shiranai: 0.51）、
    // Unicode 0.31〜0.45（「怒り」→💢 0.31、「ねこ」→🐱 0.36）。無関係な裾は 0.52 以上から始まり、
    // 「ねこ」に対するカスタム絵文字（猫の絵文字は標本に無い）は全件 0.60 以上だった。
    // 接頭辞を投稿用にしても順位はほぼ同じで、Unicode では絵文字用のほうが少し良かった。
    // 2026-12-22 に解説の短い版（日英）を埋め込み文へ足して測り直し（#380、1,215件 × 日英各15語）、
    // 0.52 / 0.08 のまま据え置き。日本語の関連ヒットは 0.24〜0.42 で劣化なし、英語は
    // 「congratulations」で :omedetou: が 0.452（足す前は上位10件の外）など、内側に入るようになった。
    emojiQueryPrefix:
      "Instruct: Given a search query, retrieve emoji whose meaning matches the query\nQuery: ",
    emojiDistMax: 0.52,
    emojiRelMargin: 0.08,
    // 2026-12-22 実測（本番のカスタム絵文字1,215件、全件に解説の短い版を足して埋め込み直し、
    // 合成した文 日英各10本、scripts/evaluateEmojiSemantic.ts）。最良ヒットは日本語 0.36〜0.44、
    // 英語 0.43〜0.52。0.52 では英文の「猫が箱で寝てる」が1件も出ない。関連ヒットは最良 + 0.08 の内側に並び、
    // 0.56 / 0.08 で取りこぼしが無かった。文章用の指示文（反応として合う絵文字を探す）も試したが、
    // 距離が一律 +0.05 ほど遠くなり、「Good morning everyone」で :ohayou: が落ちたので採らない。
    emojiTextDistMax: 0.56,
    emojiTextRelMargin: 0.08,
    // 同じ実測の最良ヒットで、日本語10本は全部、英語10本は4本（0.432〜0.478）が内側に入る。
    // 英語の残り6本（0.485〜0.521）は出ない。合っていた :ohayou:（0.499）も落ちるが、外れも多い帯なので、
    // 「自信が低いときは出さない」（オーナー決定）に従って切る。距離だけでは「合う」を切り分けきれない（日本語でも 0.383 で
    // 外れがある）ので、運用で詰める。
    emojiAssistDistMax: 0.48,
    // 2026-12-22 実測（#381、本番の埋め込みのある allow なカスタム絵文字1,215件、#380 後の版でないものは17件以下。
    // 各絵文字の近傍5件 = 6,075組、apps/nagi_appview/scripts/measureEmojiSimilar.ts）。同じ人の同じ名前は除いて、
    // 近傍1位の距離の中央値 0.26・90%点 0.39、5位の中央値 0.36。組を距離帯ごとに抜き出して中身（名前と解説の
    // 短い版）を読むと、0.30 未満はほぼ全部が同じ意味か言い換え（:tanomu: と :onegai: 0.27）、0.34〜0.40 は
    // 約4分の3が関連あり（:oshii: と :zannen: 0.37、:nero: と :nemui: 0.38）、0.40〜0.42 は関連が半分を切り
    // （「です」が共通なだけの :shiyou_desu: と :suteki_desu: 0.41 など）、0.42 を超えると無関係が大半になる。
    // 0.40 では空が99件（8%）、5個そろうのが861件（71%）。0.42 にすると空は57件に減るが、
    // 増える分はほとんど関連の薄い組だった。
    emojiSimilarDistMax: 0.4,
    // 2026-11-24 実測（開発DB、1人の直近10投稿 × 他人のトップ投稿2,564件）。最近傍距離の
    // 1%点 0.41・5%点 0.51・10%点 0.55。0.50 までは同じ趣味（Anki・遊戯王）や同じ話題が並び、
    // 0.55 を超えると挨拶や日常のひとことが混ざり始めた。
    recommendDistMax: 0.5,
  },

  // 2026-09-04 まで本番。過去の設定を再現できるよう残してある。
  // 接頭辞は距離スケール全体を約 +0.19 押し上げるので、しきい値もセットで大きい。
  // 0.80 で関連100%残存、0.75 だと95%まで落ちる。
  "snowflake-arctic-embed2": {
    queryPrefix: "query: ",
    semDistMax: 0.8,
    semRelMargin: 0.12,
    actorDistMax: 0.95,
    // 絵文字は実測していない（2026-10-28 時点で本番は qwen3）。投稿と同じ値で置いておく。
    emojiQueryPrefix: "query: ",
    emojiDistMax: 0.8,
    emojiRelMargin: 0.12,
    emojiTextDistMax: 0.8,
    emojiTextRelMargin: 0.12,
    // 実測していないので、おたすけの絵文字は出さない。
    emojiAssistDistMax: -1,
    // 実測していない。似ていない絵文字を「似ている」と出すより、出さないほうがよい。
    emojiSimilarDistMax: -1,
    // 実測していない。興味の候補を出さず、反応の候補だけにする。
    recommendDistMax: -1,
  },
};

/**
 * 未知のモデル用。**接頭辞は付けず、しきい値は事実上無効にする。**
 * 距離スケールが分からない以上、切るより通すほうが安全（切ると「検索が壊れた」に見えるが、
 * 通しても SEMANTIC_LIMIT と relativeCut が上限を押さえる）。
 * 間違った接頭辞は本文として埋め込まれて全クエリを寄せるので、付けないのが安全側。
 */
const FALLBACK: EmbeddingProfile = {
  queryPrefix: "",
  semDistMax: 1.0,
  semRelMargin: 0.12,
  actorDistMax: 1.0,
  emojiQueryPrefix: "",
  emojiDistMax: 1.0,
  emojiRelMargin: 0.12,
  emojiTextDistMax: 1.0,
  emojiTextRelMargin: 0.12,
  // 1件だけ黙って差し出すので、分からないモデルでは出さない側に倒す。
  emojiAssistDistMax: -1,
  // 下限がそのまま出すかどうかを決めるので、通すと何でも「似ている」になる。切る側に倒す。
  emojiSimilarDistMax: -1,
  // 検索と違って打ち止めが無いので、通すと全投稿が「興味に近い」になる。こちらは切る側に倒す。
  recommendDistMax: -1,
};

/** `:latest` などのタグを落として引く。Ollama は同じモデルを別表記で返すことがある。 */
function normalize(model: string): string {
  return model.trim().replace(/:latest$/i, "");
}

const warned = new Set<string>();

/** 現在の埋め込みモデルに対応する較正値。未知なら安全側の既定を返して1度だけ警告する。 */
export function embeddingProfile(): EmbeddingProfile {
  const model = normalize(aiModel("OLLAMA_EMBED"));
  const profile = PROFILES[model];
  if (profile) return profile;

  if (!warned.has(model)) {
    warned.add(model);
    console.warn(
      `[WARN][embeddingProfile] 較正値が未登録のモデル: ${model}. ` +
        `接頭辞なし・しきい値無効の既定で動きます。` +
        `packages/database/src/embeddingProfiles.ts に実測値を追加してください。`,
    );
  }
  return FALLBACK;
}

/** テスト用。未知モデル警告の抑制状態を戻す。 */
export function resetEmbeddingProfileWarnings(): void {
  warned.clear();
}

/** 登録済みモデル名の一覧（テスト・診断用）。 */
export const KNOWN_EMBEDDING_MODELS = Object.keys(PROFILES);
