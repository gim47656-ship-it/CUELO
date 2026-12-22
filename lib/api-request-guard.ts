import { NextResponse } from "next/server";
import { knownClientToken, resolveWebAuthPolicy, type WebAuthStoreOptions } from "../bin/web-auth-store.js";
import { isApiRequestAllowed, isApiRequestHostAllowed } from "./request-security";
import { authorizeWebRequest } from "./web-auth";

/**
 * The host, cross-site, and password checks every page and API request passes. `proxy.ts` runs
 * them for its matcher; a route the matcher skips (the streaming attachment upload, whose body
 * the proxy would otherwise buffer) runs them itself before touching the body.
 */

/**
 * The password-recovery surface, and the only thing that answers without
 * credentials. It cannot hand out access on its own: the recovery code it mints
 * is printed on the server's console, never returned over HTTP.
 */
const RECOVERY_PAGE = "/recover";
const RECOVERY_API = "/api/web-access/recovery";

/**
 * Marks a browser that has signed in, so strangers' wrong guesses cannot lock it out (the failed-guess
 * budget in `bin/web-auth-store.js`). The password is still checked on every request.
 */
const KNOWN_CLIENT_COOKIE = "cuelo-known-client";
const KNOWN_CLIENT_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

function knownClientSetCookie(token: string): string {
  return `${KNOWN_CLIENT_COOKIE}=${token}; Path=/; Max-Age=${KNOWN_CLIENT_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax`;
}

/** Marks the browser that has just set the password: its earlier mark, if any, stopped matching with the old one. */
export async function markKnownClient(response: NextResponse): Promise<NextResponse> {
  const token = knownClientToken(await resolveWebAuthPolicy());
  if (token) response.headers.append("Set-Cookie", knownClientSetCookie(token));
  return response;
}

function readKnownClientCookie(request: Request): string | undefined {
  const prefix = `${KNOWN_CLIENT_COOKIE}=`;
  return request.headers.get("cookie")?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

const AUTHENTICATE_HEADERS = {
  "Cache-Control": "no-store",
  "WWW-Authenticate": 'Basic realm="cuelo", charset="UTF-8"',
};

function unauthorizedPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>CUELO · authentication required</title>
<style>
  :root { color-scheme: dark light; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #14161a; color: #e6e8ea;
         font: 15px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.1rem; margin: 0 0 1rem; }
  p { margin: 0 0 0.85rem; color: #a8adb4; }
  code { color: #e6e8ea; }
  a { color: #7aa2f7; }
</style>
</head>
<body>
<main>
  <h1>Authentication required</h1>
  <p>CUELO is locked. Reload the page and sign in with the username <code>omp</code> and your password.</p>
  <p>Forgot it? <a href="${RECOVERY_PAGE}">Recover access</a> — you will need to read a one-time code off the console
     of the machine running CUELO.</p>
</main>
</body>
</html>
`;
}

/** The response that refuses `request`, or null when it may proceed to `pathname`'s handler. */
export async function rejectUnauthorizedRequest(
  request: Request,
  pathname: string,
  authOptions?: WebAuthStoreOptions,
): Promise<NextResponse | null> {
  return (await guardRequest(request, pathname, authOptions)).rejection;
}

/** `rejectUnauthorizedRequest`, plus the `Set-Cookie` value that marks a browser on its first signed-in page load. */
export async function guardRequest(
  request: Request,
  pathname: string,
  authOptions?: WebAuthStoreOptions,
): Promise<{ rejection: NextResponse | null; setCookie?: string }> {
  const presented = readKnownClientCookie(request);
  const { rejection, issuedToken } = await checkRequest(request, pathname, { ...authOptions, knownClientToken: presented });
  return pathname === "/" && issuedToken && issuedToken !== presented
    ? { rejection, setCookie: knownClientSetCookie(issuedToken) }
    : { rejection };
}

async function checkRequest(
  request: Request,
  pathname: string,
  authOptions: WebAuthStoreOptions,
): Promise<{ rejection: NextResponse | null; issuedToken?: string }> {
  const isApiRequest = pathname === "/api" || pathname.startsWith("/api/");
  const isTrustedRequest = isApiRequest
    ? isApiRequestAllowed(request)
    : isApiRequestHostAllowed(request);

  if (!isTrustedRequest) {
    if (!isApiRequest) {
      return { rejection: new NextResponse("Untrusted request", { status: 403 }) };
    }
    return { rejection: NextResponse.json({ error: "Untrusted API request" }, { status: 403 }) };
  }

  // Recovery stays reachable while locked out — that is the whole point of it —
  // but only after the host and cross-site checks above have run.
  if (pathname === RECOVERY_PAGE || pathname === RECOVERY_API) return { rejection: null };

  const decision = await authorizeWebRequest(request.headers.get("authorization"), authOptions);

  if (decision.result === "unavailable") {
    const message = "Password access is enabled but the CUELO credential file could not be read."
      + " Run `cuelo --reset-password` on the server to set a new password.";
    const rejection = isApiRequest
      ? NextResponse.json({ error: message }, { status: 503, headers: { "Cache-Control": "no-store" } })
      : new NextResponse(message, { status: 503, headers: { "Cache-Control": "no-store" } });
    return { rejection };
  }

  if (decision.result === "throttled") {
    // No WWW-Authenticate: a browser would re-prompt and spend another guess.
    const message = "Too many wrong passwords. Wait a moment and try again.";
    const headers = { "Cache-Control": "no-store", "Retry-After": String(Math.ceil(decision.retryAfterMs / 1000)) };
    const rejection = isApiRequest
      ? NextResponse.json({ error: message }, { status: 429, headers })
      : new NextResponse(message, { status: 429, headers });
    return { rejection };
  }

  if (decision.result === "unauthorized") {
    const rejection = isApiRequest
      ? NextResponse.json(
        { error: "Authentication required", recoveryPath: RECOVERY_PAGE },
        { status: 401, headers: AUTHENTICATE_HEADERS },
      )
      : new NextResponse(unauthorizedPage(), {
        status: 401,
        headers: { ...AUTHENTICATE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
      });
    return { rejection };
  }

  return { rejection: null, issuedToken: decision.knownClientToken };
}
