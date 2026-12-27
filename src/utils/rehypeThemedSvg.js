import fs from "node:fs";
import path from "node:path";

/**
 * Rehype plugin that pairs local SVG `<img>` elements with a sibling dark-theme
 * `<img>` whenever a matching `*.dark.svg` asset exists under `public/`.
 *
 * Emits two sibling `<img>` elements directly inside the parent node so existing
 * `p:has(> img)` layout rules and article image lightboxes continue working
 * seamlessly across both `[data-theme="light"]` and `[data-theme="dark"]`.
 */
export const rehypeThemedSvg = () => tree => {
  const publicDir = path.join(process.cwd(), "public");

  const transform = node => {
    if (!Array.isArray(node.children)) return;

    const nextChildren = [];
    for (const child of node.children) {
      if (child.type === "element" && child.tagName === "img") {
        const src = child.properties?.src;
        if (
          typeof src === "string" &&
          src.startsWith("/") &&
          !src.startsWith("//") &&
          src.endsWith(".svg") &&
          !src.endsWith(".dark.svg")
        ) {
          const darkSrc = `${src.slice(0, -4)}.dark.svg`;
          let decodedRelPath = darkSrc.slice(1);
          try {
            decodedRelPath = decodeURIComponent(decodedRelPath);
          } catch {
            // Keep raw relative path if percent-encoding is malformed.
          }
          const darkDiskPath = path.join(publicDir, decodedRelPath);
          if (fs.existsSync(darkDiskPath)) {
            const baseClass = Array.isArray(child.properties.className)
              ? child.properties.className
              : typeof child.properties.className === "string"
                ? [child.properties.className]
                : [];
            const loading = child.properties.loading ?? "lazy";
            const decoding = child.properties.decoding ?? "async";
            const { id: _id, ...darkBaseProps } = child.properties;

            const lightImg = {
              ...child,
              properties: {
                ...child.properties,
                loading,
                decoding,
                className: [...baseClass, "themed-svg-light"],
              },
            };

            const darkImg = {
              ...child,
              properties: {
                ...darkBaseProps,
                src: darkSrc,
                loading,
                decoding,
                dataPagefindIgnore: "",
                className: [...baseClass, "themed-svg-dark"],
              },
            };

            nextChildren.push(lightImg, darkImg);
            continue;
          }
        }
      }

      transform(child);
      nextChildren.push(child);
    }

    node.children = nextChildren;
  };

  transform(tree);
};
