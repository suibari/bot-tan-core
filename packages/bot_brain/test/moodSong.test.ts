import assert from "node:assert/strict";
import test from "node:test";
import type { KnownSong } from "@bsky-affirmative-bot/database";
import { getAnimeThemeSongs, searchAnimeThemes } from "../src/api/animethemes/index.js";
import type { CatalogTrack } from "../src/api/catalog/index.js";
import {
  classifyMoodTags,
  analyzeSongDiscovery,
  discoverMoodSongCandidates,
  filterArtistTracks,
  interestMusicTags,
  isLikelySong,
  parseSongDiscoveryAnalysis,
  buildMoodSongComment,
  extractAnimeWorkMention,
  parseMoodTagClassification,
  rankTrackPools,
  screenMoodSongCandidates,
  type MoodSongDiscoveryOptions,
} from "../src/ai/moodSong.js";
import { songIdentityKey } from "../src/ai/songIdentity.js";

test("こっそり投稿を含む選曲は固定ジャンルのランキングだけを引き、本文はローカル判定に使う", async () => {
  const input = { postText: "公開投稿", recentPosts: ["非公開の思い出"] };
  const mention = { mentionedName: "非公開の思い出", searchQuery: "非公開の思い出" };
  const signals = { anime: mention, artist: mention, topic: mention };
  const calls: string[] = [];
  const result = await discoverMoodSongCandidates(input, "日本語", {
    privateContext: true,
    catalogAvailable: () => true,
    knownSongs: async () => [],
    analyze: async (received) => {
      assert.deepEqual(received, input);
      return { request: signals, history: signals, titleQuery: mention.searchQuery, tags: ["calm"], genre: "j-pop" };
    },
    searchTracks: async (term) => { calls.push(term); return []; },
    searchAnime: async (term) => { calls.push(term); return []; },
    researchTopic: async (term) => { calls.push(term); return ""; },
    genreChart: async (genre) => {
      calls.push(genre);
      return [{ title: "公開曲", artist: "歌手", rank: 1, genre: "J-Pop" }];
    },
    screen: async (text) => {
      assert.match(text, /非公開の思い出/);
      return { allowedIndices: [0] };
    },
  });
  assert.deepEqual(calls, ["j-pop"]);
  assert.deepEqual(result.allowed.map((track) => track.title), ["公開曲"]);
});

test("AnimeThemesの検索結果と作品のOP/EDを整形する", async () => {
  let searchUrl = "";
  const anime = await searchAnimeThemes("Mobile Suit Gundam", {
    fetchImpl: async (input) => {
      searchUrl = String(input);
      return new Response(JSON.stringify({
        search: { anime: [{ id: 1923, name: "Mobile Suit Gundam", slug: "mobile_suit_gundam", year: 1979 }] },
      }));
    },
  });
  assert.equal(new URL(searchUrl).searchParams.get("q"), "Mobile Suit Gundam");
  assert.deepEqual(anime, [{ id: 1923, name: "Mobile Suit Gundam", slug: "mobile_suit_gundam", year: 1979 }]);

  let themesUrl = "";
  const themes = await getAnimeThemeSongs("Mobile Suit Gundam", {
    fetchImpl: async (input) => {
      themesUrl = String(input);
      return new Response(JSON.stringify({ anime: [{
        name: "Mobile Suit Gundam",
        animethemes: [{
          type: "OP",
          sequence: 1,
          song: { title: "Tobe! Gundam", artists: [{ name: "池田鴻" }] },
        }],
      }] }));
    },
  });
  const url = new URL(themesUrl);
  assert.equal(url.searchParams.get("filter[name]"), "Mobile Suit Gundam");
  assert.equal(url.searchParams.get("include"), "animethemes.song.artists");
  assert.deepEqual(themes, [{
    animeName: "Mobile Suit Gundam",
    type: "OP",
    sequence: 1,
    title: "Tobe! Gundam",
    artists: ["池田鴻"],
  }]);
});

