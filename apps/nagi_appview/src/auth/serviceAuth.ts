import { verifyJwt } from "@atproto/xrpc-server";
import type { RequestHandler } from "express";
import { appviewAudience, config } from "../config.js";
import { ApiError } from "../middleware/errors.js";
import { idResolver } from "../util/idResolver.js";

declare global {
  namespace Express {
    interface Request {
      viewerDid?: string;
    }
  }
}
const key = (did: string, forceRefresh: boolean) =>
  idResolver().did.resolveAtprotoKey(did, forceRefresh);
const bearer = (header?: string) => header?.match(/^Bearer (.+)$/i)?.[1];
// atproto-proxy 経由（PDS がトークンを発行）と自前 getServiceAuth 経由の双方を受け付ける。
// Spring 2026 以降の PDS は full service reference (`did#service`) を aud に載せるが、
// 未更新の PDS は fragment を落として bare DID を載せるため、移行期は両方を許容する。
const acceptedAudiences = new Set([appviewAudience, config.appviewDid]);
const verify = async (jwt: string, lxm: string) => {
  // audience チェックは verifyJwt(ownDid=null) でスキップし、full/bare 両対応で自前検証する。
  const payload = await verifyJwt(jwt, null, lxm, key);
  if (!acceptedAudiences.has(payload.aud)) {
    throw new Error("jwt audience does not match service did");
  }
  return payload.iss;
};
// 開発専用: local appview へ直接当てる際は PDS 発行の service-auth JWT が無い。
// APPVIEW_DEV_TRUST_VIEWER=true のときだけ x-viewer-did ヘッダーを viewerDid として信用する。
const devViewer = (didHeader?: string): string | undefined => {
  if (!config.devTrustViewer) return undefined;
  return didHeader && /^did:(plc|web):/.test(didHeader) ? didHeader : undefined;
};
export const optionalServiceAuth =
  (lxm: string): RequestHandler =>
  async (req, _res, next) => {
    const token = bearer(req.header("authorization"));
    if (!token) {
      req.viewerDid = devViewer(req.header("x-viewer-did"));
      return next();
    }
    try {
      req.viewerDid = await verify(token, lxm);
      next();
    } catch {
      next(new ApiError(401, "auth_required", "Invalid service authentication"));
    }
  };
export const requiredServiceAuth =
  (lxm: string): RequestHandler =>
  async (req, _res, next) => {
    const token = bearer(req.header("authorization"));
    if (!token) {
      const viewer = devViewer(req.header("x-viewer-did"));
      if (viewer) {
        req.viewerDid = viewer;
        return next();
      }
      return next(new ApiError(401, "auth_required", "Authentication required"));
    }
    try {
      req.viewerDid = await verify(token, lxm);
      next();
    } catch {
      next(new ApiError(401, "auth_required", "Invalid service authentication"));
    }
  };
