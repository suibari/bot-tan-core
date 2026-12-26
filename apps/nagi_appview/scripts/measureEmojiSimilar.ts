// えもじずかんの「似た絵文字」の下限（emojiSimilarDistMax）を決めるための実測（#381）。DB には何も書かない。
//
//   NAGI_MEASURE_DATABASE_URL=postgres://... pnpm --filter nagi-appview exec tsx scripts/measureEmojiSimilar.ts [--samples]
//
// 本番 DB に向けてもよいように、接続そのものを読み取り専用にする（default_transaction_read_only=on を
// 接続パラメータで送り、効いていることを確かめてから読む）。埋め込みは DB にあるもの（#380 後の版）だけを使い、
// Ollama は呼ばない。
//
// - 近傍の距離：判定が allow の絵文字それぞれについて、ほかの allow な絵文字のうち近い5件（getEmojiCard と同じく、
//   同じ人の同じ名前は除く）の距離を、順位ごとに分位点で出す。
// - しきい値ごとの件数：下限をいくつにすると、似た絵文字が0〜5個になる絵文字がそれぞれ何件か。
// - --samples：距離帯（0.05刻み）ごとに組を8件ずつ、名前と解説の短い版（日本語）で出す。関連しているかは読んで決める。
//   作者は出さない。結果を PR などに写すときも、作者や利用者の名前を書かないこと。
// - 最後に getEmojiCard を20件ほど呼んで時間を測る。
const raw = process.env.NAGI_MEASURE_DATABASE_URL;
if (!raw) {
  console.error("NAGI_MEASURE_DATABASE_URL を指定してください");
  process.exit(1);
}
const url = new URL(raw);
url.searchParams.set("default_transaction_read_only", "on");
url.searchParams.set("statement_timeout", "120000");
process.env.DATABASE_URL = url.toString();
process.env.NAGI_BOT_DID ??= "did:plc:measure";
const showSamples = process.argv.includes("--samples");

const { client } = await import("@bsky-affirmative-bot/database");
const { getEmojiCard } = await import("../src/services/emojiCard.js");

const THRESHOLDS = [0.35, 0.38, 0.4, 0.42, 0.45];

try {
  const [mode] = await client`show default_transaction_read_only`;
  if (mode?.default_transaction_read_only !== "on") throw new Error("読み取り専用の接続になっていません");

  // suggestableEmoji と同じ条件（判定が allow・成人向けでない・全体非表示でない）。資産の形の確認は省く。
  const pool = client`
    select e.uri, e.did, e.name, e.embedding, e.cid,
      case when e.explanation_cid = e.cid then left(e.explanation_short_ja, 40) end as ja
    from nagi.emojis e
    where e.adult_only = false
      and e.moderation_version is not null and e.moderation_version <> 'legacy'
      and cardinality(e.moderation_labels) = 0
      and e.embedding is not null
      and not exists (
        select 1 from nagi.operator_actions o
        where (o.target_type = 'emoji' and o.target_key = e.uri)
           or (o.target_type = 'emoji_author' and o.target_key = e.did)
      )`;
  const neighbours = await client`
    with s as (${pool})
    select a.uri, a.name as a_name, a.ja as a_ja, n.rk::int as rk, n.d::float8 as d, n.name as b_name, n.ja as b_ja
    from s a
    cross join lateral (
      select row_number() over (order by a.embedding <=> b.embedding) as rk,
        (a.embedding <=> b.embedding) as d, b.name, b.ja
      from s b
      where b.uri <> a.uri and not (b.did = a.did and b.name = a.name)
      order by a.embedding <=> b.embedding
      limit 5
    ) n`;
  const emojis = new Set(neighbours.map((row) => row.uri as string));
  console.log(`emojis=${emojis.size} pairs=${neighbours.length}`);

  const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
  console.log("rank  min    p10    p25    p50    p75    p90    max");
  for (let rank = 1; rank <= 5; rank++) {
    const ds = neighbours
      .filter((row) => row.rk === rank)
      .map((row) => Number(row.d))
      .sort((a, b) => a - b);
    console.log(
      `${rank}     ${[0, 0.1, 0.25, 0.5, 0.75, 0.9, 1].map((q) => quantile(ds, q).toFixed(3)).join("  ")}`,
    );
  }

  console.log("\nthreshold  0個  1個  2個  3個  4個  5個");
  for (const threshold of THRESHOLDS) {
    const counts = new Map<string, number>([...emojis].map((uri) => [uri, 0]));
    for (const row of neighbours) if (Number(row.d) < threshold) counts.set(row.uri, counts.get(row.uri)! + 1);
    const histogram = [0, 0, 0, 0, 0, 0];
    for (const count of counts.values()) histogram[count]!++;
    console.log(`${threshold.toFixed(2)}       ${histogram.map((n) => String(n).padStart(4)).join(" ")}`);
  }

  if (showSamples) {
    console.log("\n距離帯ごとの組（名前 | 名前 || 解説の短い版）");
    const bands = new Map<number, typeof neighbours>();
    for (const row of neighbours) {
      const band = Math.floor(Number(row.d) / 0.05);
      bands.set(band, [...(bands.get(band) ?? []), row]);
    }
    for (const band of [...bands.keys()].sort((a, b) => a - b)) {
      const rows = bands.get(band)!;
      console.log(`\n[${(band * 0.05).toFixed(2)}, ${((band + 1) * 0.05).toFixed(2)}) ${rows.length}組`);
      // 帯の中から均等に8件。
      const step = Math.max(1, Math.floor(rows.length / 8));
      for (let i = 0; i < rows.length && i < step * 8; i += step) {
        const row = rows[i]!;
        console.log(`  ${Number(row.d).toFixed(3)} ${row.a_name} | ${row.b_name} || ${row.a_ja ?? ""} | ${row.b_ja ?? ""}`);
      }
    }
  }

  const targets = [...emojis].slice(0, 20);
  const times: number[] = [];
  for (const uri of targets) {
    const start = performance.now();
    await getEmojiCard(uri);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(
    `\ngetEmojiCard ${times.length}回: 中央値 ${quantile(times, 0.5).toFixed(1)}ms 最大 ${times.at(-1)!.toFixed(1)}ms`,
  );
} finally {
  await client.end();
}
