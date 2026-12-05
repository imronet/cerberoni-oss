import type { NextConfig } from "next";

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https://*.supabase.co https://image.tmdb.org https://artworks.thetvdb.com https://*.mzstatic.com https://coverartarchive.org https://*.archive.org",
  "media-src 'self' https://audio-ssl.itunes.apple.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const config: NextConfig = {
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Content-Security-Policy", value: CSP },
        ],
      },
      { source: "/api/chat", headers: [{ key: "Cache-Control", value: "private, no-store" }] },
      { source: "/api/treasury/:path*", headers: [{ key: "Cache-Control", value: "private, no-store" }] },
    ];
  },
  // Optional legacy-host redirect to the canonical login origin.
  async redirects() {
    const apexDomain = process.env.APEX_DOMAIN?.trim();
    const canonicalDomain = process.env.CANONICAL_DOMAIN?.trim();
    const rules = [];
    if (apexDomain && canonicalDomain) {
      const escapedHost = apexDomain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      rules.push({
        source: "/:path*",
        has: [{ type: "host" as const, value: escapedHost }],
        destination: `https://${canonicalDomain}/:path*`,
        permanent: false,
      });
    }
    rules.push({
      source: "/administracion",
      destination: "/ajustes/administracion",
      permanent: false,
    });
    return rules;
  },
};

export default config;
