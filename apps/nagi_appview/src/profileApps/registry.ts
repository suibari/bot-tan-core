import type { AppDefinition } from "./define.js";
import { ankiat } from "./apps/ankiat.js";
import { atsumeat } from "./apps/atsumeat.js";
import { attrpg } from "./apps/attrpg.js";
import { dasenat } from "./apps/dasenat.js";
import { meyasuat } from "./apps/meyasuat.js";
import { nowplayingat } from "./apps/nowplayingat.js";
import { trilinesat } from "./apps/trilinesat.js";
import { REVIEWED_APPS } from "./reviewed/apps.js";
import { toDefinition } from "./reviewed/define.js";
import { RESOLVERS } from "./reviewed/resolvers.js";

/** 対象のアプリ。表示は最後に使った順で、同じ時刻のときだけこの並びになる。 */
export const PROFILE_APPS: readonly AppDefinition[] = [
  trilinesat,
  meyasuat,
  attrpg,
  nowplayingat,
  ankiat,
  dasenat,
  atsumeat,
  ...REVIEWED_APPS.map((app) => toDefinition(app, RESOLVERS[app.resolver])),
];
