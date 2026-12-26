import { getCollection, type CollectionEntry } from "astro:content";
import { postFilter } from "./postFilter";
import { SERIES_MAP, type SeriesMeta } from "@/data/series";

export type ResolvedSeries = SeriesMeta & {
  posts: CollectionEntry<"posts">[];
  latestDate: Date;
};

export async function getPublishedSeries(): Promise<ResolvedSeries[]> {
  const allPosts = (await getCollection("posts")).filter(postFilter);
  const grouped = new Map<string, CollectionEntry<"posts">[]>();

  for (const post of allPosts) {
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

    const meta = SERIES_MAP.get(slug) ?? {
      slug,
      title: slug,
      description: "",
      category: posts[0].data.categories?.[0] ?? "",
    };

    result.push({
      ...meta,
      posts,
      latestDate,
    });
  }

  result.sort((a, b) => b.latestDate.getTime() - a.latestDate.getTime());
  return result;
}
