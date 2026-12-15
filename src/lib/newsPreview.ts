import type { SyntheticEvent } from "react";

// Keep originals for the article, downloads, animated GIFs and external hosts.
const bucket = "https://api.3stripemotorsport.cc/storage/v1/object/public/news-images/";
export function newsPreview(src: string, sizes: string) {
  if (!src.startsWith(bucket) || !/\.(?:png|jpe?g|webp)$/i.test(src)) return { src };
  const render = src.replace("/object/", "/render/image/");
  return {
    src,
    sizes,
    srcSet: [400, 800, 1200, 1600].map(width => `${render}?width=${width}&quality=83 ${width}w`).join(", "),
    onError: ({ currentTarget: image }: SyntheticEvent<HTMLImageElement>) => {
      if (!image.hasAttribute("srcset")) return;
      image.removeAttribute("srcset");
      image.removeAttribute("sizes");
    },
  };
}