test("統合解析は履歴と依頼を分離し、今回の依頼を最後に置く", async () => {
  let captured: any;
  const analysis = await analyzeSongDiscovery({
    postText: "DJお願い、Perfumeの曲がいい",
    recentPosts: ["渋谷を歩いてきた", "雨の日に勉強中"],
  }, "日本語", {
    chat: async (feature, messages, options) => {
      captured = { feature, messages, options };
      return JSON.stringify({
        request: {
          anime: null,
          artist: { mentionedName: "Perfume", searchQuery: "Perfume", genericFranchise: false },
          topic: null,
        },
        history: {
          anime: null,
          artist: null,
          topic: { mentionedName: "渋谷", searchQuery: "渋谷", genericFranchise: false },
        },
        tags: ["energetic", "dance"],
        titleQuery: null,
      });
    },
  });
  assert.equal(analysis.request.artist?.searchQuery, "Perfume");
  assert.equal(analysis.history.topic?.searchQuery, "渋谷");
  assert.equal(analysis.titleQuery, null);
  assert.equal(captured.messages.at(-1).content, "DJお願い、Perfumeの曲がいい");
  assert.match(captured.messages.at(-2).content, /渋谷を歩いてきた/);
  assert.equal(captured.options.temperature, 0.1);
  assert.equal("num_ctx" in captured.options, false);
});

test("解析が投稿にない題材を創作した場合は破棄する", async () => {
  const analysis = await analyzeSongDiscovery({
    postText: "最近の投稿に合う曲を選んで",
    recentPosts: ["Perfumeを聴きながら作業した"],
  }, "日本語", {
    chat: async () => JSON.stringify({
      request: { anime: null, artist: null, topic: { mentionedName: "作業", searchQuery: "作業" } },
      history: { anime: null, artist: { mentionedName: "Perfume", searchQuery: "Perfume" }, topic: null },
      tags: ["focus"],
      titleQuery: null,
    }),
  });
  assert.equal(analysis.request.topic, null);
  assert.equal(analysis.history.artist?.mentionedName, "Perfume");
});

test("解析のsearchQueryが投稿にない場合はmentionedNameへ寄せる", async () => {
  const analysis = await analyzeSongDiscovery({
    postText: "DJお願い、Perfumeの曲がいい",
    recentPosts: [],
  }, "日本語", {
    chat: async () => JSON.stringify({
      request: {
        anime: null,
        artist: { mentionedName: "Perfume", searchQuery: "Taylor Swift", genericFranchise: false },
        topic: null,
      },
      history: { anime: null, artist: null, topic: null },
      tags: ["dance"],
      titleQuery: null,
    }),
  });
  assert.equal(analysis.request.artist?.searchQuery, "Perfume");
});

test("タグ分類は許可リストだけを重複なしで採用する", () => {
  assert.deepEqual(
    parseMoodTagClassification('{"tags":["Chill","chill","not-a-tag","dreamy"]}'),
    { tags: ["chill", "dreamy"] },
  );
  assert.throws(
    () => parseMoodTagClassification('{"tags":["invented"]}'),
    /no allowed mood tags/,
  );
});

test("投稿を最後のメッセージに置き、num_predictとtemperatureを共通Ollama経路へ任せる", async () => {
  let captured: any;
  const result = await classifyMoodTags("雨音を聞きながら静かに勉強中", "日本語", {
    chat: async (feature, messages, options) => {
      captured = { feature, messages, options };
      return '{"tags":["rainy day","study","calm"]}';
    },
  });
  assert.deepEqual(result.tags, ["rainy day", "study", "calm"]);
  assert.equal(captured.feature, "COMMON_MOOD_SONG_LOCAL");
  assert.equal(captured.messages.at(-1).role, "user");
  assert.equal(captured.messages.at(-1).content, "雨音を聞きながら静かに勉強中");
  assert.equal(captured.options.maxTokens, 64);
  assert.equal(captured.options.temperature, 0.2);
  assert.equal("num_ctx" in captured.options, false);
});

test("アニメ作品名を検索用英題へ変換し、投稿を最後に置く", async () => {
  let captured: any;
  const mention = await extractAnimeWorkMention("今日はガンダムの話で盛り上がった", "日本語", {
    chat: async (feature, messages, options) => {
      captured = { feature, messages, options };
      return '{"mentionedTitle":"ガンダム","searchQuery":"Mobile Suit Gundam","genericFranchise":true}';
    },
  });
  assert.deepEqual(mention, {
    mentionedTitle: "ガンダム",
    searchQuery: "Mobile Suit Gundam",
    genericFranchise: true,
  });
  assert.equal(captured.feature, "COMMON_MOOD_SONG_LOCAL");
  assert.equal(captured.messages.at(-1).content, "今日はガンダムの話で盛り上がった");
  assert.equal(captured.options.temperature, 0.1);
  assert.equal("num_ctx" in captured.options, false);
});

