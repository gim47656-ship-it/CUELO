import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temp = mkdtempSync(join(tmpdir(), "cuelo-scan-"));
try {
  const path = join(temp, "scan.wasm");
  execFileSync("rustc", [
    "scan.rs", "--edition=2024", "--crate-type=cdylib", "--target=wasm32-unknown-unknown",
    "-Ctarget-feature=+simd128", "-Copt-level=3", "-Cpanic=abort", "-Cstrip=symbols",
    "-Clink-arg=-zstack-size=8192", "-o", path,
  ], { cwd: import.meta.dirname, stdio: "inherit" });
  const wasm = readFileSync(path);
  const source = `// Generated with rustc 1.100.0 by bun native/transcript-scan/generate.mjs\nexport const scanWasm = "${wasm.toString("base64")}";\n`;
  const target = new URL("../../lib/transcript-scan/wasm.ts", import.meta.url);
  if (process.argv.includes("--check")) {
    if (readFileSync(target, "utf8") !== source) throw new Error("Stale transcript scanner");
  } else writeFileSync(target, source);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
