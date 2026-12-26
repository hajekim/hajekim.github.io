import { getCollection } from "astro:content";
import { postFilter } from "./postFilter";

export type SearchCategory = { id: string; label: string; count: number };

export async function getSearchCategories(): Promise<SearchCategory[]> {
  const posts = (await getCollection("posts")).filter(postFilter);
  const counts = new Map<string, number>();

  for (const post of posts) {
    const cats = post.data.categories ?? [];
    for (const cat of cats) {
      if (!cat) continue;
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
  }

  const sorted = Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id, count]) => ({ id, label: id, count }));

  return [{ id: "all", label: "전체", count: posts.length }, ...sorted];
}
