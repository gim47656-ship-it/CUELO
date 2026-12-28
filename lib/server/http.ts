import { join } from "node:path";
import { NextRequest } from "next/server";
import { Server } from "../../native/server/engine";
import manifest from "../../app/manifest";
import { guardRequest } from "../api-request-guard";
import { services } from "./services";

type Params = Record<string, string | string[]>;
type Handler = (request: NextRequest, context: { params: Promise<Params> }) => Promise<Response> | Response;
type Route = { path: string; methods: string[]; load: () => Promise<Record<string, Handler>> };
type Asset = { file: string; mime: string; tag: string; gzip?: string; brotli?: string };
const PROXY_LIMIT = 101 * 1024 * 1024;

// Keep the streamed upload independent of the general API limit. The upload
// handler enforces the operator's per-file setting as it writes each part.
function apiRequest(req: Request, path: string): NextRequest | Response {
  // Passing Bun's incoming Request itself to the Request constructor tees
  // its stream. Cancellation on the handler's half would then wait forever
  // for the unread original, including when rejecting an unauthenticated upload.
  const length = req.headers.get("content-length");
  const limited = path !== "/api/attachments";
  if (limited && length !== null && Number(length) > PROXY_LIMIT) return new Response(null, { status: 413 });
  let body = req.body;
  if (limited && body && length === null) {
    let received = 0;
    body = body.pipeThrough(new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(bytes, ctrl) {
        received += bytes.byteLength;
        if (received > PROXY_LIMIT) throw new RangeError("Request body too large");
        ctrl.enqueue(bytes);
      },
    }));
  }
  return new NextRequest(req.url, { method: req.method, headers: req.headers, body, signal: req.signal });
}

// Asset names and filenames are generated from the build, never assembled
// from a network path. In particular .next/server and source maps are private.
export class Transport {
  private listener?: Bun.Server<undefined>;
  readonly runtime = new Server(this);
  constructor(private readonly routes: Route[], private readonly assets: Record<string, Asset>) {
    for (const [i, route] of routes.entries()) this.runtime.mount(i, route.path, route.methods);
  }

  listen(port: number) {
    this.listener = Bun.serve({
      hostname: process.env.CUELO_HOSTNAME || "127.0.0.1", port, development: false,
      maxRequestBodySize: Number.MAX_SAFE_INTEGER, idleTimeout: 120,
      fetch: req => this.runtime.respond(req),
      error(error) {
        console.error("[server] transport failed", error);
        return new Response(null, { status: 500, headers: { "Cache-Control": "no-store" } });
      },
    });
  }
  async drain() { await this.listener?.stop(false); }
  authorize(req: Request, path: string) { return guardRequest(req, path); }
  async invoke(index: number, method: string, req: Request, params: Params) {
    const route = this.routes[index];
    const request = apiRequest(req, route.path);
    if (request instanceof Response) return request;
    // SSE, speech, manual compaction and tool operations may be silent for
    // longer than the socket idle interval. The request signal owns aborts.
    this.listener?.timeout(req, 0);
    const handler = (await route.load())[method];
    return handler(request, { params: Promise.resolve(params) });
  }
  head(response: Response) {
    void response.body?.cancel().catch(error => console.error("[server] HEAD cleanup failed", error));
    return new Response(null, { status: response.status, headers: response.headers });
  }
  manifest() {
    return Response.json(manifest(), { headers: {
      "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=0, must-revalidate",
    } });
  }
  asset(key: string) { return Object.hasOwn(this.assets, key) ? this.assets[key] : undefined; }
  file(asset: Asset, coding: 0 | 1 | 2, status: number) {
    const name = coding === 2 ? asset.brotli : coding === 1 ? asset.gzip : asset.file;
    if (!name) throw new Error("Missing asset representation");
    return new Response(Bun.file(join(process.cwd(), name)), { status });
  }
}

export async function run(routes: Route[], assets: Record<string, Asset>) {
  const { runtime } = new Transport(routes, assets);
  const stop = () => {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    void runtime.stop().then(() => process.exit(0), error => {
      console.error("[server] drain failed", error);
      process.exit(1);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  await runtime.start(services, Number(process.env.PORT));
  console.log(`CUELO Ready at http://${process.env.CUELO_HOSTNAME}:${process.env.PORT}`);
  void import("../live-device-options").then(({ warmDeviceOptions }) => warmDeviceOptions(),
    error => console.warn("[live-devices] warm-up failed", error));
}
