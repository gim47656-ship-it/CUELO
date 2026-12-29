/**
 * Incremental index of session JSONL files for the upkeep scan. Each file's lines are stored as the projection in
 * `./project.ts`, so a scan re-reads only bytes appended since the last sync. The index is a derived cache: a schema
 * or projection change bumps `INDEX_VERSION` and the tables are rebuilt from the files.
 *
 * Sync rules: a file whose (size, mtime, inode) match its row is skipped. Otherwise the bytes after the stored offset
 * are read, after checking that the file was not replaced or rewritten (inode, shrink below the offset, or a changed
 * hash of every byte before the offset), in which case the file is read again from 0. A sync reads each byte at most
 * once: the prefix hash is carried from chunk to chunk, and the row keeps the stat taken before the first read, so a
 * change made during the sync (even a same-size edit of bytes already read) makes the next sync verify again.
 * Lines split on CR and LF bytes, then on U+2028/U+2029 after lossy UTF-8 decoding, as `readline` does. The offset
 * only moves past a line end; an unterminated last line is stored as provisional rows replaced on the next sync.
 * Several processes may share one index file (WAL, busy timeout). Reading, hashing and projecting happen outside any
 * transaction; each chunk then commits in its own write transaction only if the row is still the one it continued.
 * When the database cannot be opened or written because another process holds it, reads go straight to the file.
 */
import { Database, SQLiteError } from "bun:sqlite";
import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { isUtf8 } from "node:buffer";
import { ingestPlan } from "../native/records";
import { projectLine } from "./project";

const INDEX_VERSION = 7;
const CHUNK_BYTES = 4 << 20;
// The wait blocks the event loop and only saves parsing files directly, so it covers little more than another process's
// one-chunk write (about 100 ms for 4 MiB on the arm64 server).
const BUSY_TIMEOUT_MS = 250;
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
function* projectLines(bytes: Buffer, plan: Uint32Array | null = null): Generator<unknown> {
  if (plan) {
    for (let i = 1; i < plan.length; i += 5) {
      const start = plan[i], end = plan[i + 1], raw = plan[i + 2], stop = plan[i + 3];
      // Lossy decoding changes raw byte counts and fingerprints. Only skip
      // a payload when the original bytes are well-formed UTF-8.
      const entry = raw && isUtf8(bytes.subarray(start, end))
        ? projectLine(bytes.toString("utf8", start, raw) + "null" + bytes.toString("utf8", stop, end),
          { raw: bytes.subarray(raw, stop), chars: plan[i + 4] })
        : projectLine(decoder.decode(bytes.subarray(start, end)));
      if (entry !== undefined) yield entry;
    }
    return;
  }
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
      const plan = ingestPlan(bytes);
      const cut = plan?.[0] ?? lineEnd(bytes);
      yield* projectLines(bytes.subarray(0, cut), plan);
      carry = bytes.subarray(cut);
    }
  } finally {
    closeSync(fd);
  }
}

/** Hash of a file prefix: CHUNK_BYTES blocks from 0 chained through `Bun.hash`, then the bytes of the last partial block. */
type Prefix = { length: number; blocks: number | bigint; tail: Buffer };
const EMPTY_PREFIX: Prefix = { length: 0, blocks: 0, tail: Buffer.alloc(0) };

function extendPrefix(prefix: Prefix, data: Buffer): Prefix {
  if (!data.length) return prefix;
  const bytes = prefix.tail.length ? Buffer.concat([prefix.tail, data]) : data;
  let blocks = prefix.blocks;
  let at = 0;
  for (; bytes.length - at >= CHUNK_BYTES; at += CHUNK_BYTES) blocks = Bun.hash(bytes.subarray(at, at + CHUNK_BYTES), blocks);
  return { length: prefix.length + data.length, blocks, tail: bytes.subarray(at) };
}

