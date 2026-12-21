// The last step of each ci.yml job: writes the job's checks to the step summary, preflight gates (selectors, policy,
// scans, typecheck, lint) counted apart from direct tests (unit, integration, harness, build) so a red or skipped
// test is not lost among the gates. Workflow steps are classified by their id prefix (gate-, test-, setup-);
// steps without one (checkout, tool setup) are left out. bin/ci-local.mjs runs several checks in one step and appends
// each to the JSON-lines file named by CUELO_CI_CHECKS instead. Reads STEPS (toJSON(steps)) and CI_SUMMARY_TITLE;
// CI_SUMMARY_EXCLUDE (comma-separated step ids) drops the steps a matrix job skips because they belong to another task,
// so they are not counted as skipped checks.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const categories = { gate: "Preflight gates", test: "Direct tests", setup: "Setup" };
const outcomes = ["success", "failure", "cancelled", "skipped"];

/** Rows: the workflow's classified steps in run order, then the checks bin/ci-local.mjs recorded. */
export function collectChecks(steps, records, excluded = new Set()) {
  const rows = [];
  for (const [id, { outcome }] of Object.entries(steps)) {
    if (excluded.has(id)) continue;
    const match = /^(gate|test|setup)-(.+)$/.exec(id);
    if (match) rows.push({ category: match[1], name: match[2], outcome });
  }
  for (const record of records) {
    if (!Object.hasOwn(categories, record.category) || !outcomes.includes(record.outcome)) {
      throw new Error(`Unknown check record: ${JSON.stringify(record)}`);
    }
    rows.push(record);
  }
  return rows;
}

export function renderSummary(title, rows) {
  const lines = [`### ${title}`, "", "| Category | Passed | Failed | Skipped | Cancelled |", "|---|---:|---:|---:|---:|"];
  for (const [category, label] of Object.entries(categories)) {
    const inCategory = rows.filter((row) => row.category === category);
    if (!inCategory.length && category === "setup") continue;
    const count = (outcome) => inCategory.filter((row) => row.outcome === outcome).length;
    lines.push(`| ${label} | ${count("success")} | ${count("failure")} | ${count("skipped")} | ${count("cancelled")} |`);
  }
  if (rows.length) {
    lines.push("", "| Category | Check | Result | Time |", "|---|---|---|---:|");
    for (const row of rows) {
      lines.push(`| ${categories[row.category]} | ${row.name} | ${row.outcome} | ${row.seconds === undefined ? "" : `${row.seconds}s`} |`);
    }
  }
  return `${lines.join("\n")}\n\n`;
}

export function readRecords(file) {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { STEPS, CI_SUMMARY_TITLE, CI_SUMMARY_EXCLUDE, CUELO_CI_CHECKS, GITHUB_STEP_SUMMARY } = process.env;
  const excluded = new Set((CI_SUMMARY_EXCLUDE ?? "").split(",").filter(Boolean));
  const markdown = renderSummary(CI_SUMMARY_TITLE || "CI checks", collectChecks(JSON.parse(STEPS || "{}"), readRecords(CUELO_CI_CHECKS), excluded));
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, markdown);
  process.stdout.write(markdown);
}
