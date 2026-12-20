import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMorningPostRequest,
  buildWhimsicalPostRequest,
  buildGoodNightPostRequest,
} from "../src/scheduledPostRequests.js";

// AI・DB・外部APIは呼ばない。生成済みの固定値を使い、送信データ全体の契約を検証する。
// 余分なメタデータも入れ、オブジェクトの展開による漏出を検知する。
const generated = {
  textJa: "日本語の生成本文",
  textEn: "Generated English text",
  theme: "内部用テーマ",
  selectedNewsUrl: "https://news.example/article",
  selectedNewsArticleId: "internal-news-id",
  selectedMemoryDocumentIds: [123],
  selectedGiftIndex: 2,
  usedYoutubeShort: true,
};
const song = {
  title: "again",
  artist: "YUI",
  url: "https://www.youtube.com/watch?v=stub",
  songUrl: "https://open.spotify.com/search/YUI%20again",
  thumbnailUrl: "https://image.example/jacket.jpg",
  comment: "曲の紹介文は定期ポストへ付けない",
  songKey: "internal-song-key",
  documentId: 456,
};
const image = {
  dataBase64: "c3R1Yg==", mimeType: "image/png", width: 1, height: 1, alt: "画像スタブ",
};

test("おはよう：Blueskyは日本語の質問と固定タグ、英語はNagiへのリンク。曲・ニュース・画像・引用元を付けない", () => {
  assert.deepEqual(buildMorningPostRequest(generated), {
    kind: "morning",
    contentByTarget: {
      bsky: {
        text: "日本語の生成本文",
        footer: "#全肯定質問コーナー #BottansQuestion",
        nagiLink: { label: "🌐 English" },
      },
      // Fedi は同じ日本語の本文にタグを続ける。Nagi へのリンクは付けない
      fedi: { text: "日本語の生成本文\n\n#全肯定質問コーナー #BottansQuestion" },
      nagi: {
        text: "日本語の生成本文\n\n#全肯定質問コーナー #BottansQuestion",
        langs: ["ja"],
        translations: [{ lang: "en", text: "Generated English text\n\n#全肯定質問コーナー #BottansQuestion" }],
      },
    },
  });
});

const news = {
  uri: "at://did:plc:bot/com.suibari.nagi.news/3newsrkey",
  cid: "bafynewscid",
  rkey: "3newsrkey",
  articleId: "internal-article-id",
  titleJa: "日本語の見出し",
  titleEn: "English headline",
  commentJa: "内部用の紹介文",
  commentEn: "internal comment",
  sourceName: "Example News",
  imageUrl: "https://image.example/news.jpg",
};

for (const isJapanesePost of [true, false]) {
  test(`気まぐれ：Bluesky ${isJapanesePost ? "日本語" : "英語"}はNagiニュースページのカード、Nagiはニュースを引用`, () => {
    assert.deepEqual(buildWhimsicalPostRequest({ generated, song, isJapanesePost, news }), {
      kind: "whimsical",
      contentByTarget: {
        bsky: {
          text: isJapanesePost ? "日本語の生成本文" : "Generated English text",
          footer: "MyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub",
          nagiLink: isJapanesePost
            ? { label: "🌐 English" }
            : { label: "🌐 日本語" },
          external: {
            uri: "https://nagi.suibari.com/news/3newsrkey",
            title: isJapanesePost ? "日本語の見出し" : "English headline",
            description: isJapanesePost ? "Example News · Nagi のニュース" : "Example News · News on Nagi",
            thumbUrl: "https://image.example/news.jpg",
          },
        },
        // Fedi はカードの代わりに本文の末尾へニュースページの URL を置く。英語の回でも日本語
        fedi: {
          text: "日本語の生成本文" +
            "\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub\n\nhttps://nagi.suibari.com/news/3newsrkey",
        },
        nagi: {
          text: "日本語の生成本文\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub",
          langs: ["ja"],
          translations: [{ lang: "en", text: "Generated English text\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub" }],
          quote: { uri: news.uri, cid: news.cid },
        },
      },
    });
  });
}

