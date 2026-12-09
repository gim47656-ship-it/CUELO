/**
 * Incremental index of session JSONL files for the upkeep scan. Each file's lines are stored as the projection in
 * `./project.ts`, so a scan re-reads only bytes appended since the last sync. The index is a derived cache: a schema
 * or projection change bumps `INDEX_VERSION` and the tables are rebuilt from the files.
 *
 * Sync rules: a file whose (size, mtime, inode) match its row is skipped. Otherwise the bytes after the stored offset
 * are read, after checking that the file was not replaced or rewritten (inode, shrink below the offset, or a changed
 * hash of every byte before the offset), in which case the file is read again from 0.
 * Lines split on CR and LF bytes, then on U+2028/U+2029 after lossy UTF-8 decoding, as `readline` does. The offset
 * only moves past a line end; an unterminated last line is stored as provisional rows replaced on the next sync.
 * Several processes may share one index file (WAL, busy timeout); each chunk commits in its own write transaction.
 * When the database cannot be opened or written because another process holds it, reads go straight to the file.
 */
import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { projectLine } from "./project";

const INDEX_VERSION = 2;
const CHUNK_BYTES = 4 << 20;
const LINE_SEPARATORS = [Buffer.from("\u2028"), Buffer.from("\u2029")];

/** Length of the prefix of `bytes` that ends with a line end (CR, LF, U+2028 or U+2029), 0 when there is none. */
function lineEnd(bytes: Buffer): number {
  let end = Math.max(bytes.lastIndexOf(10), bytes.lastIndexOf(13)) + 1;
  for (const separator of LINE_SEPARATORS) {
    const at = bytes.lastIndexOf(separator);
    if (at >= 0) end = Math.max(end, at + separator.length);
  }
  return end;
}

/** The database is busy or locked by another connection; any other SQLite error (corruption, constraint) is a real failure. */
const isBusy = (error: unknown): error is SQLiteError => error instanceof SQLiteError && /^SQLITE_(BUSY|LOCKED)/.test(error.code ?? "");

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Projected entries of the lines in `bytes` (split as in the module comment), skipping lines the scan would skip. */
function* projectLines(bytes: Buffer): Generator<unknown> {
  let lf = -2;
  let cr = -2;
  for (let start = 0; start <= bytes.length; ) {
    if (lf !== -1 && lf < start) lf = bytes.indexOf(10, start);
    if (cr !== -1 && cr < start) cr = bytes.indexOf(13, start);
    const end = Math.min(lf === -1 ? bytes.length : lf, cr === -1 ? bytes.length : cr);
    if (end > start) {
      for (const part of decoder.decode(bytes.subarray(start, end)).split(/[\u2028\u2029]/)) {
        if (!part) continue;
        const entry = projectLine(part);
        if (entry !== undefined) yield entry;
      }
    }
    start = end + 1;
  }
}

/**
 * Reads a file straight through without the index, as the old reader did: entries are yielded up to the last line end
 * read so far, and a read failure is thrown at that point.
 */
function* readDirect(path: string): Generator<unknown> {
  const fd = openSync(path, "r");
  try {
    let carry = Buffer.alloc(0);
    for (let position = 0; ; ) {
      const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
      const n = readSync(fd, chunk, 0, CHUNK_BYTES, position);
      if (n === 0) {
        yield* projectLines(carry);
        return;
      }
      position += n;
      const bytes = Buffer.concat([carry, chunk.subarray(0, n)]);
      const cut = lineEnd(bytes);
      yield* projectLines(bytes.subarray(0, cut));
      carry = bytes.subarray(cut);
    }
  } finally {
    closeSync(fd);
  }
}

type FileRow = { id: number; ino: number; size: number; mtime_ms: number; offset: number; lines: number; checksum: string };

export type SessionIndex = {
  /** Brings `path` up to date, then yields its entries in file order. Stat and read failures are thrown. */
  entries<T extends object>(path: string): AsyncGenerator<T>;
  /** Drops rows of files that no longer exist. */
  prune(): void;
  close(): void;
};

/** Where the live index lives for an agent directory. */
export function sessionIndexPath(agentDir: string): string {
  return join(agentDir, "cuelo-session-index.sqlite");
}

/**
 * Opens the database and brings its schema up to date. A current schema is detected by a plain read, so a connection that
 * only needs to read or sync never waits for another process's write lock here.
 */
