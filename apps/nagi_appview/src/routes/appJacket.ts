import type { RequestHandler } from "express";
import { ApiError } from "../middleware/errors.js";
import { getProfileApps } from "../services/profileApps.js";
import { songJackets } from "../services/songJacket.js";
import { DID } from "../util/pds.js";

const KEY = /^[0-9a-f]{32}$/;

/**
 * 使っているアプリの曲のジャケット。閲覧したことが配信元へ伝わらないよう、ここから配る。
 * URL を返したのが別の API プロセスだと曲を覚えていないので、その人の中身を読んで確かめる。
 */
export const getAppJacket: RequestHandler = async (req, res, next) => {
  try {
    const { did, key } = req.params;
    if (!DID.test(did) || !KEY.test(key))
      throw new ApiError(400, "invalid_request", "Invalid jacket");
    if (!songJackets.has(key)) await getProfileApps(did);
    const jacket = await songJackets.get(key).catch((error) => {
      console.warn("[WARN][APP_JACKET]", error instanceof Error ? error.message : String(error));
      throw new ApiError(502, "upstream_unavailable", "Jacket unavailable");
    });
    if (!jacket) throw new ApiError(404, "not_found", "Jacket not found");
    res.set({
      "Content-Type": jacket.type,
      "Cache-Control": "public, max-age=86400, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(jacket.body);
  } catch (error) {
    // 次の曲に変わった直後などの失敗を、CDN とブラウザに残さない。
    res.set("Cache-Control", "no-store");
    next(error);
  }
};
