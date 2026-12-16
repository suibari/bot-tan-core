import { fileURLToPath } from "node:url";
import type { RequestHandler } from "express";
import { ApiError } from "../middleware/errors.js";
import { PROFILE_APPS } from "../profileApps/registry.js";

const directory = fileURLToPath(new URL("../../assets/app-icons", import.meta.url));

/** 使っているアプリのアイコン。閲覧のたびに各アプリのサイトへ取りに行かせないため、ここから配る。 */
export const getAppIcon: RequestHandler = (req, res, next) => {
  const app = PROFILE_APPS.find(({ id }) => id === req.params.id);
  if (!app) {
    next(new ApiError(404, "not_found", "App not found"));
    return;
  }
  res.sendFile(`${app.id}.png`, { root: directory, maxAge: "1d" }, (error) => {
    if (error) next(error);
  });
};
