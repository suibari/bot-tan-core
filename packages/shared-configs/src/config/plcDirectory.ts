import { SAFE_FETCH_TIMEOUT_MS, safeFetch } from "../util/ssrf.js";

export const DEFAULT_PLC_DIRECTORY_URL = "https://plc.directory";

/**
 * did:plc を解決する PLC directory の URL。既定は本家の plc.directory。
 * PLC_DIRECTORY_URL は NODE_ENV=development のときだけ読み込む。
 * セルフホストの PDS（Nagi PDS を含む）の did:plc もすべて plc.directory に載るので、
 * 向き先を変えると他の PDS のユーザーを解決できなくなる。
 *
 * dotenv より先に評価されないよう、module scope ではなく呼び出し時に読むこと。
 */
export function plcDirectoryUrl(): string {
  if (process.env.NODE_ENV !== "development") return DEFAULT_PLC_DIRECTORY_URL;
  const raw = process.env.PLC_DIRECTORY_URL?.trim();
  if (!raw) return DEFAULT_PLC_DIRECTORY_URL;
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("PLC_DIRECTORY_URL must be an http(s) origin without a path");
  }
  return url.origin;
}

const PLC_DID = /^did:plc:[a-z2-7]+$/;

/** did:plc の DID ドキュメントの URL。DID 以外の文字列でパスを組ませない。 */
export function plcDocumentUrl(did: string): URL {
  if (!PLC_DID.test(did)) throw new Error(`${did} is not a did:plc`);
  return new URL(`/${did}`, plcDirectoryUrl());
}

/**
 * did:plc の DID ドキュメントを取得する。既定の plc.directory は他の外部取得と同じく
 * safeFetch を通す。PLC_DIRECTORY_URL は運用者が設定した接続先なので、ローカルの PLC を
 * 指せるよう公開ホスト判定を外す。
 */
export function fetchPlcDocument(did: string, init: RequestInit = {}): Promise<Response> {
  const url = plcDocumentUrl(did);
  if (url.origin === DEFAULT_PLC_DIRECTORY_URL) return safeFetch(url.href, init);
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(SAFE_FETCH_TIMEOUT_MS) });
}
