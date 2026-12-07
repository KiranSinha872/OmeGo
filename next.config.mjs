/** @type {import('next').NextConfig} */
const nextConfig = {
  allowedDevOrigins: ["localhost", "127.0.0.1"],
  env: {
    NEXT_PUBLIC_OMEGO_VERCEL: process.env.VERCEL === "1" ? "1" : "0"
  },
  reactStrictMode: true,
  serverExternalPackages: ["pg", "socket.io"]
};

export default nextConfig;