test("気まぐれ：画像の無い記事・英訳見出しの無い記事でもカードを作る", () => {
  const { imageUrl: _image, titleEn: _titleEn, sourceName: _source, ...plain } = news;
  const request = buildWhimsicalPostRequest({ generated, song: null, isJapanesePost: false, news: plain });
  assert.deepEqual(request.contentByTarget.bsky?.external, {
    uri: "https://nagi.suibari.com/news/3newsrkey",
    title: "日本語の見出し",
    description: "News on Nagi",
  });
});

test("気まぐれ：曲なし・ニュースなしで余分な要素や空の曲欄を付けない", () => {
  assert.deepEqual(buildWhimsicalPostRequest({ generated, song: null, isJapanesePost: true, news: null }), {
    kind: "whimsical",
    contentByTarget: {
      bsky: { text: "日本語の生成本文", nagiLink: { label: "🌐 English" } },
      fedi: { text: "日本語の生成本文" },
      nagi: {
        text: "日本語の生成本文",
        langs: ["ja"],
        translations: [{ lang: "en", text: "Generated English text" }],
      },
    },
  });
});

test("気まぐれ：ニュースなし・曲ありでもニュース枠や画像を追加しない", () => {
  assert.deepEqual(buildWhimsicalPostRequest({
    generated, song, isJapanesePost: true,
  }), {
    kind: "whimsical",
    contentByTarget: {
      bsky: {
        text: "日本語の生成本文",
        footer: "MyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub",
        nagiLink: { label: "🌐 English" },
      },
      fedi: { text: "日本語の生成本文\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub" },
      nagi: {
        text: "日本語の生成本文\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub",
        langs: ["ja"],
        translations: [{ lang: "en", text: "Generated English text\n\nMyMoodSong:\nagain - YUI\nhttps://www.youtube.com/watch?v=stub" }],
      },
    },
  });
});

const sleepSprite = {
  dataBase64: "c2xlZXA=", mimeType: "image/png", width: 1200, height: 675, alt: "いまの全肯定botたんのドット絵。すやすや",
};

