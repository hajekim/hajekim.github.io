import { getCollection, type CollectionEntry } from "astro:content";
import { postFilter } from "./postFilter";
import { SERIES_MAP, type SeriesMeta, type SeriesSlug } from "@/data/series";

export type ResolvedSeries = SeriesMeta & {
  posts: CollectionEntry<"posts">[];
  plannedCount: number;
  latestDate: Date;
};

/**
 * Strip repetitive "[Series Name N/M] " or "[Series Name] " prefixes
 * when rendering compact episode rows inside a series card or playlist box.
 */
export function stripSeriesTitlePrefix(title: string): string {
  return title.replace(/^\[[^\]]+\]\s*/, "").trim() || title;
}

export async function getPublishedSeries(): Promise<ResolvedSeries[]> {
  const allEntries = await getCollection("posts");

  const plannedCounts = new Map<SeriesSlug, number>();
  for (const post of allEntries) {
    if (post.data.draft) continue;
    const slug = post.data.series;
    if (!slug) continue;
    plannedCounts.set(slug, (plannedCounts.get(slug) ?? 0) + 1);
  }

  const publishedPosts = allEntries.filter(postFilter);
  const grouped = new Map<SeriesSlug, CollectionEntry<"posts">[]>();

  for (const post of publishedPosts) {
    const slug = post.data.series;
    if (!slug) continue;
    const list = grouped.get(slug) ?? [];
    list.push(post);
    grouped.set(slug, list);
  }

  const result: ResolvedSeries[] = [];
  for (const [slug, posts] of grouped.entries()) {
    posts.sort((a, b) => {
      const oa = a.data.seriesOrder ?? 999;
      const ob = b.data.seriesOrder ?? 999;
      if (oa !== ob) return oa - ob;
      return a.data.pubDatetime.getTime() - b.data.pubDatetime.getTime();
    });

    const latestDate = posts.reduce(
      (max, p) => (p.data.pubDatetime > max ? p.data.pubDatetime : max),
      posts[0].data.pubDatetime
    );

    const meta = SERIES_MAP.get(slug);
    if (!meta) continue;

    result.push({
      ...meta,
      posts,
      plannedCount: Math.max(posts.length, plannedCounts.get(slug) ?? posts.length),
      latestDate,
    });
  }

  result.sort((a, b) => b.latestDate.getTime() - a.latestDate.getTime());
  return result;
}
