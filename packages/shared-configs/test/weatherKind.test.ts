import assert from "node:assert/strict";
import test from "node:test";
import { classifyWeather, isWeatherKind } from "../src/weatherKind.js";

test("classifyWeather puts clear and cloudy skies on the sunny side", () => {
  for (const weather of ["快晴", "晴れ", "晴れ時々曇り", "曇り", "くもり時々晴れ", "霧", "霧氷"]) {
    assert.equal(classifyWeather(weather), "sunny", weather);
  }
});

test("classifyWeather treats drizzle, showers and thunderstorms as rain", () => {
  for (const weather of ["雨", "霧雨", "にわか雨", "雷雨"]) {
    assert.equal(classifyWeather(weather), "rainy", weather);
  }
});

test("classifyWeather recognizes snow", () => {
  assert.equal(classifyWeather("雪"), "snowy");
  assert.equal(classifyWeather("雨のち雪"), "snowy");
});

test("classifyWeather returns null when the weather is unknown or missing", () => {
  for (const weather of ["", "  ", "不明", "砂嵐", null, undefined]) {
    assert.equal(classifyWeather(weather), null, String(weather));
  }
});

test("isWeatherKind accepts only the three kinds", () => {
  assert.equal(isWeatherKind("rainy"), true);
  assert.equal(isWeatherKind("cloudy"), false);
  assert.equal(isWeatherKind(null), false);
});
