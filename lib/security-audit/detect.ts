import { readFile, readdir, readlink } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import path from "node:path";
import { classifyAddress, hostOf, parseTarget } from "./scope";
import { readRegularFile } from "./store";
import type { TargetCandidate } from "./types";

/**
 * Suggest what to audit so a first-time user does not have to look up an address: servers the project is running
 * on this computer, then public addresses its own files name. Nothing here starts an audit or proves ownership.
 */

const PROBE_MS = 2500;
const MAX_CANDIDATES = 8;
/** Hosts a `homepage` often names that are not the user's own site. */
const CODE_HOSTS = /(?:^|\.)(?:github\.com|gitlab\.com|bitbucket\.org|npmjs\.com|localhost)$/;
const URL_KEY = /^\s*(?:export\s+)?((?:NEXT_PUBLIC_|NUXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_)?(?:SITE|APP|BASE|PUBLIC|WEB)_?(?:URL|ORIGIN))\s*=\s*["']?([^"'\s#]+)/gm;

const ANY_V4 = "00000000";
const LOOPBACK_V4 = "0100007F";
const ANY_V6 = "0".repeat(32);
const LOOPBACK_V6 = "00000000000000000000000001000000";
const MAPPED_V4 = "0000000000000000FFFF0000";

/** The local address a `/proc/net/tcp` listener answers on, or null when only another interface does. */
export function listenerHost(hex: string): "localhost" | "[::1]" | null {
  const plain = hex.startsWith(MAPPED_V4) ? hex.slice(MAPPED_V4.length) : hex;
  if (plain === ANY_V4 || plain === LOOPBACK_V4 || plain === ANY_V6) return "localhost";
  return plain === LOOPBACK_V6 ? "[::1]" : null;
}

/** Listening sockets of processes whose working folder is inside the project. Linux only. */
async function projectListeners(cwd: string): Promise<Map<number, "localhost" | "[::1]">> {
  const inodes = new Set<string>();
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  await Promise.all(pids.map(async (pid) => {
    // Another user's process, or one that has just ended, cannot be read and is not the project's.
    const folder = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (folder !== cwd && !folder?.startsWith(`${cwd}${path.sep}`)) return;
    const descriptors = await readdir(`/proc/${pid}/fd`).catch(() => []);
    for (const link of await Promise.all(descriptors.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")))) {
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      if (inode) inodes.add(inode);
    }
  }));
  const ports = new Map<number, "localhost" | "[::1]">();
  if (!inodes.size) return ports;
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of (await readFile(table, "utf8").catch(() => "")).split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== "0A" || !inodes.has(fields[9])) continue;
      const [address, port] = fields[1].split(":");
      const host = listenerHost(address);
      const number = Number.parseInt(port, 16);
      if (host && ports.get(number) !== "localhost") ports.set(number, host);
    }
  }
  return ports;
}

/** Whether a web server answers there. Silence is not an answer: another kind of service may be listening. */
function answersHttp(url: string): Promise<{ html: boolean } | null> {
  return new Promise((resolve) => {
    const target = new URL(url);
    const request = (target.protocol === "https:" ? https : http).request(target, { method: "HEAD", agent: false, rejectUnauthorized: false, signal: AbortSignal.timeout(PROBE_MS) }, (response) => {
      response.resume();
      // A debugger port and a TLS port both answer plain HTTP with 400.
      resolve(response.statusCode === 400 ? null : { html: /html/i.test(response.headers["content-type"] ?? "") });
      request.destroy();
    });
    request.on("error", () => resolve(null));
    request.end();
  });
}

async function runningServers(cwd: string, manifest: Record<string, unknown>): Promise<TargetCandidate[]> {
  const ports = process.platform === "linux" ? await projectListeners(cwd) : new Map<number, "localhost" | "[::1]">();
  if (process.platform !== "linux") {
    // Without /proc the port in the dev script is the best guess, and only when something answers there.
    const scripts = (manifest.scripts ?? {}) as Record<string, unknown>;
    for (const name of ["dev", "start", "serve"]) {
      const port = typeof scripts[name] === "string" ? /(?:--port[= ]|-p |PORT=)(\d{2,5})\b/.exec(scripts[name])?.[1] : undefined;
      if (port && Number(port) < 65536) ports.set(Number(port), "localhost");
    }
  }
  const found = await Promise.all([...ports].map(async ([port, host]) => {
    const urls = ["http", "https"].map((scheme) => `${scheme}://${host}:${port}`);
    const answers = await Promise.all(urls.map(answersHttp));
    const index = answers.findIndex((answer) => answer !== null);
    return index < 0 ? null : { url: urls[index], port, html: answers[index]!.html };
  }));
  return found.filter((server) => server !== null)
    .sort((a, b) => Number(b.html) - Number(a.html) || a.port - b.port)
    .map(({ url, port }) => ({ url, kind: "local", source: "dev_server", label: `지금 실행 중인 개발 서버 (포트 ${port})` }));
}

/** A public site's address without its query, or null when it is not one worth suggesting. */
function publicUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return null;
  let url: URL;
  try {
    url = parseTarget(value);
  } catch {
    return null;
  }
  const host = hostOf(url);
  if (CODE_HOSTS.test(host) || /(?:^|\.)(?:example|test|invalid|local|example\.(?:com|org|net))$/.test(host) || (!isIP(host) && !host.includes("."))) return null;
  if (isIP(host) && classifyAddress(host) !== "public") return null;
  return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
}

export async function detectTargets(cwd: string): Promise<TargetCandidate[]> {
  // A missing, linked or unreadable file only means one suggestion fewer.
  const read = (file: string) => readRegularFile(path.join(cwd, file)).catch(() => null);
  let manifest: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await read("package.json") ?? "{}");
    if (parsed !== null && typeof parsed === "object") manifest = parsed as Record<string, unknown>;
  } catch {
    // An unfinished package.json names nothing.
  }
  const found = await runningServers(cwd, manifest);
  const add = (value: unknown, source: TargetCandidate["source"], label: string) => {
    const url = publicUrl(value);
    if (url) found.push({ url, kind: "public", source, label });
  };
  for (const file of [".env.production", ".env", ".env.local"]) {
    for (const [, key, value] of (await read(file))?.matchAll(URL_KEY) ?? []) add(value, "env", `${file}의 ${key}`);
  }
  for (const file of ["CNAME", "public/CNAME", "static/CNAME", "docs/CNAME"]) {
    const domain = (await read(file))?.trim();
    if (domain && !/\s/.test(domain)) add(`https://${domain}`, "cname", `${file}에 적힌 도메인`);
  }
  add(manifest.homepage, "package_json", "package.json에 적힌 홈페이지");
  return [...new Map(found.map((candidate) => [candidate.url, candidate] as const).reverse()).values()].reverse().slice(0, MAX_CANDIDATES);
}
