/** PDS が返した XRPC エラー。「待てば直るか」「repo ごと無いか」を見分けるために持つ。 */
export class XrpcError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** 応答本文の error（エラー名）。 */
    readonly errorName?: string,
    /** 応答本文の message。 */
    readonly detail?: string,
  ) {
    super(message);
  }
}

/**
 * コレクションではなく repo そのものが PDS に無いか（凍結・削除・移転の後。#456）。
 *
 * 公式 PDS はエラー名が汎用の InvalidRequest で、本文の message にしか違いが出ない。
 * 5xx は一時的な不調なので、文面が似ていても含めない。
 */
export const isRepoMissing = (error: unknown): boolean =>
  error instanceof XrpcError &&
  error.status >= 400 &&
  error.status < 500 &&
  (error.errorName === "RepoNotFound" ||
    /^could not find repo\b/i.test(error.detail ?? ""));

/**
 * 1コレクションの一覧取得が 400 で失敗したら、その DID の照合全体は止めずに
 * そのコレクションだけ飛ばす。repo ごと無いとき（isRepoMissing）は含めない。
 *
 * Bridgy Fed の PDS は、規格外の site.standard.document（tags が128書記素超）を1件でも
 * 含むページを listRecords で返せず 400 InvalidRequest になる。何度やり直しても同じなので、
 * 全体を失敗にすると Nagi の投稿まで永久に照合されない（2026-10-01 は1日に1,759回失敗）。
 * 5xx・タイムアウトは一時的なので、これまでどおり失敗として再試行に回す。
 */
export const isPermanentListFailure = (error: unknown): boolean =>
  error instanceof XrpcError && error.status === 400 && !isRepoMissing(error);
