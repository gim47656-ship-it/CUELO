import http from "node:http";
import https from "node:https";
import type { ScopeGuard } from "./scope";
import { hostOf } from "./scope";

export interface AuditResponse {
  url: URL;
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The body was longer than the read limit. */
  truncated: boolean;
}

export interface RequestOptions {
  headers?: Record<string, string>;
  maxBytes?: number;
  /** Refuse an untrusted certificate. Set whenever a sign-in header is sent. */
  requireTrustedTls?: boolean;
  /** Where `follow` goes for an in-scope redirect: the address to open instead, or null to stop there. */
  redirect?: (next: URL) => URL | null;
}

const TIMEOUT_MS = 10_000;
const MAX_REQUESTS = 400;

/** URL for logs: query values can carry tokens or personal data, so only their names stay. */
export function loggableUrl(url: URL): string {
  const names = [...new Set(url.searchParams.keys())];
  return `${url.origin}${url.pathname}${names.length ? `?${names.map((name) => `${name}=…`).join("&")}` : ""}`;
}

/** GET only, one request at a time, within the rate limit and the scope. Redirects are never followed here. */
export class AuditClient {
  requests = 0;
  private nextAt = 0;

  constructor(
    readonly guard: ScopeGuard,
    readonly signal: AbortSignal,
    private readonly record: (entry: Record<string, unknown>) => Promise<void>,
  ) {}

  /** Wait for the next slot of the rate limit. TLS probes take one too. */
  async slot(): Promise<void> {
    this.signal.throwIfAborted();
    if (this.requests >= MAX_REQUESTS) throw new Error(`요청 상한 ${MAX_REQUESTS}회에 도달했습니다.`);
    this.requests += 1;
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + 1000 / this.guard.scope.rate_limit_rps;
    if (at > now) await new Promise((resolve) => setTimeout(resolve, at - now));
    this.signal.throwIfAborted();
  }

  async get(url: URL, options: RequestOptions = {}): Promise<AuditResponse> {
    const address = await this.guard.address(url);
    await this.slot();
    const started = Date.now();
    const base = { at: new Date(started).toISOString(), method: "GET", url: loggableUrl(url), sentHeaders: Object.keys(options.headers ?? {}) };
    try {
      const response = await this.send(url, address, options);
      // The media type only: its parameters are free text a server can put anything in.
      const type = response.headers["content-type"]?.split(";", 1)[0].trim().slice(0, 80);
      await this.record({ ...base, status: response.status, type, bytes: response.body.length, ms: Date.now() - started });
      return response;
    } catch (error) {
      this.signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      await this.record({ ...base, error: message, ms: Date.now() - started });
      throw new Error(message);
    }
  }

  private send(url: URL, address: string, { headers, maxBytes = 256 * 1024, requireTrustedTls = false }: RequestOptions): Promise<AuditResponse> {
    return new Promise((resolve, reject) => {
      const host = hostOf(url);
      const secure = url.protocol === "https:";
      const deadline = AbortSignal.any([this.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      const request = (secure ? https : http).request({
        method: "GET",
        host: address,
        port: url.port || (secure ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        headers: { "User-Agent": "CUELO-Security-Audit/1", Accept: "*/*", "Accept-Encoding": "identity", ...headers, Host: url.host },
        agent: false,
        signal: deadline,
        ...(secure ? { servername: host, rejectUnauthorized: requireTrustedTls } : {}),
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = (truncated: boolean) => {
          if (settled) return;
          settled = true;
          resolve({ url, status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).subarray(0, maxBytes), truncated });
        };
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size > maxBytes) {
            finish(true);
            request.destroy();
          }
        });
        response.on("end", () => finish(false));
        response.on("error", (error) => { if (!settled) reject(error); });
      });
      request.on("error", (error) => reject(deadline.aborted && !this.signal.aborted ? new Error("응답 시간이 10초를 넘었습니다.") : error));
      request.end();
    });
  }

  /** Follow redirects while they stay in scope. `leftScope` names where an out-of-scope redirect pointed. */
  async follow(start: URL, options?: RequestOptions): Promise<{ response: AuditResponse; leftScope: string | null }> {
    let url = start;
    for (let hop = 0; ; hop += 1) {
      const response = await this.get(url, options);
      const location = response.headers.location;
      if (response.status < 300 || response.status >= 400 || !location) return { response, leftScope: null };
      const named = URL.canParse(location, url) ? new URL(location, url) : null;
      const next = named && this.guard.contains(named) ? options?.redirect ? options.redirect(named) : named : null;
      if (!next) return { response, leftScope: named?.origin ?? "알 수 없는 주소" };
      if (hop >= 4) throw new Error("리디렉션이 5번을 넘었습니다.");
      url = next;
    }
  }
}
