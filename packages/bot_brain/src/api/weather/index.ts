import https from 'https';
import axios from 'axios';

interface OpenMeteoResponse {
    current_weather: {
        temperature: number;
        windspeed: number;
        winddirection: number;
        weathercode: number;
        is_day: number;
        time: string;
    };
}

// WMO Weather interpretation codes (WW)
// https://open-meteo.com/en/docs
const weatherCodeMap: Record<number, string> = {
    0: '快晴',
    1: '晴れ',
    2: '晴れ時々曇り',
    3: '曇り',
    45: '霧',
    48: '霧氷',
    51: '霧雨',
    53: '霧雨',
    55: '霧雨',
    56: '霧雨',
    57: '霧雨',
    61: '雨',
    63: '雨',
    65: '雨',
    66: '雨',
    67: '雨',
    71: '雪',
    73: '雪',
    75: '雪',
    77: '雪',
    80: 'にわか雨',
    81: 'にわか雨',
    82: 'にわか雨',
    85: '雪',
    86: '雪',
    95: '雷雨',
    96: '雷雨',
    99: '雷雨',
};

const WEATHER_REQUEST_TIMEOUT_MS = 5_000;

export async function getYokohamaWeather(): Promise<string> {
    const response = await axios.get<OpenMeteoResponse>(
        'https://api.open-meteo.com/v1/forecast?latitude=35.4437&longitude=139.638&current_weather=true&timezone=Asia%2FTokyo',
        {
            httpsAgent: new https.Agent({ family: 4 }), // IPv4でないとアクセスできない
            timeout: WEATHER_REQUEST_TIMEOUT_MS,
        }
    );
    const code = response.data.current_weather.weathercode;
    return weatherCodeMap[code] || '不明';
}

/**
 * 絵に出す天気の区分。Nagi の「いまのbotたん」のドット絵が使う（docs/mood-sprite.md）。
 * 粒度は晴・雨・雪の3つでよい（2026-12 オーナー決定）。
 */
export type WeatherKind = "sunny" | "rainy" | "snowy";

export const WEATHER_KINDS: readonly WeatherKind[] = ["sunny", "rainy", "snowy"];

/**
 * getYokohamaWeather の文字列を3区分に分ける。曇り・霧は晴に寄せ、霧雨・にわか雨・雷雨は雨にする。
 * 空・「不明」・知らない文字列は null（天気を絵に出さない）。
 */
export function classifyWeather(weather: string | null | undefined): WeatherKind | null {
    const text = weather?.trim();
    if (!text || text === '不明') return null;
    if (/雪/.test(text)) return 'snowy';
    if (/雨/.test(text)) return 'rainy';
    if (/晴|曇|くもり|霧/.test(text)) return 'sunny';
    return null;
}