test("タグ候補はANDせず、重複曲の重みとタグを合算する", () => {
  const shared = {
    title: "Shared",
    artist: "Artist",
    rank: 4,
  };
  const ranked = rankTrackPools([
    { tag: "chill", tracks: [shared] },
    { tag: "dreamy", tracks: [{ ...shared, rank: 1 }] },
  ], () => 0.5);
  assert.equal(ranked.length, 1);
  assert.deepEqual(ranked[0].tags, ["chill", "dreamy"]);
  assert.equal(ranked[0].weight, 1.05);
});

test("安全ゲートは曲を順位付けせず、不適切と判断した番号だけを落とす", async () => {
  let lastMessage = "";
  let systemMessage = "";
  const assessment = await screenMoodSongCandidates("明るいカフェの投稿", [
    { title: "Safe", artist: "A", rank: 1, tags: ["happy"], weight: 1 },
    { title: "Unsafe", artist: "B", rank: 2, tags: ["happy"], weight: 0.5 },
  ], "日本語", {
    chat: async (_feature, messages, options) => {
      systemMessage = messages[0]?.content ?? "";
      lastMessage = messages.at(-1)?.content ?? "";
      assert.equal(options.temperature, 0.1);
      assert.equal("num_ctx" in options, false);
      return '{"allowedIndices":[0]}';
    },
  });
  assert.equal(lastMessage, "明るいカフェの投稿");
  assert.match(systemMessage, /日本語で歌われる曲だけ/);
  assert.deepEqual(assessment, { allowedIndices: [0] });
});

test("安全ゲートの全落ちは候補を復活させない", async () => {
  const assessment = await screenMoodSongCandidates("post", [
    { title: "Unknown", artist: "Unknown", rank: 1, tags: ["happy"], weight: 1 },
  ], "English", {
    chat: async (_feature, messages) => {
      assert.match(messages[0]?.content ?? "", /英語で歌われる英語圏の曲だけ/);
      return '{"allowedIndices":[]}';
    },
  });
  assert.deepEqual(assessment.allowedIndices, []);
});

test("題材検索候補は曲名・作者・URLが検索資料にあるものだけを採用する", async () => {
  const research = "URL: https://example.test/shibuya\n『渋谷で5時』は鈴木雅之と菊池桃子による楽曲。";
  const assessment = await screenMoodSongCandidates("渋谷モチーフの曲", [], "日本語", {
    chat: async () => JSON.stringify({
      allowedIndices: [],
      researchedCandidates: [
        { title: "渋谷で5時", artist: "鈴木雅之 & 菊池桃子", evidenceUrl: "https://example.test/shibuya" },
        { title: "架空曲", artist: "架空歌手", evidenceUrl: "https://example.test/shibuya" },
      ],
    }),
  }, research);
  assert.deepEqual(assessment.researchedCandidates, [{
    title: "渋谷で5時",
    artist: "鈴木雅之 & 菊池桃子",
    evidenceUrl: "https://example.test/shibuya",
  }]);
});