const prefixChecksum = (prefix: Prefix) => (prefix.length === 0 ? "" : (prefix.tail.length ? Bun.hash(prefix.tail, prefix.blocks) : prefix.blocks).toString(16));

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
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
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

  const unchanged = (row: FileRow | null | undefined, st: Stats) => !!row && row.ino === st.ino && row.size === st.size && row.mtime_ms === st.mtimeMs;
  /** Row fields a sync continues from: the rows below `lines` and the hash of the bytes below `offset`. */
  const sameBasis = (a: FileRow, b: FileRow) => a.ino === b.ino && a.offset === b.offset && a.lines === b.lines && a.checksum === b.checksum;
  const NEW_ROW: FileRow = { id: -1, ino: -1, size: -1, mtime_ms: -1, offset: 0, lines: 0, checksum: "" };

  /** Brings the file's rows up to date; returns a read error met after committing the lines read before it. */
  const sync = async (path: string): Promise<{ error: unknown } | undefined> => {
    let row: FileRow | null = getFile.get(path);
    if (unchanged(row, statSync(path))) return;
    let fd = openSync(path, "r");
    try {
      // Stored as the row's stat: taken before any byte is read, so a change during this sync is seen by the next one.
      let base = fstatSync(fd);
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
      // Hash of the bytes this sync has verified or indexed, carried between chunks so no byte is read twice.
      let prefix = EMPTY_PREFIX;
      // A read error met in a chunk that another connection's commit made moot.
      let moot: { error: unknown } | undefined;
      for (;;) {
        // Replaced since it was opened: follow the path, as each chunk's reopen did, instead of indexing the old inode
        // over the row another connection may have written for the new one.
        if (statSync(path).ino !== base.ino) {
          const reopened = openSync(path, "r");
          closeSync(fd);
          fd = reopened;
          base = fstatSync(fd);
          prefix = EMPTY_PREFIX;
        }
        const st = fstatSync(fd);
        if (unchanged(row, st)) return moot;
        const basis = row ?? NEW_ROW;
        let { offset, lines } = basis;
        let trusted = basis.ino === st.ino && st.size >= offset;
        if (trusted) {
          // Another connection may have moved the row back (a rewrite it found): verify that prefix from 0.
          if (prefix.length > offset) prefix = EMPTY_PREFIX;
          while (!failure && prefix.length < offset) {
            const more = read(prefix.length, Math.min(CHUNK_BYTES, offset - prefix.length));
            if (!more.length) break;
            prefix = extendPrefix(prefix, more);
          }
          trusted = !failure && prefix.length === offset && prefixChecksum(prefix) === basis.checksum;
        }
        // A prefix that cannot be read back is not trusted either: index again from 0, up to the same read error.
        if (!trusted) {
          failure = undefined;
          offset = lines = 0;
          prefix = EMPTY_PREFIX;
        }

        let bytes = read(offset, Math.min(CHUNK_BYTES, st.size - offset));
        let plan = ingestPlan(bytes);
        let cut = plan?.[0] ?? lineEnd(bytes);
        // A line longer than a chunk: keep reading until it ends or the file does.
        while (cut === 0 && offset + bytes.length < st.size) {
          const more = read(offset + bytes.length, Math.min(CHUNK_BYTES, st.size - offset - bytes.length));
          if (!more.length) break;
          bytes = Buffer.concat([bytes, more]);
          // Measured on the joined bytes: a U+2028/U+2029 may straddle the two reads.
          plan = ingestPlan(bytes);
          cut = plan?.[0] ?? lineEnd(bytes);
        }
        const done = !failure && offset + bytes.length >= st.size;
        const complete = Array.from(projectLines(bytes.subarray(0, cut), plan), (entry) => JSON.stringify(entry));
        const provisional = done ? Array.from(projectLines(bytes.subarray(cut)), (entry) => JSON.stringify(entry)) : [];
        const next = extendPrefix(prefix, bytes.subarray(0, cut));
        const from = lines;

        const written = db.transaction((): { row: FileRow; stored: boolean } => {
          const current = getFile.get(path) ?? insertFile.get(path)!;
          // Another connection committed since `basis` was read: start over from its row.
          if (!sameBasis(current, basis)) return { row: current, stored: false };
          deleteFrom.run(current.id, from);
          let seq = from;
          for (const entry of complete) insertEntry.run(current.id, seq++, entry);
          for (const entry of provisional) insertEntry.run(current.id, seq++, entry);
          // An unfinished sync keeps size -1 so the next step continues instead of skipping.
          const updated: FileRow = { ...current, ino: st.ino, size: done ? base.size : -1, mtime_ms: base.mtimeMs, offset: offset + cut, lines: from + complete.length, checksum: prefixChecksum(next) };
          updateFile.run(updated.ino, updated.size, updated.mtime_ms, updated.offset, updated.lines, updated.checksum, updated.id);
          return { row: updated, stored: true };
        }).immediate();
        row = written.row;
        if (written.stored) {
          prefix = next;
          if (failure) return failure;
          if (done) return moot;
        } else if (failure) {
          // Another connection's commit made this chunk moot: read again from its row, which meets a lasting error
          // again after storing the lines before it, and still report this one if the retry reads through.
          moot = failure;
          failure = undefined;
        }
        await yieldEventLoop();
      }
    } finally {
      closeSync(fd);
    }
  };

  /** Ends the read transaction of `entries`; the error when SQLite refused, as a damaged database does. */
  const endRead = (): SQLiteError | undefined => {
    if (!db.inTransaction) return;
    try {
      db.exec("COMMIT");
    } catch (error) {
      if (!(error instanceof SQLiteError)) throw error;
      // Best effort: the caller stops using the index on this connection, so a refused rollback changes nothing.
      try {
        if (db.inTransaction) db.exec("ROLLBACK");
      } catch {}
      return error;
    }
  };

  // Set once a sync failed inside SQLite (busy, locked, or a damaged or full database): later files skip the index
  // instead of each failing again. The index is a cache; the session files stay the source.
  let indexFailed = false;
  return {
    async *entries<T extends object>(path: string): AsyncGenerator<T> {
      // A file that cannot be opened fails before any entry, as the old reader did, even when its rows are current.
      closeSync(openSync(path, "r"));
      // Another entries() of this index is still yielding inside its read transaction: this file cannot sync now.
      if (db.inTransaction) {
        for (const entry of readDirect(path)) yield entry as T;
        return;
      }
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
        // One read transaction held while the entries are yielded: the row and its entries come from the same snapshot,
        // streamed without loading them all. A row another connection is still rewriting (size -1) is finished by the
        // next sync instead of being read half done. After a read error the rows are the lines read before it, which
        // the old reader also yielded before throwing.
        let yielded = 0;
        let snapshot: FileRow | null = null;
        let damage: SQLiteError | undefined;
        try {
          db.exec("BEGIN");
          snapshot = getFile.get(path);
          if (!snapshot || (!failure && snapshot.size === -1)) continue;
          for (const { entry } of rows.iterate(snapshot.id)) {
            yield JSON.parse(entry) as T;
            yielded++;
          }
        } catch (error) {
          // A read can be refused too: a database left in rollback-journal mode blocks readers while another process
          // writes, and a database damaged mid-read fails the next row.
          if (!(error instanceof SQLiteError)) throw error;
          damage = error;
        } finally {
          const refused = endRead();
          damage ??= refused;
        }
        if (damage) {
          indexFailed = true;
          // Continuing from the file after the entries already given is exact only while the file is still the one the
          // row was indexed from (the stat rule of a sync); a changed file would splice two versions, so fail instead.
          if (yielded > 0 && !unchanged(snapshot, statSync(path))) throw damage;
          let skip = yielded;
          for (const entry of readDirect(path)) if (skip-- <= 0) yield entry as T;
          return;
        }
        if (failure) throw failure.error;
        return;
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
