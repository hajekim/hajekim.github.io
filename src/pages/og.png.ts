import type { APIRoute } from "astro";
import satori from "satori";
import sharp from "sharp";
import { getOgFonts } from "@/utils/ogFonts";
import config from "@/config";

export const GET: APIRoute = async () => {
  const fonts = await getOgFonts();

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
                padding: "52px 56px 40px",
              },
              children: [
                {
                  type: "div",
                  props: {
                    style: {
                      display: "flex",
                      flexDirection: "column",
                      gap: "20px",
                    },
                    children: [
                      {
                        type: "div",
                        props: {
                          style: {
                            fontSize: 76,
                            fontWeight: 700,
                            color: "#e5e1d8",
                            lineHeight: 1.1,
                          },
                          children: config.site.title,
                        },
                      },
                      {
                        type: "div",
                        props: {
                          style: {
                            fontSize: 28,
                            color: "#a8a08e",
                            fontWeight: 400,
                          },
                          children: "Customer Engineer, Google Cloud Korea",
                        },
                      },
                      {
                        type: "div",
                        props: {
                          style: {
                            fontSize: 32,
                            color: "#d4cec2",
                            lineHeight: 1.45,
                            wordBreak: "keep-all",
                            marginTop: "8px",
                          },
                          children: config.site.description,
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
                      fontSize: 24,
                    },
                    children: [
                      {
                        type: "div",
                        props: {
                          style: {
                            color: "#9bb5a2",
                            fontWeight: 700,
                          },
                          children: "Google Cloud · Gemini · BigQuery · Vertex AI",
                        },
                      },
                      {
                        type: "div",
                        props: {
                          style: {
                            color: "#cfc3a8",
                            fontWeight: 700,
                          },
                          children: new URL(config.site.url).hostname,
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
