import type { NextConfig } from "next";

const apiOrigin =
  process.env.API_INTERNAL_URL ||
  process.env.BACKEND_API_URL ||
  "http://127.0.0.1:8080";

const nextConfig: NextConfig = {
  output: "standalone",
  async rewrites() {
    return [
      { source: "/favicon.ico", destination: "/wallet.svg" },
      {
        source: "/api/:path*",
        destination: `${apiOrigin}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
