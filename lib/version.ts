// Single source of truth for CERBERONI SemVer 2.0.0 release versions.
// Frontend tracks the Next.js / Card Engine / API plane (synchronized with package.json).
// Backend tracks the Supabase SQL control plane and The Beast workers contract.
// Zero runtime relative imports so Node --experimental-strip-types tests can import directly.

export const VERSIONS = {
  frontend: "2.21.0",
  backend: "1.17.0",
} as const;

export const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const VERSION_STAMP = `FE v${VERSIONS.frontend} · BE v${VERSIONS.backend}` as const;
