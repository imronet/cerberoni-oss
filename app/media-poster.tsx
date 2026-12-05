"use client";

import { Film } from "lucide-react";
import { useState } from "react";

export default function MediaPoster({ path, remote }: { path?: string | null; remote?: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  // Only the approved image hosts and path shapes can become a browser request.
  let source: string | undefined;
  if (typeof path === "string" && /^\/[a-z\d_-]+\.(jpe?g|png|webp)$/i.test(path)) source = `https://image.tmdb.org/t/p/w342${path}`;
  else if (typeof remote === "string" && /^https:\/\/(?:image\.tmdb\.org\/t\/p\/(?:original|w\d+)|artworks\.thetvdb\.com\/banners(?:\/[a-z\d_-]+)*)\/[a-z\d_-]+\.(?:jpe?g|png|webp)$/i.test(remote)) source = remote.replace(/^(https:\/\/image\.tmdb\.org\/t\/p\/)(?:original|w\d+)\//, "$1w342/");
  return <span className="media-poster" aria-hidden="true">
    {source && failed !== source ? <img src={source} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(source)} /> : <Film size={21} />}
  </span>;
}
