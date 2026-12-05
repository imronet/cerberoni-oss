import type { MetadataRoute } from "next";
import { BRAND } from "@/lib/branding";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: BRAND.name,
    short_name: BRAND.name,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#000000",
    theme_color: "#000000",
    icons: [
      { src: "/cerberoni-192.png", sizes: "192x192", type: "image/png" },
      { src: "/cerberoni-512.png", sizes: "512x512", type: "image/png" },
    ],
  };
}
