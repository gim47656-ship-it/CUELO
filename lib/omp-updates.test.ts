import assert from "node:assert/strict";
import test from "node:test";
import {
  compareVersions,
  getCueloUpdateStatus,
} from "./omp-updates";


/** The GitHub release fields the update check reads. */
interface GithubRelease {
  tag_name: string;
  name: string;
  body: string;
  html_url: string;
  published_at: string;
}

function response(value: GithubRelease | Record<string, never>, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fetcher(release: GithubRelease | null, status = 200) {
  return async (url: string) => {
    if (url === "https://api.github.com/repos/gim47656-ship-it/CUELO/releases/latest") return response(release ?? {}, status);
    throw new Error(`Unexpected URL: ${url}`);
  };
}

const release: GithubRelease = {
  tag_name: "v0.1.8",
  name: "v0.1.8",
  body: "## Fixed\n\n- A release fix",
  html_url: "https://github.com/gim47656-ship-it/CUELO/releases/tag/v0.1.8",
  published_at: "2026-08-05T01:32:09Z",
};

test("compares release versions with prerelease ordering", () => {
  assert.equal(compareVersions("v0.1.8", "0.1.7"), 1);
  assert.equal(compareVersions("0.1.8-rc.1", "0.1.8"), -1);
  assert.equal(compareVersions("0.1.8+build.2", "0.1.8+build.1"), 0);
  assert.equal(compareVersions("not-a-version", "0.1.8"), 0);
});

test("announces a newer CUELO release with its changelog", async () => {
  const status = await getCueloUpdateStatus({ currentAppVersion: "0.1.7", fetcher: fetcher(release) });

  assert.equal(status.updateAvailable, true);
  assert.equal(status.currentAppVersion, "0.1.7");
  assert.equal(status.latestRelease?.version, "0.1.8");
  assert.equal(status.latestRelease?.body, release.body);
  assert.equal(status.latestRelease?.htmlUrl, release.html_url);
});

test("stays quiet when the latest release is not newer", async () => {
  const status = await getCueloUpdateStatus({ currentAppVersion: "0.1.8", fetcher: fetcher(release) });

  assert.equal(status.updateAvailable, false);
  assert.equal(status.latestRelease?.version, "0.1.8");
});

test("treats a repository without releases as up to date", async () => {
  const status = await getCueloUpdateStatus({ currentAppVersion: "0.1.7", fetcher: fetcher(null, 404) });

  assert.equal(status.updateAvailable, false);
  assert.equal(status.latestRelease, null);
});

test("never links a release page outside the CUELO repository", async () => {
  const status = await getCueloUpdateStatus({
    currentAppVersion: "0.1.7",
    fetcher: fetcher({ ...release, html_url: "https://github.com/ddallabenetta/omp-web/releases/tag/v0.1.8" }),
  });

  assert.equal(status.latestRelease?.htmlUrl, "https://github.com/gim47656-ship-it/CUELO/releases/tag/v0.1.8");
});

test("reports an unavailable update source as an error", async () => {
  await assert.rejects(
    getCueloUpdateStatus({ currentAppVersion: "0.1.7", fetcher: fetcher(null, 503) }),
    /HTTP 503/,
  );
});

test("tabs share one release lookup but compare their own version; a forced lookup bypasses it", async () => {
  let reads = 0;
  const source = async () => response({ ...release, tag_name: `v0.1.${8 + reads++}` });
  const options = { fetcher: source, currentAppVersion: "0.1.8" };
  const [a, b] = await Promise.all([
    getCueloUpdateStatus(options),
    getCueloUpdateStatus({ ...options, currentAppVersion: "0.1.7" }),
  ]);
  assert.equal(a.updateAvailable, false);
  assert.equal(b.updateAvailable, true);
  assert.equal(reads, 1);
  assert.equal((await getCueloUpdateStatus(options)).latestRelease?.version, "0.1.8");
  assert.equal((await getCueloUpdateStatus({ ...options, fresh: true })).latestRelease?.version, "0.1.9");
  assert.equal((await getCueloUpdateStatus(options)).latestRelease?.version, "0.1.9");
  assert.equal(reads, 2);
});

test("malformed metadata and failed refreshes cannot poison or overwrite a later release", async () => {
  const first = Promise.withResolvers<Response>();
  const replies = [first.promise, response({}, 200), response(release), response({}, 403)];
  const options = { fetcher: async () => {
    const reply = replies.shift();
    assert.ok(reply);
    return reply;
  } };
  const slow = getCueloUpdateStatus(options);
  await assert.rejects(getCueloUpdateStatus({ ...options, fresh: true }), /valid version tag/);
  assert.equal((await getCueloUpdateStatus(options)).latestRelease?.version, "0.1.8");
  first.resolve(response({ ...release, tag_name: "v0.1.7" }));
  await slow;
  await assert.rejects(getCueloUpdateStatus({ ...options, fresh: true, allowStale: true }), /HTTP 403/);
  assert.equal((await getCueloUpdateStatus(options)).latestRelease?.version, "0.1.8");
});
