import fs from "node:fs/promises";
import path from "node:path";
import type { SatoriOptions } from "satori";

let cachedFonts: Promise<SatoriOptions["fonts"]> | null = null;

export function getOgFonts(): Promise<SatoriOptions["fonts"]> {
  if (!cachedFonts) {
    const fontsDir = path.join(process.cwd(), "src/assets/fonts");
    cachedFonts = Promise.all([
      fs.readFile(path.join(fontsDir, "Pretendard-Regular.subset.woff")),
      fs.readFile(path.join(fontsDir, "Pretendard-Bold.subset.woff")),
    ]).then(([regular, bold]) => [
      {
        name: "Pretendard",
        data: regular,
        weight: 400,
        style: "normal",
      },
      {
        name: "Pretendard",
        data: bold,
        weight: 700,
        style: "normal",
      },
    ]);
  }
  return cachedFonts;
}
