import type { RequestHandler } from "express";
import { config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import {
  createClientAssertionSigner,
  type ClientAssertionSigner,
} from "../services/oauthClientAssertion.js";

let signer: ClientAssertionSigner | undefined;

function getSigner(): ClientAssertionSigner {
  if (!config.oauthClient)
    throw new ApiError(501, "NotConfigured", "Client assertions are not configured");
  signer ??= createClientAssertionSigner({
    privateJwk: config.oauthClient.privateJwk,
    clientOrigins: config.clientOrigins,
  });
  return signer;
}

/** API-49。署名した内容も送り先も記録しない。 */
export const postOAuthClientAssertion: RequestHandler = async (req, res) => {
  const body = (req.body ?? {}) as { endpoint?: unknown };
  const assertion = await getSigner().sign({
    origin: req.header("origin"),
    endpoint: body.endpoint,
  });
  res.set("Cache-Control", "no-store").json(assertion);
};
