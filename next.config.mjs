import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  outputFileTracingRoot: __dirname,
  experimental: {
    // Next's dev-mode rewrite proxy hard-kills any upstream request past 30s
    // with a bare "Internal Server Error" (confirmed by reproducing it: a
    // leadership-update query that legitimately takes 60-90s — multiple MCP
    // round-trips plus LLM reasoning — got cut off at exactly ~30s). This is
    // a known Next.js limitation (proxyTimeout defaults to 30000ms); raise
    // it well past our slowest real query. Dev-only setting — irrelevant on
    // Vercel, where /api/chat hits the Python function directly, not through
    // this rewrite at all.
    proxyTimeout: 120000,
  },
  async rewrites() {
    // Dev-only: `next dev` doesn't run the Python function, so proxy
    // /api/chat to a locally-running `uvicorn api.chat:app --port 8000`.
    // Must NOT apply in production — Vercel serves api/chat.py directly at
    // /api/chat there, and a hardcoded localhost destination would break it.
    if (process.env.NODE_ENV !== "development") return [];
    return [
      {
        source: "/api/chat",
        destination: "http://localhost:8000/api/chat",
      },
    ];
  },
};

export default nextConfig;
