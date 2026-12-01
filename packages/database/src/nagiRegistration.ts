import { eq } from "drizzle-orm";
import { db } from "./db.js";
import { nagiRegistrations } from "./nagiSchema.js";

/**
 * Nagi の利用者か。正本は nagi.registrations（PDS の profile ではない）。
 * 取り込み（AppView）と返信ジョブの判定（nagi_bot_server）の両方がこれを引く。
 */
export async function isNagiRegistered(did: string): Promise<boolean> {
  if (!did) return false;
  const [row] = await db
    .select({ did: nagiRegistrations.did })
    .from(nagiRegistrations)
    .where(eq(nagiRegistrations.did, did))
    .limit(1);
  return row !== undefined;
}

/**
 * 利用登録を記録する。何度呼んでも初回の registeredAt は動かさず、同意した規約の版と
 * profile の参照だけを最新にする。新しく入った行なら created: true。
 */
export async function registerNagiAccount(
  did: string,
  { termsVersion, profileUri }: { termsVersion: string; profileUri: string | null },
): Promise<{ created: boolean }> {
  const [existing] = await db
    .select({ did: nagiRegistrations.did })
    .from(nagiRegistrations)
    .where(eq(nagiRegistrations.did, did))
    .limit(1);
  await db
    .insert(nagiRegistrations)
    .values({ did, termsVersion, profileUri })
    .onConflictDoUpdate({
      target: nagiRegistrations.did,
      set: { termsVersion, profileUri },
    });
  return { created: existing === undefined };
}
