import type { SessionListItem, SessionListResponse } from "@luma/shared";

/** Resolve an explicit session even when it is outside the sidebar's latest ten. */
export async function findSessionTarget(
  target: { sessionId: string; runId?: string | null },
  readPage: (cursor: string | null) => Promise<SessionListResponse>,
  resolveAliases?: () => Promise<string[]>,
): Promise<SessionListItem | null> {
  const aliases = new Set([target.sessionId]);
  if (resolveAliases) {
    try { for (const id of await resolveAliases()) if (id) aliases.add(id); }
    catch { /* A retained session can outlive its run record. */ }
  }
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await readPage(cursor);
    const found = page.items.find(item => aliases.has(item.id) || (target.runId && item.latestRunId === target.runId));
    if (found) return found;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) break;
    if (cursor) seen.add(cursor);
  } while (cursor);
  return null;
}

export function taskSessionUrl(sessionId: string, runId: string | null, projectId: string, popup = true): string {
  const query = new URLSearchParams({ session: sessionId, sessionProject: projectId });
  if (runId) query.set("sessionRun", runId);
  if (popup) query.set("sessionPopup", "1");
  return `/?${query}#/`;
}
