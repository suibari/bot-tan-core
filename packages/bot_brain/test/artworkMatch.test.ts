// NowPlayingAt（shared/artworkMatch.test.ts）からコピー。vitest の expect だけを node:assert に寄せた。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { looseKey, pickArtwork, scoreCandidate, type ArtworkCandidate } from '../src/api/catalog/artworkMatch.js';

const expect = (actual: unknown) => ({
  toBe: (expected: unknown) => assert.equal(actual, expected),
  toBeNull: () => assert.equal(actual, null),
  toBeGreaterThan: (expected: number) => assert.ok((actual as number) > expected, `${actual} > ${expected}`),
});

const c = (artist: string, title: string, album = '', imageUrl = `img:${artist}/${title}/${album}`): ArtworkCandidate => ({
  artist,
  title,
  album,
  imageUrl,
});

describe('looseKey', () => {
  test('folds width, case, dots and symbols', () => {
    expect(looseKey('イシュカン･コミュニケーション')).toBe(looseKey('イシュカン・コミュニケーション'));
    expect(looseKey('めいど・うぃず・どらごんず♥')).toBe('めいどうぃずどらごんず');
    expect(looseKey('ＳＨＩＮＹ Days')).toBe('shinydays');
  });
});

describe('scoreCandidate', () => {
  const q = { artist: 'ヒャダイン', title: 'ヒャダインのじょーじょーゆーじょー' };

  test('a different artist is never this song', () => {
    expect(scoreCandidate(c('MF Mobile Melody Creators', q.title), q)).toBeNull();
    expect(scoreCandidate(c('Morfonica', '青空のラプソディ (Cover)'), { artist: 'fhána', title: '青空のラプソディ' })).toBeNull();
  });

  test('a different title is never this song', () => {
    expect(scoreCandidate(c('ヒャダイン', '別の曲'), q)).toBeNull();
  });

  test('other versions rank below the original', () => {
    const orig = scoreCandidate(c('みかくにんぐッ!', 'とまどい→レシピ', 'とまどい→レシピ - EP'), {
      artist: 'みかくにんぐッ!',
      title: 'とまどい→レシピ',
    })!;
    const offVocal = scoreCandidate(c('みかくにんぐッ!', 'とまどい→レシピ(off Vocal)', 'とまどい→レシピ - EP'), {
      artist: 'みかくにんぐッ!',
      title: 'とまどい→レシピ',
    })!;
    expect(orig).toBeGreaterThan(offVocal);
  });

  test('asking for a version does not penalize it', () => {
    const q2 = { artist: '亜咲花', title: 'SHINY DAYS (TV Size)' };
    expect(scoreCandidate(c('亜咲花', 'SHINY DAYS (TV Size)'), q2)).toBe(10);
  });
});

describe('pickArtwork', () => {
  test('skips ringtone and music-box versions listed first', () => {
    const got = pickArtwork(
      [
        c('オルゴール ミドリ', 'とまどい→レシピ (Originally Performed by みかくにんぐッ!)', 'オルゴール アニメソングス!'),
        c('みかくにんぐッ!', 'とまどい→レシピ', 'ベストアルバム『未確認で歌唱形』'),
        c('みかくにんぐッ!', 'とまどい→レシピ', 'とまどい→レシピ'),
      ],
      { artist: 'みかくにんぐッ!', title: 'とまどい→レシピ', album: 'とまどい→レシピ' },
    );
    expect(got?.album).toBe('とまどい→レシピ');
  });

  test('the album sent by the scrobbler wins among originals', () => {
    const got = pickArtwork(
      [
        c('亜咲花', 'SHINY DAYS', 'Shiny Days (Tv Anime "Laid-Back Camp" Opening Theme)'),
        c('亜咲花', 'SHINY DAYS', 'Heart Touch'),
      ],
      { artist: '亜咲花', title: 'SHINY DAYS', album: 'HEART TOUCH' },
    );
    expect(got?.album).toBe('Heart Touch');
  });

  test('nothing matching → null (fall through to the next source)', () => {
    expect(pickArtwork([c('Imagine Dragons', 'Enemy')], { artist: 'スーパーちょろゴンず', title: 'めいど・うぃず・どらごんず♥' })).toBeNull();
  });
});
