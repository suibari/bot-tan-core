// confidential client の署名鍵（ES256）を1組作る（nagi_client#534、API-49）。
//
//   pnpm --filter nagi-appview oauth-client:key                 # 新しい鍵
//   pnpm --filter nagi-appview oauth-client:key --kid nagi-2027 # kid を指定
//   pnpm --filter nagi-appview oauth-client:public-jwks         # .env の秘密鍵から公開鍵を作り直す
//
// 秘密鍵は AppView の .env と運営者のパスワード管理の2か所に置く（鍵を失うと全員がログインし直しになる）。
// 公開鍵は Vercel の NAGI_OAUTH_CLIENT_JWKS に置く。秘密鍵を Vercel に置いてはならない。

import { generateKeyPairSync } from "node:crypto";
import { clientPublicJwks, importClientPrivateKey } from "../src/services/oauthClientAssertion.js";

const args = process.argv.slice(2);

if (args.includes("--public")) {
  const raw = process.env.NAGI_OAUTH_CLIENT_PRIVATE_JWK;
  if (!raw) throw new Error("NAGI_OAUTH_CLIENT_PRIVATE_JWK is not set");
  const privateJwk = JSON.parse(raw) as Record<string, unknown>;
  importClientPrivateKey(privateJwk);
  console.log(`NAGI_OAUTH_CLIENT_JWKS='${JSON.stringify(clientPublicJwks(privateJwk))}'`);
} else {
  const kidFlag = args.indexOf("--kid");
  const kid =
    kidFlag >= 0 && args[kidFlag + 1]
      ? args[kidFlag + 1]
      : `nagi-oauth-client-${new Date().toISOString().slice(0, 10)}`;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = { ...privateKey.export({ format: "jwk" }), kid };

  console.log("# --- AppView の .env とパスワード管理に置く（秘密。公開しない） ---");
  console.log(`NAGI_OAUTH_CLIENT_PRIVATE_JWK='${JSON.stringify(privateJwk)}'`);
  console.log();
  console.log("# --- Vercel の環境変数に置く（公開鍵） ---");
  console.log(`NAGI_OAUTH_CLIENT_JWKS='${JSON.stringify(clientPublicJwks(privateJwk))}'`);
}
