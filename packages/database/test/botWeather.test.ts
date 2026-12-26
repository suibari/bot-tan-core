import assert from "node:assert/strict";
import test from "node:test";
import { botWeatherState, currentWeatherKindFrom } from "../src/botWeather.js";

const now = new Date("2026-12-14T03:00:00Z");

test("botWeatherState stores the text, its kind and when it was fetched", () => {
  assert.deepEqual(botWeatherState("にわか雨", now), {
    text: "にわか雨",
    kind: "rainy",
    updatedAt: "2026-12-14T03:00:00.000Z",
  });
  assert.equal(botWeatherState("不明", now).kind, null);
});

test("currentWeatherKindFrom returns the kind while it is fresh", () => {
  const saved = botWeatherState("雪", new Date(now.getTime() - 50 * 60_000));
  assert.equal(currentWeatherKindFrom(saved, now), "snowy");
});

test("currentWeatherKindFrom drops stale, broken or unclassified weather", () => {
  assert.equal(currentWeatherKindFrom(botWeatherState("晴れ", new Date(now.getTime() - 61 * 60_000)), now), null);
  assert.equal(currentWeatherKindFrom(botWeatherState("不明", now), now), null);
  assert.equal(currentWeatherKindFrom({ kind: "cloudy", updatedAt: now.toISOString() }, now), null);
  assert.equal(currentWeatherKindFrom({ kind: "sunny", updatedAt: "yesterday" }, now), null);
  assert.equal(currentWeatherKindFrom(null, now), null);
  assert.equal(currentWeatherKindFrom("sunny", now), null);
});
