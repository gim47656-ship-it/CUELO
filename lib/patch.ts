export type SplitDiffCellType = "context" | "removed" | "added" | "empty";

export interface SplitDiffCell {
  lineNo: number | null;
  text: string;
  type: SplitDiffCellType;
}

export type SplitDiffRow =
  | { type: "hunk"; text: string }
  | { type: "line"; left: SplitDiffCell; right: SplitDiffCell };

export interface SplitDiffFile {
  oldPath?: string;
  newPath?: string;
  rows: SplitDiffRow[];
}

type InlineDiffRow =
  | { type: "hunk"; text: string }
  | { type: "context"; text: string; oldLineNo: number; lineNo: number }
  | { type: "removed" | "added"; text: string; lineNo: number };

interface InlineDiffFile {
  oldPath?: string;
  newPath?: string;
  rows: InlineDiffRow[];
}

/** Keep patch order until a side-by-side viewer explicitly pairs changes. */
export function parseInlinePatch(text: string): InlineDiffFile[] {
  const files: InlineDiffFile[] = [];
  let current: InlineDiffFile | null = null;
  let pendingOldPath: string | undefined;
  let oldLineNo = 0;
  let newLineNo = 0;
  // Lines still expected in the current hunk body, from the @@ header counts.
  // While either is positive we are inside a hunk, where a line starting with
  // "--- "/"+++ " is a removed/added content line (e.g. "-- x"/"++ x"), not a
  // file header — checking for headers there splits one file into bogus extras.
  let hunkOldRemaining = 0;
  let hunkNewRemaining = 0;

  for (const line of text.split(/\r?\n/)) {
    const insideHunk = hunkOldRemaining > 0 || hunkNewRemaining > 0;

    // File headers only appear between hunks, never inside a hunk body.
    if (!insideHunk) {
      if (line.startsWith("--- ")) {
        pendingOldPath = cleanPatchPath(line.slice(4));
        continue;
      }

      if (line.startsWith("+++ ")) {
        current = { oldPath: pendingOldPath, newPath: cleanPatchPath(line.slice(4)), rows: [] };
        files.push(current);
        continue;
      }
    }

    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      if (!current) {
        current = { rows: [] };
        files.push(current);
      }
      oldLineNo = Number(hunk[1]);
      newLineNo = Number(hunk[3]);
      hunkOldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      hunkNewRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
      current.rows.push({ type: "hunk", text: line });
      continue;
    }

    if (!current) continue;

    const prefix = line[0];
    const content = line.slice(1);

    if (prefix === " ") {
      current.rows.push({ type: "context", oldLineNo: oldLineNo++, lineNo: newLineNo++, text: content });
      if (hunkOldRemaining > 0) hunkOldRemaining--;
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (prefix === "-") {
      current.rows.push({ type: "removed", lineNo: oldLineNo++, text: content });
      if (hunkOldRemaining > 0) hunkOldRemaining--;
    } else if (prefix === "+") {
      current.rows.push({ type: "added", lineNo: newLineNo++, text: content });
      if (hunkNewRemaining > 0) hunkNewRemaining--;
    } else if (line !== "") {
      // Includes Git's no-newline marker, which consumes neither line number.
      current.rows.push({ type: "hunk", text: line });
    }
  }

  return files.filter((file) => file.rows.some((row) => row.type !== "hunk"));
}

function splitRows(lines: InlineDiffRow[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const removed: SplitDiffCell[] = [];
  const added: SplitDiffCell[] = [];
  const emptyCell = (): SplitDiffCell => ({ lineNo: null, text: "", type: "empty" });
  const flushChanges = () => {
    const count = Math.max(removed.length, added.length);
    for (let i = 0; i < count; i++) {
      rows.push({ type: "line", left: removed[i] ?? emptyCell(), right: added[i] ?? emptyCell() });
    }
    removed.length = added.length = 0;
  };

  for (const line of lines) {
    if (line.type === "hunk") {
      flushChanges();
      rows.push(line);
    } else if (line.type === "context") {
      flushChanges();
      rows.push({
        type: "line",
        left: { lineNo: line.oldLineNo, text: line.text, type: "context" },
        right: { lineNo: line.lineNo, text: line.text, type: "context" },
      });
    } else if (line.type === "removed") {
      removed.push(line);
    } else {
      added.push(line);
    }
  }
  flushChanges();
  return rows;
}

export function parseUnifiedPatch(text: string): SplitDiffFile[] | null {
  const parsed = parseInlinePatch(text).map((file) => ({ ...file, rows: splitRows(file.rows) }));
  return parsed.length > 0 ? parsed : null;
}

function cleanPatchPath(path: string): string {
  return path.split("\t")[0].trim();
}
