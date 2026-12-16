import type { NextConfig } from "next";
import { BASE_PATH } from "./src/lib/config";

const nextConfig: NextConfig = {
  basePath: BASE_PATH || undefined,
  skipTrailingSlashRedirect: true,
  // Spotify only accepts loopback IPs (not "localhost") as a local OAuth
  // redirect, so local dev runs on 127.0.0.1, which Next blocks by default.
  allowedDevOrigins: ["127.0.0.1"],
  async redirects() {
    if (!BASE_PATH) return [];
    return [
      {
        source: "/",
        destination: BASE_PATH,
        permanent: false,
        basePath: false,
      },
    ];
  },
};

export default nextConfig;
