import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import satori from "satori";
import sharp from "sharp";
import { getOgFonts } from "@/utils/ogFonts";
import { getPostSlug } from "@/utils/getPostPaths";
import { postFilter } from "@/utils/postFilter";
import { SERIES_MAP } from "@/data/series";
import config from "@/config";

export async function getStaticPaths() {
  if (!config.features.dynamicOgImage) {
    return [];
  }

  const posts = await getCollection("posts").then(p =>
    p.filter(post => postFilter(post) && !post.data.ogImage)
  );

  return posts.map(post => ({
    params: { slug: getPostSlug(post.id, post.filePath) },
    props: post,
  }));
}

export const GET: APIRoute = async ({ props }) => {
  if (!config.features.dynamicOgImage) {
    return new Response(null, { status: 404, statusText: "Not found" });
  }

  const fonts = await getOgFonts();
  const title: string = props.data.title;
  const seriesMeta = props.data.series
    ? SERIES_MAP.get(props.data.series)
    : undefined;
  const epNum =
    props.data.seriesOrder !== undefined
      ? String(props.data.seriesOrder).padStart(2, "0")
      : null;

  const titleFontSize = title.length > 42 ? 48 : title.length > 28 ? 54 : 62;

  const svg = await satori(
    {
      key: null,
      type: "div",
      props: {
        style: {
          background: "#131613",
          width: "1200px",
          height: "630px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "40px",
          boxSizing: "border-box",
          fontFamily: "Pretendard",
        },
        children: [
          {
            type: "div",
            props: {
              style: {
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                width: "1120px",
                height: "550px",
                boxSizing: "border-box",
                background: "#1d211c",
                border: "2px solid #343c32",
                borderTop: "6px solid #6a8472",
                borderRadius: "18px",
                padding: "48px 54px 40px",
              },
              children: [
                {
                  type: "div",
                  props: {
                    style: {
                      display: "flex",
                      flexDirection: "column",
                      gap: "18px",
                    },
                    children: [
                      seriesMeta
                        ? {
                            type: "div",
                            props: {
                              style: {
                                display: "flex",
                                alignItems: "center",
                                gap: "10px",
                                fontSize: 22,
                                color: "#9bb5a2",
                                fontWeight: 700,
                              },
                              children: epNum
                                ? `EP.${epNum}  /  ${seriesMeta.title}`
                                : seriesMeta.title,
                            },
                          }
                        : {
                            type: "div",
                            props: {
                              style: {
                                display: "flex",
                                fontSize: 22,
                                color: "#9bb5a2",
                                fontWeight: 700,
                              },
                              children: "Engineering Note",
                            },
                          },
                      {
                        type: "div",
                        props: {
                          style: {
                            fontSize: titleFontSize,
                            fontWeight: 700,
                            color: "#e5e1d8",
                            lineHeight: 1.32,
                            wordBreak: "keep-all",
                            overflow: "hidden",
                            maxHeight: "340px",
                          },
                          children: title,
                        },
                      },
                    ],
                  },
                },
                {
                  type: "div",
                  props: {
                    style: {
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      width: "100%",
                      borderTop: "1px solid #2c332b",
                      paddingTop: "24px",
                      fontSize: 26,
                    },
                    children: [
                      {
                        type: "div",
                        props: {
                          style: {
                            display: "flex",
                            alignItems: "center",
                            gap: "8px",
                            color: "#a8a08e",
                          },
                          children: [
                            "by",
                            {
                              type: "span",
                              props: {
                                style: {
                                  color: "#cfc3a8",
                                  fontWeight: 700,
                                },
                                children: props.data.author,
                              },
                            },
                          ],
                        },
                      },
                      {
                        type: "div",
                        props: {
                          style: {
                            color: "#cfc3a8",
                            fontWeight: 700,
                          },
                          children: config.site.title,
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      },
    },
    {
      width: 1200,
      height: 630,
      embedFont: true,
      fonts,
    }
  );

  const pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();

  return new Response(new Uint8Array(pngBuffer), {
    headers: { "Content-Type": "image/png" },
  });
};
