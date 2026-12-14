/** Read independent projects with a bounded number of requests. Empty scope means ALL. */
export async function projectItems<T>(
  projectId: string,
  listProjects: () => Promise<{ id: string }[]>,
  read: (id: string) => Promise<T[]>,
): Promise<T[]> {
  const ids = projectId ? [projectId] : (await listProjects()).map(project => project.id);
  const pages: T[][] = new Array(ids.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
    while (next < ids.length) {
      const index = next++;
      pages[index] = await read(ids[index]);
    }
  }));
  return pages.flat();
}

/** The existing task endpoint is paginated; ALL must not silently stop at page one. */
export async function allTaskPages<T>(read: (offset: number, limit: number) => Promise<T[]>): Promise<T[]> {
  const items: T[] = [];
  const limit = 200;
  for (let offset = 0; ; offset += limit) {
    const page = await read(offset, limit);
    items.push(...page);
    if (page.length < limit) return items;
  }
}
