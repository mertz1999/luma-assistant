import type { SessionListItem } from "@luma/shared";

const compare = (a: Pick<SessionListItem, "updatedAt" | "id">, b: Pick<SessionListItem, "updatedAt" | "id">) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/** Collapse retries before slicing pages. All executions remain available in Tasks. */
export function latestTaskSessions(items: SessionListItem[]): SessionListItem[] {
  const newest = new Map<string, SessionListItem>();
  const manual: SessionListItem[] = [];
  for (const item of items) {
    if (!item.taskId) { manual.push(item); continue; }
    const key = JSON.stringify([item.projectId, item.taskId]);
    const current = newest.get(key);
    const at = item.taskExecutionAt ?? item.updatedAt;
    const previousAt = current ? current.taskExecutionAt ?? current.updatedAt : -Infinity;
    if (!current || at > previousAt || (at === previousAt && compare(item, current) < 0)) newest.set(key, item);
  }
  return [...manual, ...newest.values()].sort(compare);
}

export function sessionPage(items: SessionListItem[], limit = 10, cursor: string | null = null) {
  let after: { updatedAt: number; id: string } | null = null;
  if (cursor) {
    try {
      after = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!after || !Number.isFinite(after.updatedAt) || typeof after.id !== "string") throw Error();
    } catch { throw new Error("Invalid session cursor."); }
  }
  const sorted = items.slice().sort(compare).filter(item => !after || compare(item, after) > 0);
  const page = sorted.slice(0, limit);
  const last = page[page.length - 1];
  return { items: page, nextCursor: sorted.length > limit && last
    ? Buffer.from(JSON.stringify({ updatedAt: last.updatedAt, id: last.id })).toString("base64url") : null };
}

export function projectSessionPages(items: SessionListItem[], limit = 10) {
  const groups = new Map<string, SessionListItem[]>();
  for (const item of items) {
    const key = item.projectId || "inbox";
    const group = groups.get(key) ?? [];
    group.push(item); groups.set(key, group);
  }
  const pages = [...groups].map(([key, group]) => [key, sessionPage(group, limit)] as const);
  return { items: pages.flatMap(([, page]) => page.items).sort(compare), nextCursor: null,
    projectCursors: Object.fromEntries(pages.map(([key, page]) => [key, page.nextCursor])) };
}
