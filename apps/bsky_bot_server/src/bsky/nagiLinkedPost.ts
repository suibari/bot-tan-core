import type { ScheduledPostNagiLink } from "@bsky-affirmative-bot/clients";

const NAGI_POST = /^at:\/\/(did:(?:plc|web):[^/]+)\/com\.suibari\.nagi\.post\/([^/]+)$/;

export function buildNagiLinkedPost(nagiLink?: ScheduledPostNagiLink, nagiPostUri?: string) {
  if (!nagiLink?.label || !nagiPostUri) return undefined;
  const match = NAGI_POST.exec(nagiPostUri);
  if (!match) return undefined;
  return {
    label: nagiLink.label,
    uri: `https://nagi.suibari.com/thread/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}`,
  };
}
