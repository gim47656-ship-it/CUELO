#!/usr/bin/env node
"use strict";

const {
  getMissingBunMessage,
  getUnsupportedBunVersionMessage,
  getUnsupportedNodeVersionMessage,
  isBunVersionSupported,
  isNodeVersionSupported,
  resolveBunPath,
  withLoopbackNoProxy,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require("./runtime");

if (process.versions.bun && !isBunVersionSupported(process.versions.bun)) {
  console.error(getUnsupportedBunVersionMessage(process.versions.bun));
  process.exit(1);
}

if (!process.versions.bun && !isNodeVersionSupported(process.versions.node)) {
  console.error(getUnsupportedNodeVersionMessage(process.versions.node));
  process.exit(1);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { spawn, spawnSync } = require("child_process");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseLaunchOptions } = require("./cuelo-options");
const {
  getWebAuthStatus,
  resolveWebAuthFile,
  setWebPassword,
  setWebPasswordEnabled,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require("./web-auth-store");
const {
  PromptAbortedError,
  isInteractive,
  readNewPassword,
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require("./password-prompt");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`CUELO — open-source AI coding agent workspace and harness for omp (oh-my-pi)

Usage: cuelo [options]
       cuelo setup [--home <dir>] [--model <provider/model>] [--role <name>=<provider/model[:effort]>]
       cuelo start [--home <dir>] [--port-base <n>] [--hostname <address>]
       cuelo health [--port-base <n>]
       cuelo harness-diff [--home <dir>] [--json]
       cuelo harness-update [--home <dir>] [--dry-run] [--json]

Options:
  -p, --port <port>         Server port (default: 30141)
  -H, --hostname <host>     Listen address (default: 127.0.0.1)
      --no-open             Do not open a browser
      --authenticated       Enable password access
      --reset-password      Replace the stored web password
  -h, --help                Show this help

Requires Bun >=1.4.4 to run the server. Node >=22.19.0 may launch the CLI.
If install scripts did not run, use \"npm run prepare:runtime\" from the installed package before starting.`);
  process.exit(0);
}

// 설치·서비스 묶음 명령은 공개 install.mjs가 소유한다. 인자·신호·종료 코드를 전달한다.
if (["setup", "start", "health", "harness-diff", "harness-update"].includes(process.argv[2])) {
  const child = spawn(process.execPath, [path.join(__dirname, "..", "install.mjs"), ...process.argv.slice(2)], {
    cwd: path.join(__dirname, ".."),
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(`CUELO installer failed: ${error.message}`);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  });
  return;
}

const pkgDir = path.join(__dirname, "..");
const distDir = path.resolve(pkgDir, process.env.CUELO_DIST_DIR || ".next");
const serverBin = path.join(distDir, "cuelo", "serve.js");

const { port, hostname, openBrowser, authenticated, resetPassword } = parseLaunchOptions();
const loopbackHostnames = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
// The CLI and the application must resolve the same credential file.
const webAuthFile = resolveWebAuthFile();

if (!fs.existsSync(serverBin)) {
  console.error("Build artifacts not found. Please report this issue.");
  process.exit(1);
}

// An installed tarball must already have its verified SDK and production build.
const sourceCheckout = fs.existsSync(path.join(pkgDir, "bun.lock")) &&
  fs.existsSync(path.join(pkgDir, "app", "layout.tsx"));
if (!sourceCheckout) {
  const ready = spawnSync(process.execPath, [path.join(__dirname, "prepare-runtime.js"), "--check"], {
    cwd: pkgDir,
    encoding: "utf8",
  });
  if (ready.error || ready.status !== 0) {
    if (ready.stdout) process.stderr.write(ready.stdout);
    if (ready.stderr) process.stderr.write(ready.stderr);
    if (ready.error) console.error(ready.error.message);
    process.exit(1);
  }
}

const bunPath = resolveBunPath();
if (!bunPath) {
  console.error(getMissingBunMessage());
  process.exit(1);
}

/** Refuse to hang on a password prompt nobody is there to answer. */
function requireTerminal(flag) {
  if (isInteractive()) return;
  throw new Error([
    `${flag} has to ask for a password, but CUELO is not attached to a terminal.`,
    "Run CUELO once interactively to set the password, or pass CUELO_PASSWORD in the environment.",
  ].join("\n"));
}

async function setPasswordInteractively(intro) {
  console.log(intro);
  console.log(`It is stored as a scrypt hash in ${webAuthFile} — CUELO never keeps the password itself.`);
  const password = await readNewPassword();
  const status = setWebPassword(password, { file: webAuthFile });
  console.log(`Password saved. CUELO now asks for the username "${status.username}" and this password.`);
}

/**
 * Settle password access before the server starts.
 *
 * A run that was asked to be locked must never come up unlocked, so the
 * credential is written before the server process starts.
 */
async function configurePasswordAccess() {
  const status = getWebAuthStatus({ file: webAuthFile });

  if (resetPassword) {
    if (status.managedByEnvironment) {
      console.warn(
        "Warning: CUELO_PASSWORD is set and takes precedence over the stored password. Unset it for this reset to have any effect.",
      );
    }
    requireTerminal("--reset-password");
    await setPasswordInteractively("Setting a new CUELO password.");
    return;
  }

  if (!authenticated) return;

  if (status.managedByEnvironment) {
    console.log("Password access is already required: CUELO_PASSWORD is set.");
    return;
  }
  if (status.stored) {
    if (!status.enabled) {
      setWebPasswordEnabled(true, { file: webAuthFile });
      console.log("Password access enabled with the password already stored on this machine.");
    }
    return;
  }

  requireTerminal("--authenticated");
  await setPasswordInteractively("--authenticated was requested and no CUELO password has been set yet.");
}

function warnAboutExposure() {
  if (loopbackHostnames.has(hostname)) return;
  if (getWebAuthStatus({ file: webAuthFile }).enabled) {
    console.warn(
      `Warning: CUELO is listening on ${hostname} with Basic Auth over HTTP. Use HTTPS or a trusted VPN to protect the password in transit.`,
    );
  } else {
    console.warn(
      `Warning: CUELO is listening on ${hostname} without authentication. Only use this on a trusted network, or start it with --authenticated.`,
    );
  }
}

function startServer() {
  warnAboutExposure();

  // Bun supplies HTTP and the TypeScript SDK to the embedded Rust server.
  const child = spawn(bunPath, [serverBin], {
    cwd: pkgDir,
    stdio: ["inherit", "pipe", "inherit"],
    env: withLoopbackNoProxy({
      ...process.env,
      NODE_ENV: "production",
      PORT: port,
      NEXT_RUNTIME: "nodejs",
      CUELO_HOSTNAME: hostname,
      CUELO_AUTH_FILE: webAuthFile,
      // Preserve the directory from which `cuelo` was launched so relative
      // project paths in the browser resolve against the user's shell cwd.
      CUELO_LAUNCH_CWD: process.cwd(),
      // Preserve the same child-shell environment boundary as the dev server.
      CUELO_SHELL_ENV_BASELINE: JSON.stringify({ NODE_ENV: process.env.NODE_ENV, PORT: process.env.PORT }),
    }),
  });
  // Forward service shutdown so streams and SDK sessions can drain.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }

  child.on("error", (error) => {
    console.error(`Failed to launch CUELO through Bun (${bunPath}): ${error.message}`);
    process.exit(1);
  });

  let browserOpened = false;
  const url = `http://${hostname}:${port}`;

  child.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    process.stdout.write(text);
    if (openBrowser && !browserOpened && text.includes("Ready")) {
      browserOpened = true;
      const isWindows = process.platform === "win32";
      const isMac = process.platform === "darwin";
      const openCmd = isWindows ? "start" : isMac ? "open" : "xdg-open";
      const opener = spawn(openCmd, [url], {
        shell: isWindows,
        stdio: "ignore",
        detached: true,
      });

      opener.on("error", (error) => {
        console.warn(`Could not open browser automatically: ${error.message}`);
      });

      opener.unref();
    }
  });

  child.on("exit", (code) => process.exit(code ?? 0));
}

configurePasswordAccess().then(startServer, (error) => {
  if (error instanceof PromptAbortedError) process.exit(130);
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