test("コメント生成は共通SYSTEM_INSTRUCTIONを人格の基礎にする", async () => {
  let system = "";
  const comment = await buildMoodSongComment("今日はいい日", "日本語", {
    title: "Song",
    artist: "Artist",
  }, {
    chat: async (_feature, messages) => {
      system = messages[0]?.content ?? "";
      return '{"comment":"いい日にぴったりだね！"}';
    },
  });
  assert.equal(comment, "いい日にぴったりだね！");
  assert.match(system, /全肯定SNS「Nagi」/);
  assert.match(system, /# 選曲コメント/);
});

test("Web根拠がない題材候補を確認済みとして紹介しない", async () => {
  let system = "";
  await buildMoodSongComment("渋谷をモチーフにした曲", "日本語", {
    title: "渋谷",
    artist: "Artist",
    selectionBasis: { kind: "topic", label: "渋谷", source: "request" },
  }, {
    chat: async (_feature, messages) => {
      system = messages[0]?.content ?? "";
      return '{"comment":"渋谷という題名から選んだよ"}';
    },
  });
  assert.match(system, /確認できていないのに断定しない/);
  assert.doesNotMatch(system, /関係が検索資料で確認された/);
});

test("曲数の多いアーティストも抽選では最良の1曲ぶんにそろえる", () => {
  const many = Array.from({ length: 20 }, (_, index) => ({
    title: `Hit ${index + 1}`, artist: "宇多田ヒカル", rank: index + 1,
  }));
  const single = { title: "Only", artist: "Other", rank: 1 };
  // 乱数を固定すると、抽選の重みが大きい順に並ぶ。生の重みは同じでも、合計を分け合う側が負ける。
  const ranked = rankTrackPools([{ tag: "j-pop", tracks: [...many, single] }], () => 0.5);
  assert.equal(ranked[0].artist, "Other");
  assert.equal(ranked.find((track) => track.title === "Hit 1")?.weight, 1);
});

test("4つ目以降のタグも捨てず、補正用タグは候補を増やさない", () => {
  const track = (title: string, rank = 1) => ({ title, artist: title, rank });
  const ranked = rankTrackPools([
    { tag: "a", tracks: [track("A")] },
    { tag: "b", tracks: [track("B")] },
    { tag: "c", tracks: [track("C")] },
    { tag: "d", tracks: [track("D")] },
  ], () => 0.5, { boostPools: [{ tag: "calm", tracks: [track("A"), track("Mood only")] }] });
  assert.deepEqual(ranked.map((song) => song.title).sort(), ["A", "B", "C", "D"]);
  assert.deepEqual(ranked.find((song) => song.title === "A")?.tags, ["a", "calm"]);
  assert.equal(ranked.find((song) => song.title === "D")?.weight, 0.2);
});

test("抽選の重みへ係数を掛けても、返す重みは生の値のまま", () => {
  const ranked = rankTrackPools([{ tag: "j-pop", tracks: [
    { title: "Western", artist: "Band", rank: 1 },
    { title: "邦楽", artist: "歌手", rank: 4 },
  ] }], () => 0.5, { trackFactor: (track) => track.title === "Western" ? 0.3 : 1 });
  assert.equal(ranked[0].title, "邦楽");
  assert.equal(ranked[1].weight, 1);
});

test("ジャンルは言語ごとの許可値だけを採用する", () => {
  const base = { request: {}, history: {}, tags: ["calm"], titleQuery: null };
  assert.equal(parseSongDiscoveryAnalysis(JSON.stringify({ ...base, genre: "idol" }), "日本語").genre, "idol");
  assert.equal(parseSongDiscoveryAnalysis(JSON.stringify({ ...base, genre: "pop" }), "日本語").genre, null);
  assert.equal(parseSongDiscoveryAnalysis(JSON.stringify({ ...base, genre: "pop" }), "English").genre, "pop");
  assert.equal(parseSongDiscoveryAnalysis(JSON.stringify(base), "日本語").genre, null);
});

test("関心の語からアニメとアイドルだけを曲のジャンルへ対応づける", () => {
  assert.deepEqual(interestMusicTags(["料理", "地下アイドル", "nagiアニメ部", "アイドル", "ゲーム"]), ["anime", "idol"]);
  assert.deepEqual(interestMusicTags(["ゲーム", "AI"]), []);
});

const noSignals = { anime: null, artist: null, topic: null };
const known = (title: string, artist: string, moodTags: string[], options: Partial<KnownSong> = {}): KnownSong => ({
  songKey: songIdentityKey({ title, artist }), title, artist, moodTags, genreTags: [], sungLanguage: "ja",
  selectionCount: 1, ...options,
});
const track = (title: string, artist: string, extra: Partial<CatalogTrack> = {}): CatalogTrack => ({ title, artist, rank: 1, ...extra });

/** ムード枠の検証用。ランキングと実績プールを固定し、安全確認は全件通す。 */
const moodDeps = (
  charts: Record<string, CatalogTrack[]>,
  knownSongs: KnownSong[] = [],
  requested: string[] = [],
): MoodSongDiscoveryOptions & { analyze: NonNullable<MoodSongDiscoveryOptions["analyze"]> } => ({
  catalogAvailable: () => true,
  analyze: async () => ({ request: noSignals, history: noSignals, tags: ["calm"], genre: "j-pop" }),
  genreChart: async (genre) => {
    requested.push(genre);
    return (charts[genre] ?? []).map((item, index) => ({ ...item, rank: index + 1 }));
  },
  knownSongs: async () => knownSongs,
  searchTracks: async () => [],
  searchAnime: async () => [],
  themeSongs: async () => [],
  researchTopic: async () => "",
  screen: async (_post, candidates) => ({ allowedIndices: candidates.map((_, index) => index) }),
  random: () => 0.5,
});

test("日本語のムード枠は実績プールのムード曲を主、j-pop のランキングを従にする", async () => {
  const requested: string[] = [];
  const { allowed } = await discoverMoodSongCandidates("穏やかな午後", "日本語", moodDeps({
    "j-pop": [track("First Love", "宇多田ヒカル", { genre: "J-Pop" })],
  }, [
    known("ポリリズム", "Perfume", ["calm"]),
    known("激しい曲", "バンド", ["energetic"]),
    known("Western calm", "Somebody", ["calm"], { sungLanguage: "en" }),
  ], requested));
  assert.deepEqual(allowed.map((song) => song.title).sort(), ["First Love", "ポリリズム"]);
  assert.deepEqual(allowed.find((song) => song.title === "ポリリズム")?.tags, ["known:calm", "calm"]);
  assert.deepEqual(requested, ["j-pop"]);
});

test("投稿判定が j-pop の回は、本人の関心ジャンルを軸にし、ムード曲を候補源から外す", async () => {
  const { allowed } = await discoverMoodSongCandidates("今日もがんばった", "日本語", {
    ...moodDeps({ "j-pop": [track("First Love", "宇多田ヒカル")] }, [
      known("ポリリズム", "Perfume", ["calm"]),
      known("会いたかった", "AKB48", [], { genreTags: ["idol"] }),
    ]),
    interestMusicTags: ["idol"],
  });
  // idol は iTunes のランキングに無いので、実績プールの genre_tags だけで扱う。
  assert.deepEqual(allowed.map((song) => song.title), ["会いたかった"]);
});

test("投稿からジャンルが判定できたら、関心ジャンルより投稿を優先し、そのジャンルの曲だけを候補にする", async () => {
  const deps = moodDeps({}, [
    known("ポリリズム", "Perfume", ["calm"]),
    known("メルト", "ryo", [], { genreTags: ["vocaloid"] }),
    known("会いたかった", "AKB48", [], { genreTags: ["idol"] }),
  ]);
  const { allowed } = await discoverMoodSongCandidates("ボカロ聴いてる", "日本語", {
    ...deps,
    analyze: async (input, lang) => ({ ...(await deps.analyze(input, lang)), genre: "vocaloid" }),
    interestMusicTags: ["idol"],
  });
  // ムードだけ合う曲（ポリリズム）は、ジャンル指定の依頼には出さない。
  assert.deepEqual(allowed.map((song) => song.title), ["メルト"]);
});

test("日本語の人には、日本の曲でないランキング曲を後ろへ寄せる", async () => {
  const { allowed } = await discoverMoodSongCandidates("穏やか", "日本語", moodDeps({
    "j-pop": [track("Western Hit", "Band", { genre: "Pop" }), track("City Lights", "Japanese Band", { genre: "J-Pop" })],
  }));
  assert.deepEqual(allowed.map((song) => song.title), ["City Lights", "Western Hit"]);
});

test("英語の人はジャンルが無ければムード曲と pop のランキングを候補にする", async () => {
  const requested: string[] = [];
  const deps = moodDeps({ pop: [track("Pop Hit", "Singer")] }, [
    known("Calm Song", "Folk Singer", ["calm"], { sungLanguage: "en" }),
    known("穏やかな曲", "歌手", ["calm"]),
  ], requested);
  const { allowed } = await discoverMoodSongCandidates("A calm afternoon", "English", {
    ...deps,
    analyze: async () => ({ request: noSignals, history: noSignals, tags: ["calm"], genre: null }),
  });
  assert.deepEqual(allowed.map((song) => song.title).sort(), ["Calm Song", "Pop Hit"]);
  assert.deepEqual(requested, ["pop"]);
});

test("実績プールが読めなくてもランキングだけで続ける", async () => {
  const { allowed } = await discoverMoodSongCandidates("穏やか", "日本語", {
    ...moodDeps({ "j-pop": [track("First Love", "宇多田ヒカル")] }),
    knownSongs: async () => { throw new Error("database down"); },
  });
  assert.deepEqual(allowed.map((song) => song.title), ["First Love"]);
});

test("7日以内に流した歌手はムード枠から外し、尽きるなら戻す", async () => {
  const charts = { "j-pop": [track("First Love", "宇多田ヒカル"), track("ブルーバード", "いきものがかり")] };
  const avoided = await discoverMoodSongCandidates("穏やか", "日本語", {
    ...moodDeps(charts),
    recentArtists: { avoid: new Set(["宇多田ヒカル"]), demote: new Set() },
  });
  assert.deepEqual(avoided.allowed.map((song) => song.artist), ["いきものがかり"]);
  const exhausted = await discoverMoodSongCandidates("穏やか", "日本語", {
    ...moodDeps(charts),
    recentArtists: { avoid: new Set(["宇多田ヒカル", "いきものがかり"]), demote: new Set() },
  });
  assert.equal(exhausted.allowed.length, 2);
});

test("履歴にある曲は候補に入れない", async () => {
  const { allowed } = await discoverMoodSongCandidates("穏やか", "日本語", {
    ...moodDeps({ "j-pop": [track("Used", "A"), track("Fresh", "B")] }),
    excludedSongKeys: new Set([songIdentityKey({ title: "Used", artist: "A" })]),
  });
  assert.deepEqual(allowed.map((song) => song.title), ["Fresh"]);
});

test("歌手の指定は歌手名だけで検索し、同名の別歌手を混ぜない", async () => {
  const searched: Array<{ term: string; attribute?: string }> = [];
  const { allowed } = await discoverMoodSongCandidates("DJお願い、Perfumeの曲", "日本語", {
    ...moodDeps({}),
    analyze: async () => ({
      request: { anime: null, artist: { mentionedName: "Perfume", searchQuery: "Perfume" }, topic: null },
      history: noSignals, tags: ["dance"],
    }),
    searchTracks: async (term, options) => {
      searched.push({ term, attribute: options.attribute });
      return [track("Dream Fighter", "Perfume"), track("Queen", "Perfume Genius"), track("ポリリズム", "Perfume")];
    },
  });
  assert.deepEqual(searched, [{ term: "Perfume", attribute: "artistTerm" }]);
  assert.deepEqual(allowed.map((song) => song.artist), ["Perfume", "Perfume"]);
  assert.equal(allowed[0]?.selectionBasis?.kind, "artist");
  assert.equal(allowed[0]?.selectionBasis?.label, "Perfume");
});

test("歌手名の一致が無ければ、表記の部分一致（feat. など）だけを残す", () => {
  const tracks = [track("A", "YOASOBI & Ayase"), track("B", "Somebody")];
  assert.deepEqual(filterArtistTracks("YOASOBI", tracks).map((item) => item.title), ["A"]);
  assert.deepEqual(filterArtistTracks("", tracks), []);
});

test("直近3回に流した歌手の指定はムード枠の後ろへ回し、DJの明示依頼は抑えない", async () => {
  const deps = (source: "request" | "history") => ({
    ...moodDeps({ "j-pop": [track("ブルーバード", "いきものがかり")] }),
    analyze: async () => {
      const artist = { mentionedName: "The Pillows", searchQuery: "The Pillows" };
      return {
        request: { ...noSignals, artist: source === "request" ? artist : null },
        history: { ...noSignals, artist: source === "history" ? artist : null },
        tags: ["calm" as const],
        genre: "j-pop",
      };
    },
    searchTracks: async () => [track("Funny Bunny", "The Pillows")],
  });
  const recentArtists = { avoid: new Set<string>(), demote: new Set(["thepillows"]) };
  const order = async (source: "request" | "history", demoteRequest?: boolean) =>
    (await discoverMoodSongCandidates("さわおさん", "日本語", {
      ...deps(source), recentArtists: { ...recentArtists, demoteRequest },
    })).allowed.map((song) => song.artist);
  assert.deepEqual(await order("history"), ["いきものがかり", "The Pillows"]);
  assert.deepEqual(await order("request"), ["The Pillows", "いきものがかり"]);
  assert.deepEqual(await order("request", true), ["いきものがかり", "The Pillows"]);
});

test("題材の指定は曲名検索と、題名に題材を含む覚えている曲から探し、Web根拠の曲も足す", async () => {
  const { allowed } = await discoverMoodSongCandidates("DJお願い、渋谷モチーフで", "日本語", {
    ...moodDeps({}, [known("渋谷で踊る", "歌手", []), known("関係ない", "歌手", ["calm"])]),
    analyze: async () => ({
      request: { ...noSignals, topic: { mentionedName: "渋谷", searchQuery: "Shibuya" } },
      history: noSignals, tags: ["energetic"],
    }),
    searchTracks: async (term) => term === "渋谷" ? [track("渋谷", "Artist")] : [],
    researchTopic: async () => "URL: https://example.test/shibuya\n渋谷を題材にした楽曲『渋谷で5時』は鈴木雅之と菊池桃子による。",
    screen: async (_post, candidates, _lang, _deps, research) => ({
      allowedIndices: candidates.map((_, index) => index),
      researchedCandidates: research ? [{
        title: "渋谷で5時", artist: "鈴木雅之 & 菊池桃子", evidenceUrl: "https://example.test/shibuya",
      }] : [],
    }),
  });
  const topic = allowed.filter((song) => song.selectionBasis?.kind === "topic");
  assert.deepEqual(topic.map((song) => song.title).sort(), ["渋谷", "渋谷で5時", "渋谷で踊る"]);
  assert.equal(topic.find((song) => song.title === "渋谷で5時")?.selectionBasis?.evidenceUrl, "https://example.test/shibuya");
});

test("投稿中の情景語から曲名を検索し、汎用のムード候補より優先する", async () => {
  const { allowed } = await discoverMoodSongCandidates("雨音を聞きながら穏やかに過ごしたい", "日本語", {
    ...moodDeps({ "j-pop": [track("踊れる曲", "例の歌手")] }),
    analyze: async () => ({ request: noSignals, history: noSignals, tags: ["calm", "rainy day"], titleQuery: "雨音" }),
    searchTracks: async (_term, options) => options.attribute === "songTerm"
      ? [track("雨音", "つじあやの"), track("雨音", "Western Artist")]
      : [],
  });
  assert.equal(allowed[0]?.title, "雨音");
  assert.equal(allowed[0]?.artist, "つじあやの");
  assert.equal(allowed.some((song) => song.artist === "Western Artist"), false);
});

test("同じ検索語の曲は安全判定が返した適合順で選ぶ", async () => {
  const { allowed } = await discoverMoodSongCandidates("雨音を聞きながら穏やかに過ごしたい", "日本語", {
    ...moodDeps({}),
    analyze: async () => ({ request: noSignals, history: noSignals, tags: ["calm"], titleQuery: "雨音" }),
    searchTracks: async () => [track("雨音", "激しいバンド"), track("雨音", "穏やかな歌手", { rank: 2 })],
    screen: async () => ({ allowedIndices: [1, 0] }),
  });
  assert.equal(allowed[0]?.artist, "穏やかな歌手");
});

test("アニメの明示時は公式OP/EDを候補にし、歌手の無い主題歌は曲名検索で補う", async () => {
  let searched = "";
  const { allowed } = await discoverMoodSongCandidates("今日はガンダムの話で盛り上がった", "日本語", {
    ...moodDeps({}),
    analyze: async () => ({
      request: { ...noSignals, anime: { mentionedName: "ガンダム", searchQuery: "Mobile Suit Gundam", genericFranchise: true } },
      history: noSignals, tags: ["happy"],
    }),
    searchAnime: async () => [{ id: 1923, name: "Mobile Suit Gundam", slug: "mobile_suit_gundam", year: 1979 }],
    themeSongs: async () => [{ animeName: "Mobile Suit Gundam", type: "OP", sequence: 1, title: "Tobe! Gundam", artists: [] }],
    searchTracks: async (term, options) => {
      searched = `${term}:${options.attribute}`;
      return [track("Tobe! Gundam", "池田鴻")];
    },
  });
  assert.equal(searched, "Tobe! Gundam:songTerm");
  assert.equal(allowed[0]?.artist, "池田鴻");
  assert.deepEqual(allowed[0]?.animeTheme, { animeName: "Mobile Suit Gundam", type: "OP", sequence: 1 });
  assert.equal(allowed[0]?.selectionBasis?.kind, "anime");
});

test("AnimeThemes が落ちていたら、作品名のストア検索でいちばん多い歌手の曲を使う", async () => {
  let searched = "";
  const { allowed } = await discoverMoodSongCandidates("ぼっち・ざ・ろっく！の曲が聴きたい", "日本語", {
    ...moodDeps({}),
    analyze: async () => ({
      request: { ...noSignals, anime: { mentionedName: "ぼっち・ざ・ろっく", searchQuery: "Bocchi the Rock!", genericFranchise: false } },
      history: noSignals, tags: ["energetic"],
    }),
    searchAnime: async () => { throw new Error("AnimeThemes HTTP 503"); },
    searchTracks: async (term) => {
      searched = term;
      return [
        track("青春コンプレックス", "結束バンド", { rank: 1 }),
        track("ワタシダケユウレイ ORIGINAL COVER INST Ver.", "カバー歌手", { rank: 2 }),
        track("星座になれたら", "結束バンド", { rank: 3 }),
        track("星座になれたら [ピアノアレンジ]", "ピアノ奏者", { rank: 4 }),
        track("星座になれたら [ピアノアレンジ]", "ピアノ奏者", { rank: 5 }),
        track("押入れより愛をこめて", "後藤ひとり", { rank: 6, album: "オリジナルサウンドトラック" }),
      ];
    },
  });
  assert.equal(searched, "ぼっち・ざ・ろっく");
  assert.deepEqual(allowed.map((song) => song.artist), ["結束バンド", "結束バンド"]);
  assert.equal(allowed[0]?.selectionBasis?.kind, "anime");
});

test("ランキングの取得に失敗しても、ほかの経路と実績プールで続ける", async () => {
  const { allowed } = await discoverMoodSongCandidates("穏やか", "日本語", {
    ...moodDeps({}, [known("ポリリズム", "Perfume", ["calm"])]),
    genreChart: async () => { throw new Error("itunes HTTP 500"); },
  });
  assert.deepEqual(allowed.map((song) => song.title), ["ポリリズム"]);
});

test("安全確認に候補のタグとストアのジャンルを渡し、Last.fm の材料は使わない", async () => {
  let system = "";
  await screenMoodSongCandidates("穏やかな午後", [
    { title: "Song", artist: "Artist", rank: 1, tags: ["known:calm"], weight: 1, genre: "J-Pop" },
  ], "日本語", {
    chat: async (_feature, messages) => {
      system = messages[0]?.content ?? "";
      return '{"allowedIndices":[0]}';
    },
  });
  assert.match(system, /Source tags: known:calm/);
  assert.match(system, /Store genre: J-Pop/);
  assert.doesNotMatch(system, /Last\.fm|Listeners|Wiki summary/);
});

test("カタログの遮断中は LLM の分析・安全確認も API も呼ばずに空で返す", async () => {
  const called: string[] = [];
  const result = await discoverMoodSongCandidates("穏やかな午後", "日本語", {
    catalogAvailable: () => false,
    analyze: async () => { called.push("analyze"); throw new Error("must not analyze"); },
    screen: async () => { called.push("screen"); throw new Error("must not screen"); },
    genreChart: async () => { called.push("genreChart"); return []; },
    searchTracks: async () => { called.push("searchTracks"); return []; },
    knownSongs: async () => { called.push("knownSongs"); return []; },
  });
  assert.deepEqual(called, []);
  assert.deepEqual(result.allowed, []);
  assert.equal(result.screenedOutCount, 0);
  assert.deepEqual(result.tags, []);
});

test("環境音・作業用BGMは曲として扱わない", () => {
  assert.equal(isLikelySong(track("雨音(自然音)", "ヒーリング・ライフ")), false);
  assert.equal(isLikelySong(track("渋谷カフェで人気なジャズBGM", "NEKO魂-作業用ジャズのおすすめミュージック-")), false);
  assert.equal(isLikelySong(track("Rain", "Sleep Sounds", { genre: "Healing" })), false);
  assert.equal(isLikelySong(track("雨音はショパンの調べ", "小林麻美")), true);
  assert.equal(isLikelySong(track("渋谷系", "ピチカート・ファイヴ", { genre: "J-Pop" })), true);
});

test("曲名検索の結果から環境音を外してから候補にする", async () => {
  const { allowed } = await discoverMoodSongCandidates("雨音を聞いてる", "日本語", {
    ...moodDeps({}),
    analyze: async () => ({ request: noSignals, history: noSignals, tags: ["calm"], genre: null, titleQuery: "雨音" }),
    searchTracks: async () => [track("雨音(自然音)", "ヒーリング・ライフ"), track("雨音はショパンの調べ", "小林麻美")],
  });
  assert.deepEqual(allowed.map((song) => song.title), ["雨音はショパンの調べ"]);
});
