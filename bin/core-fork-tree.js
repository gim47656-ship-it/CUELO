#!/usr/bin/env node
"use strict";

// Content check for SDK packages supplied as fork-built tarballs (node_modules/@oh-my-pi/<name>).
//
// A package manager installs a tarball once and afterwards trusts the folder: bun and npm report
// "no changes" over a package whose files were edited or deleted. A manifest that names the right
// fork commit therefore says nothing about the files next to it. This module reduces each package
// folder to one digest, so a list of digests kept in the CUELO repository can be compared with what
// is installed.
//
//   node bin/core-fork-tree.js digest <root> <name>...                 print {name: {digest, files}} as JSON
//   node bin/core-fork-tree.js verify <root> <expected.json> [name...] exit 1 and name each differing package
//
// <root> is the folder holding the packages (node_modules/@oh-my-pi, or tarballs unpacked side by
// side). The digest covers every file path and content and every link target; a link counts by its
// target text, so a build without links never matches a tree that has one. It does not cover file
// modes, empty folders, or the two top-level entries an installer adds to a package: its
// node_modules and bun's .bun-tag (the tarball checksum bun installed from).

// eslint-disable-next-line @typescript-eslint/no-require-imports
const crypto = require("node:crypto");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");

/**
 * Files CUELO's own runtime preparation rewrites after installation: apply-notices.mjs keeps one
 * marked block in each and moves the line breaks around it. They are compared without that block
 * and without whitespace, so the upstream text is still checked; the block itself is what
 * apply-notices.mjs --check covers.
 * @type {Record<string, string[]>}
 */
const PREPARED_FILES = {
  "pi-coding-agent": [
    "src/prompts/system/ultrathink-notice.md",
    "src/prompts/system/orchestrate-notice.md",
    "src/prompts/system/workflow-notice.md",
  ],
};
const BLOCK_BEGIN = "<!-- omp-global-config:notice-begin -->";
const BLOCK_END = "<!-- omp-global-config:notice-end -->";

function withoutPreparedBlock(text) {
  const begin = text.indexOf(BLOCK_BEGIN);
  const end = begin === -1 ? -1 : text.indexOf(BLOCK_END, begin);
  const rest = end === -1 ? text : text.slice(0, begin) + text.slice(end + BLOCK_END.length);
  return rest.replace(/\s+/g, "");
}

/** Top-level entries the installer writes into a package folder; not part of the build. */
const installerEntry = (entry) =>
  (entry.name === "node_modules" && entry.isDirectory()) || (entry.name === ".bun-tag" && entry.isFile());

/** A prepared file by its text outside the block; bytes that are not UTF-8 text count as they are. */
function preparedHash(raw) {
  const text = raw.toString("utf8");
  return Buffer.from(text, "utf8").equals(raw) ? sha256(withoutPreparedBlock(text)) : `raw:${sha256(raw)}`;
}

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

/**
 * @param {string} dir package folder
 * @param {{ prepared?: string[] }} [options] paths (relative, "/" separated) compared without the prepared block
 * @returns {{ digest: string, files: number }}
 */
function treeDigest(dir, { prepared = [] } = {}) {
  const preparedPaths = new Set(prepared);
  // One JSON array per entry: a name or link target cannot run into the next record.
  const records = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (!rel && installerEntry(entry)) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, child);
      if (entry.isDirectory()) walk(child);
      // The target as bytes in hex: decoding to text would map different invalid sequences to one character.
      else if (entry.isSymbolicLink()) records.push(JSON.stringify(["L", child, fs.readlinkSync(full, "buffer").toString("hex")]));
      else if (!entry.isFile()) throw new Error(`${child} is not a file, a folder or a link`);
      else if (preparedPaths.has(child)) records.push(JSON.stringify(["P", child, preparedHash(fs.readFileSync(full))]));
      else records.push(JSON.stringify(["F", child, sha256(fs.readFileSync(full))]));
    }
  };
  walk("");
  records.sort();
  return { digest: `sha256:${sha256(records.join("\n"))}`, files: records.length };
}

/**
 * @param {string} root folder holding the packages
 * @param {string[]} names package folder names under root
 * @returns {Record<string, { digest: string, files: number }>}
 */
function packageDigests(root, names) {
  return Object.fromEntries(names.map((name) => [name, treeDigest(path.join(root, name), { prepared: PREPARED_FILES[name] })]));
}

/**
 * @param {string} root folder holding the installed packages
 * @param {Record<string, { digest: string, files: number }>} expected output of packageDigests for the declared build
 * @param {string[]} [required] packages that must be declared and match; every declared package is checked as well
 * @returns {string[]} one line per package that differs, is undeclared or cannot be read; empty when all match
 */
function verifyTrees(root, expected, required = []) {
  const names = [...new Set([...required, ...Object.keys(expected)])];
  const problems = names.length === 0 ? ["no package is declared"] : [];
  for (const name of names) {
    const want = expected[name];
    if (typeof want?.digest !== "string" || !want.digest) {
      problems.push(`${name}: no digest is declared for this package`);
      continue;
    }
    let got;
    try {
      got = treeDigest(path.join(root, name), { prepared: PREPARED_FILES[name] });
    } catch (error) {
      problems.push(`${name}: cannot read the installed package (${error.code ?? error.message})`);
      continue;
    }
    if (got.digest !== want.digest) {
      problems.push(`${name}: installed files differ from the declared build (${got.files} files installed, ${want.files} declared)`);
    }
  }
  return problems;
}

module.exports = { PREPARED_FILES, packageDigests, treeDigest, verifyTrees };

if (require.main === module) {
  const [command, root, ...rest] = process.argv.slice(2);
  if (command === "digest" && root && rest.length > 0) {
    console.log(JSON.stringify(packageDigests(root, rest), null, 2));
  } else if (command === "verify" && root && rest.length > 0) {
    const expected = JSON.parse(fs.readFileSync(rest[0], "utf8"));
    const problems = verifyTrees(root, expected, rest.slice(1));
    if (problems.length > 0) {
      console.error("The installed SDK packages are not the declared fork build:");
      for (const problem of problems) console.error(`  ${problem}`);
      process.exit(1);
    }
    console.log(`${Object.keys(expected).length} SDK packages match the declared fork build.`);
  } else {
    console.error("Usage: core-fork-tree.js digest <root> <name>... | verify <root> <expected.json> [name...]");
    process.exit(2);
  }
}