for (const withVideo of [true, false]) {
  for (const withImage of [true, false]) {
    test(`おやすみ：動画${withVideo ? "あり" : "なし"}・絵${withImage ? "あり" : "なし"}、出来事・動画（BlueskyはRP先、Nagiは埋め込み元）・任意の絵だけ`, () => {
      const nightVideo = { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" };
      const result = buildGoodNightPostRequest({
        generated,
        nightVideo: withVideo ? nightVideo : null,
        image: withImage ? image : null,
        sprite: withImage ? sleepSprite : null,
      });
      assert.deepEqual(result, {
        kind: "good-night",
        contentByTarget: {
          bsky: {
            text: "日本語の生成本文",
            nagiLink: { label: "🌐 English" },
            // image（その日の絵）は Leaflet の日記用、spriteImage（いまのbotたん）が投稿に付く（#353）
            ...(withImage ? { image, spriteImage: sleepSprite } : {}),
            ...(withVideo
              ? { nightVideo }
              : {}),
          },
          // いまのbotたん（寝姿）と夜の動画を添える。その日の絵は渡さない（Nagi に閉じる）
          fedi: {
            text: "日本語の生成本文",
            ...(withImage ? { image: sleepSprite } : {}),
            ...(withVideo ? { nightVideo } : {}),
          },
          nagi: {
            text: "日本語の生成本文",
            langs: ["ja"],
            translations: [{ lang: "en", text: "Generated English text" }],
            ...(withImage ? { image } : {}),
            ...(withVideo ? { nightVideo } : {}),
          },
        },
      });
    });
  }
}

test("おやすみ：コメントの生成なしで動画をリポスト対象にする", () => {
  const result = buildGoodNightPostRequest({
    generated,
    nightVideo: { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" },
  });
  assert.deepEqual(result.contentByTarget.bsky?.nightVideo, {
    uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid",
  });
});

const sprite = {
  dataBase64: "c3ByaXRl", mimeType: "image/png", width: 1200, height: 675, alt: "いまの全肯定botたんのドット絵。起きた",
};

test("おはよう：いまのbotたんの絵は Bluesky と Fediverse にだけ付け、Nagi には付けない", () => {
  const request = buildMorningPostRequest(generated, sprite);
  assert.deepEqual(request.contentByTarget.bsky?.image, sprite);
  assert.deepEqual(request.contentByTarget.fedi?.image, sprite);
  assert.equal(request.contentByTarget.nagi?.image, undefined);
  assert.ok(!("image" in request.contentByTarget.nagi!));
  // 絵が無い回はキーごと持たない（他の要素は絵なしの回と同じ）
  assert.deepEqual(buildMorningPostRequest(generated, null), buildMorningPostRequest(generated));
  for (const target of ["bsky", "fedi", "nagi"] as const) {
    assert.ok(!("image" in buildMorningPostRequest(generated, null).contentByTarget[target]!));
  }
});

for (const withNews of [true, false]) {
  test(`気まぐれ（ニュース${withNews ? "あり" : "なし"}）：絵は Bluesky と Fediverse にだけ。ニュースのカード・引用はそのまま`, () => {
    const request = buildWhimsicalPostRequest({
      generated, song, isJapanesePost: true, news: withNews ? news : null, sprite,
    });
    const plain = buildWhimsicalPostRequest({ generated, song, isJapanesePost: true, news: withNews ? news : null });
    assert.deepEqual(request.contentByTarget.bsky, { ...plain.contentByTarget.bsky, image: sprite });
    assert.deepEqual(request.contentByTarget.fedi, { ...plain.contentByTarget.fedi, image: sprite });
    assert.deepEqual(request.contentByTarget.nagi, plain.contentByTarget.nagi);
    assert.ok(!("image" in request.contentByTarget.nagi!));
  });
}

test("おやすみ：その日の絵（AI 生成）は Nagi と Leaflet 用の bsky にだけ渡し、Fediverse にはいまのbotたんを渡す", () => {
  const nightVideo = { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" };
  const request = buildGoodNightPostRequest({ generated, nightVideo, image, sprite: sleepSprite });
  assert.deepEqual(request.contentByTarget.fedi, { text: "日本語の生成本文", image: sleepSprite, nightVideo });
  assert.deepEqual(request.contentByTarget.nagi?.image, image);
  // Bluesky サーバは受け取ったおやすみの絵を Leaflet の日記にだけ使う（投稿には付けない）
  assert.deepEqual(request.contentByTarget.bsky?.image, image);
  // いまのbotたんは image としては Nagi・Bluesky に渡さない
  for (const target of ["bsky", "nagi"] as const) {
    assert.notDeepEqual(request.contentByTarget[target]?.image, sleepSprite);
  }
});

test("おやすみ：いまのbotたん（寝姿）は Bluesky に spriteImage で渡す。その日の絵とは混ざらない（#353）", () => {
  const nightVideo = { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" };
  const request = buildGoodNightPostRequest({ generated, nightVideo, image, sprite: sleepSprite });
  const plain = buildGoodNightPostRequest({ generated, nightVideo, image, sprite: null });
  assert.deepEqual(request.contentByTarget.bsky, { ...plain.contentByTarget.bsky, spriteImage: sleepSprite });
  assert.deepEqual(request.contentByTarget.bsky?.image, image);
  // Fediverse・Nagi は従来どおり（spriteImage を持たない）
  assert.deepEqual(request.contentByTarget.fedi, { text: "日本語の生成本文", image: sleepSprite, nightVideo });
  assert.deepEqual(request.contentByTarget.nagi, plain.contentByTarget.nagi);
  for (const target of ["fedi", "nagi"] as const) {
    assert.ok(!("spriteImage" in request.contentByTarget[target]!));
  }
  // その日の絵が無い日でもドット絵だけは渡す
  const spriteOnly = buildGoodNightPostRequest({ generated, sprite: sleepSprite });
  assert.deepEqual(spriteOnly.contentByTarget.bsky?.spriteImage, sleepSprite);
  assert.ok(!("image" in spriteOnly.contentByTarget.bsky!));
  // ドット絵が無い日はキーごと持たない
  assert.ok(!("spriteImage" in plain.contentByTarget.bsky!));
});

test("おはよう・気まぐれは spriteImage を使わない（従来どおり image）", () => {
  for (const request of [
    buildMorningPostRequest(generated, sprite),
    buildWhimsicalPostRequest({ generated, song, isJapanesePost: true, sprite }),
  ]) {
    for (const target of ["bsky", "fedi", "nagi"] as const) {
      assert.ok(!("spriteImage" in request.contentByTarget[target]!));
    }
  }
});

test("おやすみ：ドット絵が間に合わない日は、その日の絵があっても Fediverse は動画と本文だけ", () => {
  const nightVideo = { uri: "at://did:plc:bot/app.bsky.feed.post/video", cid: "video-cid" };
  const request = buildGoodNightPostRequest({ generated, nightVideo, image, sprite: null });
  assert.deepEqual(request.contentByTarget.fedi, { text: "日本語の生成本文", nightVideo });
  assert.ok(!("image" in request.contentByTarget.fedi!));
  assert.ok(!("spriteImage" in request.contentByTarget.bsky!));
});

// --- 気まぐれの Nagi の場面絵（#345） ---

const dotSprite = {
  dataBase64: "ZG90", mimeType: "image/png", width: 1200, height: 675, alt: "いまの全肯定botたんのドット絵。本を読んでいる",
};
const scene = {
  dataBase64: "c2NlbmU=", mimeType: "image/png", width: 1024, height: 1024, alt: "全肯定botたんの気まぐれのひとコマ。日本語の生成本文",
};

for (const withNews of [true, false]) {
  test(`気まぐれ：場面絵は Nagi にだけ入り、Bluesky・Misskey はドット絵だけ（ニュース${withNews ? "あり＝引用と同居" : "なし"}）`, () => {
    const request = buildWhimsicalPostRequest({
      generated, song, isJapanesePost: true, news: withNews ? news : null, sprite: dotSprite, nagiImage: scene,
    });
    assert.deepEqual(request.contentByTarget.nagi?.image, scene);
    assert.deepEqual(request.contentByTarget.bsky?.image, dotSprite);
    assert.deepEqual(request.contentByTarget.fedi?.image, dotSprite);
    assert.deepEqual(request.contentByTarget.nagi?.quote, withNews ? { uri: news.uri, cid: news.cid } : undefined);
    // 場面絵のデータが Bluesky・Misskey へ漏れていない
    const leaked = JSON.stringify({ bsky: request.contentByTarget.bsky, fedi: request.contentByTarget.fedi });
    assert.ok(!leaked.includes(scene.dataBase64));
  });
}

test("気まぐれ：場面絵が描けなかった回（枠なし・時間切れ・検査不合格）は Nagi に画像を付けない", () => {
  const request = buildWhimsicalPostRequest({
    generated, song: null, isJapanesePost: true, news, sprite: dotSprite, nagiImage: null,
  });
  assert.equal(request.contentByTarget.nagi?.image, undefined);
  assert.deepEqual(request.contentByTarget.nagi?.quote, { uri: news.uri, cid: news.cid });
});

test("おはよう：Nagi には絵を付けない（場面絵もドット絵も）", () => {
  const request = buildMorningPostRequest(generated, dotSprite);
  assert.equal(request.contentByTarget.nagi?.image, undefined);
  assert.deepEqual(request.contentByTarget.bsky?.image, dotSprite);
  assert.deepEqual(request.contentByTarget.fedi?.image, dotSprite);
});
