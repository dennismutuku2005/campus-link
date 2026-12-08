import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async rewrites() {
    const backendUrl = process.env.BACKEND_URL || "http://localhost:8080";
    return [
      { source: "/health", destination: `${backendUrl}/health` },
      { source: "/auth/:path*", destination: `${backendUrl}/auth/:path*` },
      { source: "/api/:path*", destination: `${backendUrl}/api/:path*` }
    ];
  }
};

export default nextConfig;
