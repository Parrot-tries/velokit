import type { NextConfig } from "next";

/**
 * SharedArrayBuffer requires a cross-origin isolated document. Isolation is opt-in
 * through VELOKIT_ENABLE_SAB=1 because COEP blocks cross-origin embeds unless they
 * explicitly opt in. Without the flag the audio engine uses its MessageChannel
 * fallback automatically.
 */
const sabEnabled = process.env.VELOKIT_ENABLE_SAB === "1";

const baseHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  {
    key: "Permissions-Policy",
    value: "microphone=(), camera=(), geolocation=(), midi=(self)",
  },
];

const isolationHeaders = [
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Embedder-Policy", value: "require-corp" },
  { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The Electron shell in apps/desktop ships the traced standalone server.
  output: "standalone",
  transpilePackages: ["@velokit/chart-schema"],
  async headers() {
    return [
      {
        source: "/:path*",
        headers: sabEnabled ? [...baseHeaders, ...isolationHeaders] : baseHeaders,
      },
      {
        source: "/worklets/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, must-revalidate" }],
      },
      {
        source: "/wasm/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        source: "/ort/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
      {
        source: "/models/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
    ];
  },
};

export default nextConfig;
