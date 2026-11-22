import { sanitizeMisskeyText } from "./misskeyText.js";

/** monologue（ひとりごと）は Nagi 専用なので受け付けない（Bluesky と同じ） */
export const FEDI_SCHEDULED_KINDS: ReadonlySet<string> = new Set(["morning", "whimsical", "good-night"]);

export interface ScheduledPostWire {
  kind?: unknown;
  text?: unknown;
}

export type ScheduledPostOutcome =
  | { status: 200; body: { uri: string; cid: string } }
  | { status: 400; body: { error: string } };

export interface ScheduledPostDeps {
  /** 公開範囲 public でノートを作り、ノート ID を返す。ドライランなら undefined */
  createPublicNote: (text: string) => Promise<string | undefined>;
  now?: () => number;
}

/**
 * biorhythm_server からの定期ポスト（`POST /posts/scheduled`）。
 *
 * 公開範囲は public。返信と違ってハッシュタグは残す（タグで見つけてもらうため）。
 * メンションと MFM 関数は無効にする。
 *
 * Misskey には URI と CID が無いので、どちらにもノート ID を入れて返す
 * （`ScheduledPostResult` の取り決め）。biorhythm_server はこの ID を、返答の照合用に
 * `fedi_question_state` / `fedi_scheduled_post_context` へ残す。
 */
export async function publishFediScheduledPost(
  request: ScheduledPostWire,
  deps: ScheduledPostDeps,
): Promise<ScheduledPostOutcome> {
  if (
    typeof request.kind !== "string" ||
    !FEDI_SCHEDULED_KINDS.has(request.kind) ||
    typeof request.text !== "string" ||
    !request.text.trim()
  ) {
    return { status: 400, body: { error: "kind and text are required" } };
  }
  const text = sanitizeMisskeyText(request.text, { keepHashtags: true });
  const noteId =
    (await deps.createPublicNote(text)) ?? `dry-run-${(deps.now ?? Date.now)()}`;
  console.log(`[INFO][FEDI][SCHEDULED] posted ${request.kind}: ${noteId}`);
  return { status: 200, body: { uri: noteId, cid: noteId } };
}