function initDatabase(path: string): Database {
  const db = new Database(path, { create: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA synchronous = NORMAL");
    const current = () => db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version === INDEX_VERSION;
    if (!current()) {
      // WAL is stored in the file, so it is set where the schema is written: switching the mode needs a write lock.
      db.exec("PRAGMA journal_mode = WAL");
      db.transaction(() => {
        if (current()) return;
        db.exec(`
          DROP TABLE IF EXISTS entries;
          DROP TABLE IF EXISTS files;
          CREATE TABLE files (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, ino INTEGER NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, offset INTEGER NOT NULL, lines INTEGER NOT NULL, checksum TEXT NOT NULL);
          CREATE TABLE entries (file_id INTEGER NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (file_id, seq)) WITHOUT ROWID;
          PRAGMA user_version = ${INDEX_VERSION};
        `);
      }).immediate();
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Index stand-in used when the database cannot be opened (busy, locked): every read goes straight to the file. */
const directIndex: SessionIndex = {
  async *entries<T extends object>(path: string): AsyncGenerator<T> {
    closeSync(openSync(path, "r"));
    for (const entry of readDirect(path)) yield entry as T;
  },
  prune() {},
  close() {},
};

export function openSessionIndex(path = ":memory:"): SessionIndex {
  let db: Database;
  try {
    db = initDatabase(path);
  } catch (error) {
    if (!isBusy(error)) throw error;
    return directIndex;
  }
  const getFile = db.query<FileRow, [string]>("SELECT * FROM files WHERE path = ?");
  const insertFile = db.query<FileRow, [string]>("INSERT INTO files (path, ino, size, mtime_ms, offset, lines, checksum) VALUES (?, -1, -1, -1, 0, 0, '') RETURNING *");
  const updateFile = db.query("UPDATE files SET ino = ?, size = ?, mtime_ms = ?, offset = ?, lines = ?, checksum = ? WHERE id = ?");
  const insertEntry = db.query("INSERT INTO entries (file_id, seq, entry) VALUES (?, ?, ?)");
  const deleteFrom = db.query("DELETE FROM entries WHERE file_id = ? AND seq >= ?");
  const rows = db.query<{ entry: string }, [number]>("SELECT entry FROM entries WHERE file_id = ? ORDER BY seq");

  const unchanged = (row: FileRow | null, st: Stats) => !!row && row.ino === st.ino && row.size === st.size && row.mtime_ms === st.mtimeMs;

  /** Stores the projected lines of `bytes`, numbered from `seq`; returns the next number. */
  const store = (fileId: number, seq: number, bytes: Buffer): number => {
    for (const entry of projectLines(bytes)) insertEntry.run(fileId, seq++, JSON.stringify(entry));
    return seq;
  };

  /**
   * One write transaction: reads at most about one chunk past the stored offset. True once the file is fully indexed,
   * false when more remains, or the read error after committing every complete line read before it.
   */
  const step = (path: string): boolean | { error: unknown } => {
    const fd = openSync(path, "r");
    try {
      const st = fstatSync(fd);
      const row = getFile.get(path) ?? insertFile.get(path)!;
      if (unchanged(row, st)) return true;
      // A read error ends reading: `read` returns the bytes read before it and later reads return nothing.
      let failure: { error: unknown } | undefined;
      const read = (from: number, length: number) => {
        const buffer = Buffer.allocUnsafe(length);
        let got = 0;
        try {
          while (!failure && got < length) {
            const n = readSync(fd, buffer, got, length - got, from + got);
            if (n === 0) break;
            got += n;
          }
        } catch (error) {
          failure = { error };
        }
        return buffer.subarray(0, got);
      };
      // Hash of [0, offset) in CHUNK_BYTES blocks from 0. Verification keeps the hash of the whole blocks and the bytes of
      // the last partial block, so the new hash is built from exactly the bytes that were verified and parsed.
      const hashBlocks = (hash: number | bigint, data: Buffer) => {
        for (let at = 0; at < data.length; at += CHUNK_BYTES) hash = Bun.hash(data.subarray(at, at + CHUNK_BYTES), hash);
        return hash;
      };
      let { offset, lines } = row;
      let blocksHash: number | bigint = 0;
      let partial = Buffer.alloc(0);
      if (row.ino === st.ino && st.size >= offset) {
        const whole = Math.floor(offset / CHUNK_BYTES);
        for (let k = 0; k < whole; k++) blocksHash = Bun.hash(read(k * CHUNK_BYTES, CHUNK_BYTES), blocksHash);
        partial = read(whole * CHUNK_BYTES, offset - whole * CHUNK_BYTES);
      }
      // A prefix that cannot be read back is not trusted either: index again from 0, up to the same read error.
      if (failure || row.ino !== st.ino || st.size < offset || (offset === 0 ? "" : hashBlocks(blocksHash, partial).toString(16)) !== row.checksum) {
        failure = undefined;
        offset = lines = 0;
        blocksHash = 0;
        partial = Buffer.alloc(0);
      }
      deleteFrom.run(row.id, lines);

      let bytes = read(offset, Math.min(CHUNK_BYTES, st.size - offset));
      let cut = lineEnd(bytes);
      // A line longer than a chunk: keep reading until it ends or the file does.
      while (cut === 0 && offset + bytes.length < st.size) {
        const more = read(offset + bytes.length, Math.min(CHUNK_BYTES, st.size - offset - bytes.length));
        if (!more.length) break;
        bytes = Buffer.concat([bytes, more]);
        // Measured on the joined bytes: a U+2028/U+2029 may straddle the two reads.
        cut = lineEnd(bytes);
      }
      const done = !failure && offset + bytes.length >= st.size;
      lines = store(row.id, lines, bytes.subarray(0, cut));
      offset += cut;
      if (done) store(row.id, lines, bytes.subarray(cut));
      const checksum = offset === 0 ? "" : hashBlocks(blocksHash, Buffer.concat([partial, bytes.subarray(0, cut)])).toString(16);
      // An unfinished sync keeps size -1 so the next step continues instead of skipping.
      updateFile.run(st.ino, done ? st.size : -1, st.mtimeMs, offset, lines, checksum, row.id);
      return failure ?? done;
    } finally {
      closeSync(fd);
    }
  };

  /** Brings the file's rows up to date; returns a read error met after committing the lines read before it. */
  const sync = async (path: string): Promise<{ error: unknown } | undefined> => {
    if (unchanged(getFile.get(path), statSync(path))) return;
    for (;;) {
      const result = db.transaction(step).immediate(path);
      if (result === true) return;
      if (result !== false) return result;
      await yieldEventLoop();
    }
  };

  // Set once a sync failed inside SQLite (busy, locked, or a damaged or full database): later files skip the index
  // instead of each failing again. The index is a cache; the session files stay the source.
  let indexFailed = false;
  return {
    async *entries<T extends object>(path: string): AsyncGenerator<T> {
      // A file that cannot be opened fails before any entry, as the old reader did, even when its rows are current.
      closeSync(openSync(path, "r"));
      for (;;) {
        let failure: { error: unknown } | undefined;
        try {
          if (!indexFailed) failure = await sync(path);
        } catch (error) {
          if (!(error instanceof SQLiteError)) throw error;
          indexFailed = true;
        }
        if (indexFailed) {
          // The index cannot be used: read the file without it, as the old reader did.
          for (const entry of readDirect(path)) yield entry as T;
          return;
        }
        // One read transaction: the row and its entries come from the same snapshot. A row another connection is still
        // rewriting (size -1) is finished by the next sync instead of being read half done. After a read error the rows
        // are the lines read before it, which the old reader also yielded before throwing.
        const read = db.transaction(() => {
          const row = getFile.get(path);
          return row && (failure || row.size !== -1) ? rows.all(row.id) : null;
        });
        let snapshot: ReturnType<typeof read>;
        try {
          snapshot = read();
        } catch (error) {
          // A read can be refused too: a database left in rollback-journal mode blocks readers while another process writes.
          if (!(error instanceof SQLiteError)) throw error;
          indexFailed = true;
          continue;
        }
        if (snapshot) {
          for (const row of snapshot) yield JSON.parse(row.entry) as T;
          if (failure) throw failure.error;
          return;
        }
      }
    },
    prune() {
      const missing = (path: string) => {
        try {
          statSync(path);
          return false;
        } catch {
          return true;
        }
      };
      try {
        // Listed without a write lock, so a scan with nothing to delete never waits for another process.
        const gone = db.query<{ id: number; path: string }, []>("SELECT id, path FROM files").all().filter(({ path }) => missing(path));
        if (!gone.length) return;
        db.transaction(() => {
          for (const { id, path } of gone) {
            // Decided again under the write lock: the file may be back with its row refreshed by another process, or
            // the row may have been pruned and its id reused since the list was read.
            if (!missing(path) || getFile.get(path)?.id !== id) continue;
            deleteFrom.run(id, 0);
            db.query("DELETE FROM files WHERE id = ?").run(id);
          }
        }).immediate();
      } catch (error) {
        // Housekeeping only: rows of deleted files stay until a later scan can read and write.
        if (!isBusy(error)) throw error;
      }
    },
    close() {
      db.close();
    },
  };
}
