import type { NextConfig } from "next";
import { readFileSync } from "fs";
import { join } from "path";

const { version } = JSON.parse(readFileSync(join(__dirname, "package.json"), "utf8")) as { version: string };
let ompVersion = "unknown";
try {
  const ompPkgPath = join(__dirname, "node_modules/@oh-my-pi/pi-coding-agent/package.json");
  ompVersion = (JSON.parse(readFileSync(ompPkgPath, "utf8")) as { version: string }).version;
} catch { /* package not found, use default */ }

/**
 * The omp SDK is published as TypeScript sources and imports `bun:` builtins,
 * so webpack must never try to parse it: every `@oh-my-pi/*` request stays a
 * runtime import that Bun resolves itself.
 *
 * `serverExternalPackages` alone is not enough — it leaves the SDK's own
 * transitive entry points (`@oh-my-pi/pi-ai`, `@oh-my-pi/pi-catalog/...`)
 * inside the bundle — so the rule below is applied unconditionally to the
 * whole scope.
 */
const OMP_SDK_REQUEST = /^@oh-my-pi\//;
const UNPDF_REQUEST = /^unpdf(?:\/.*)?$/;
/**
 * `bun:sqlite` is a Bun builtin with no npm package behind it. The server runs
 * on Bun, so the import resolves at runtime, but webpack must be told to leave
 * it alone or the server build fails to resolve the module.
 */
const BUN_BUILTIN_REQUEST = /^bun:/;

const nextConfig: NextConfig = {
  // Isolated web verification builds can redirect output away from the dev
  // `.next/` directory without changing the production default.
  distDir: process.env.CUELO_DIST_DIR || ".next",
  // Keep Windows output tracing inside the pinned source tree. Without this,
  // junctions under the user profile (for example "My Documents") can be
  // traversed and fail the build with EPERM.
  outputFileTracingRoot: __dirname,
  // Dated private audit artifacts are not runtime inputs (keep the live upkeep ledger).
  outputFileTracingExcludes: {
    "/api/**": ["./doc/history/20??/**"],
  },
  serverExternalPackages: [
    "unpdf",
    "ffmpeg-static",
    "@oh-my-pi/pi-coding-agent",
    "@oh-my-pi/pi-agent-core",
    "@oh-my-pi/pi-ai",
    "@oh-my-pi/pi-catalog",
    "@oh-my-pi/pi-tui",
    "@oh-my-pi/pi-utils",
  ],
  webpack: (config, { isServer, nextRuntime }) => {
    if (!isServer || nextRuntime === "edge") return config;
    const externals = Array.isArray(config.externals) ? config.externals : [config.externals].filter(Boolean);
    config.externals = [
      ({ request }: { request?: string }, callback: (error?: unknown, result?: string) => void) => {
        // `import`, not `commonjs`: the SDK's package exports declare only an
        // `import` condition, so a `require()` of it cannot resolve at all.
        if (request && OMP_SDK_REQUEST.test(request)) return callback(undefined, `import ${request}`);
        if (request && UNPDF_REQUEST.test(request)) return callback(undefined, `import ${request}`);
        if (request && BUN_BUILTIN_REQUEST.test(request)) return callback(undefined, `import ${request}`);
        return callback();
      },
      ...externals,
    ];
    return config;
  },
  // Allow the dev server to be reached over the loopback interface (the
  // browser tab connects to http://127.0.0.1:30141) and from LAN devices.
  allowedDevOrigins: ["127.0.0.1", "192.168.*.*"],
  experimental: {
    // `proxy.ts` matches every `/api/*` request, and Next hands a route only the
    // first `proxyClientMaxBodySize` bytes of a body that passed through the proxy
    // (default 10MB). `/api/files` accepts 100MB per upload and `/api/attachments`
    // 25MB per file, so the proxy must let a full upload through.
    proxyClientMaxBodySize: 101 * 1024 * 1024,
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        source: "/",
        headers: [
          { key: "Cache-Control", value: "private, no-cache, max-age=0, must-revalidate" },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
    ];
  },
  // 음성·스티커는 npm 패키지에 없다(docs/asset-pack.md). `public/`에 파일이 있으면(소스 체크아웃·Docker)
  // Next가 먼저 답하고, 없을 때만 설치된 에셋팩을 읽는 라우트로 넘어간다.
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [],
      fallback: [
        { source: "/audio/:path*", destination: "/api/asset-pack/audio/:path*" },
        { source: "/stickers/:path*", destination: "/api/asset-pack/stickers/:path*" },
      ],
    };
  },
  env: {
    NEXT_PUBLIC_APP_VERSION: version,
    NEXT_PUBLIC_OMP_VERSION: ompVersion,
  },
};

export default nextConfig;
