import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";

export interface FileSuggestions {
  matches: FileIndexEntry[];
  hint?: "searching" | "truncated";
  error?: "projectOverview.filesFailed" | "palette.searchFailed";
}

async function loadIndex(url: string, signal: AbortSignal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`file index failed: ${res.status}`);
  const { files, truncated } = await res.json();
  if (!Array.isArray(files) || !files.every(path => typeof path === "string") || typeof truncated !== "boolean") {
    throw new Error("Invalid file index");
  }
  return { entries: buildEntriesFromFiles(files), truncated };
}

async function searchIndex(url: string, query: string, signal: AbortSignal): Promise<FileIndexEntry[]> {
  const res = await fetch(`${url}&q=${encodeURIComponent(query)}`, { signal });
  if (!res.ok) throw new Error(`file search failed: ${res.status}`);
  const { matches } = await res.json();
  if (!Array.isArray(matches) || !matches.every(row => typeof row?.path === "string" && typeof row.isDir === "boolean")) {
    throw new Error("Invalid file search result");
  }
  return matches;
}

// A pane shares one directory listing across keystrokes, but only the current
// query owns the debounce and full-project lookup. Never cache a failed read.
export class FileLookup {
  private readonly url: string;
  private index?: ReturnType<typeof loadIndex>;
  private expires = 0;
  private loading?: AbortController;

  constructor(cwd: string) {
    this.url = `/api/file-index?cwd=${encodeURIComponent(cwd)}`;
  }

  private listing() {
    if (this.index && (this.loading || Date.now() < this.expires)) return this.index;
    const controller = new AbortController();
    this.loading = controller;
    this.index = loadIndex(this.url, controller.signal);
    void this.index.then(() => {
      if (controller.signal.aborted) return;
      this.loading = undefined;
      this.expires = Date.now() + 10_000;
    }, () => {
      if (this.loading === controller) this.cancelLoading();
    });
    return this.index;
  }

  cancelLoading() {
    if (!this.loading) return;
    this.loading.abort();
    this.loading = undefined;
    this.index = undefined;
  }

  query(text: string, show: (result: FileSuggestions) => void) {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void this.listing().then(({ entries, truncated }) => {
      if (signal.aborted) return;
      const matches = filterFileEntries(entries, text);
      if (!truncated || !text) {
        show({ matches, hint: truncated ? "truncated" : undefined });
        return;
      }
      show({ matches, hint: "searching" });
      timer = setTimeout(() => {
        void searchIndex(this.url, text, signal).then(rows => {
          if (!signal.aborted) show({ matches: rows });
        }, () => {
          if (!signal.aborted) show({ matches, error: "palette.searchFailed" });
        });
      }, 150);
    }, () => {
      if (!signal.aborted) show({ matches: [], error: "projectOverview.filesFailed" });
    });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }
}
