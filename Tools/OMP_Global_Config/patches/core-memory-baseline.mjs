import { execFileSync } from "node:child_process";

export const memoryBaselineRevision = "2fd7fbf3f788799c984bcc2281c60c90304bd2f2";

export function readMemoryBaseline(repo, base = memoryBaselineRevision) {
  const file = "Tools/OMP_Global_Config/patches/apply-core-patch.mjs";
  const options = {
    cwd: repo, env: { ...process.env, LC_ALL: "C" },
    encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  };
  const commit = `${base}^{commit}`;
  try {
    // mirror-safe: The mirror may lack the historical commit; only then skip the upgrade.
    execFileSync("git", ["cat-file", "-e", commit], options);
  } catch (error) {
    if (error.status === 128 && error.stderr?.trim() === `fatal: Not a valid object name ${commit}`) return undefined;
    throw error;
  }
  // mirror-safe: Read files only after verifying the historical commit exists.
  const patch = execFileSync("git", ["show", `${base}:${file}`], options);
  // mirror-safe: Read files only after verifying the historical commit exists.
  const version = JSON.parse(execFileSync("git", ["show", `${base}:package.json`], options)).dependencies["@oh-my-pi/pi-coding-agent"];
  if (typeof version !== "string") throw new Error(`Core version is missing from baseline ${base}`);
  return { patch, version };
}
