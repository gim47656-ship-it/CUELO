import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { getAdditionalAllowedRoots } from "../allowed-roots";
import { allowFileRoot } from "../file-access";
import { handleFileUpload } from "./upload";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "cuelo-upload-test-"));
const directory = path.join(base, "uploads");
fs.mkdirSync(directory);
allowFileRoot(base);

afterAll(() => {
  const normalized = base.replaceAll("\\", "/");
  getAdditionalAllowedRoots().delete(normalized);
  globalThis.__ompAllowedRootsCache?.roots.delete(normalized);
  fs.rmSync(base, { recursive: true, force: true });
});

function upload(fileName: string, content: string, conflict = "overwrite") {
  const form = new FormData();
  form.append("files", new File([content], fileName, { type: "text/plain" }));
  const segments = directory.split("/").filter(Boolean);
  const request = new NextRequest(
    `http://127.0.0.1:30141/api/files/${segments.join("/")}?conflict=${conflict}`,
    {
      method: "POST",
      headers: { host: "127.0.0.1:30141" },
      body: form,
    },
  );
  return handleFileUpload(request, { params: Promise.resolve({ path: segments }) });
}

function tempFiles() {
  return fs.readdirSync(directory).filter((name) => name.startsWith(".") && name.endsWith(".tmp"));
}

test("uploads atomically and replaces existing files without temp leftovers", async () => {
  const target = path.join(directory, "replace.txt");
  fs.writeFileSync(target, "old");

  const replaced = await upload("replace.txt", "new");
  expect(replaced.status).toBe(200);
  expect(await replaced.json()).toEqual({ uploaded: ["replace.txt"], skipped: [], errors: [] });
  expect(fs.readFileSync(target, "utf8")).toBe("new");

  const added = await upload("added.txt", "fresh", "error");
  expect(added.status).toBe(200);
  expect(await added.json()).toEqual({ uploaded: ["added.txt"], skipped: [], errors: [] });
  expect(fs.readFileSync(path.join(directory, "added.txt"), "utf8")).toBe("fresh");
  expect(tempFiles()).toEqual([]);
});

test("a temp write failure cleans up the temp file and keeps the original", async () => {
  const target = path.join(directory, "keep.txt");
  fs.writeFileSync(target, "original");
  const originalWrite = fs.writeFileSync;
  const spy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    originalWrite(...args);
    throw new Error("disk full");
  });
  try {
    const response = await upload("keep.txt", "replacement");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name: "keep.txt", error: "disk full" }],
    });
  } finally {
    spy.mockRestore();
  }
  expect(fs.readFileSync(target, "utf8")).toBe("original");
  expect(tempFiles()).toEqual([]);
});

test("a rename failure cleans up the temp file and keeps the original", async () => {
  const target = path.join(directory, "rename.txt");
  fs.writeFileSync(target, "original");
  const spy = spyOn(fs, "renameSync").mockImplementation(() => {
    throw new Error("rename failed");
  });
  try {
    const response = await upload("rename.txt", "replacement");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name: "rename.txt", error: "rename failed" }],
    });
  } finally {
    spy.mockRestore();
  }
  expect(fs.readFileSync(target, "utf8")).toBe("original");
  expect(tempFiles()).toEqual([]);
});

test("a destination created after inspection is not overwritten under error or skip", async () => {
  for (const strategy of ["error", "skip"]) {
    const name = `race-${strategy}.txt`;
    const target = path.join(directory, name);
    const originalWrite = fs.writeFileSync;
    const spy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes(".cuelo-upload-") && fs.existsSync(target) === false) {
        originalWrite(target, "theirs");
      }
      return originalWrite(...args);
    });
    try {
      const response = await upload(name, "mine", strategy);
      expect(response.status).toBe(207);
      const body = await response.json() as { uploaded: string[]; errors: { name: string }[] };
      expect(body.uploaded).toEqual([]);
      expect(body.errors.map((entry) => entry.name)).toEqual([name]);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(target, "utf8")).toBe("theirs");
    expect(tempFiles()).toEqual([]);
  }
});

test("a failed write for a new file leaves neither destination nor temp file", async () => {
  const target = path.join(directory, "new-fail.txt");
  const originalWrite = fs.writeFileSync;
  const spy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    originalWrite(...args);
    throw new Error("disk full");
  });
  try {
    const response = await upload("new-fail.txt", "partial", "error");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name: "new-fail.txt", error: "disk full" }],
    });
  } finally {
    spy.mockRestore();
  }
  expect(fs.existsSync(target)).toBe(false);
  expect(tempFiles()).toEqual([]);
});

test("a failed link commit for a new file removes the temp file and leaves no destination", async () => {
  const target = path.join(directory, "new-link-fail.txt");
  const spy = spyOn(fs, "linkSync").mockImplementation(() => {
    throw new Error("link failed");
  });
  try {
    const response = await upload("new-link-fail.txt", "content", "error");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name: "new-link-fail.txt", error: "link failed" }],
    });
  } finally {
    spy.mockRestore();
  }
  expect(fs.existsSync(target)).toBe(false);
  expect(tempFiles()).toEqual([]);
});

test("a temp cleanup failure after link reports an error instead of success", async () => {
  const name = "link-cleanup-fail.txt";
  const target = path.join(directory, name);
  const originalUnlink = fs.unlinkSync;
  const spy = spyOn(fs, "unlinkSync").mockImplementation((file) => {
    if (String(file).includes(".cuelo-upload-")) throw new Error("cleanup failed");
    return originalUnlink(file);
  });
  try {
    const response = await upload(name, "content", "error");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name, error: "Uploaded file, but temporary file cleanup failed: cleanup failed" }],
    });
  } finally {
    spy.mockRestore();
  }
  expect(fs.readFileSync(target, "utf8")).toBe("content");
  for (const file of tempFiles()) fs.rmSync(path.join(directory, file));
  expect(tempFiles()).toEqual([]);
});

test("new uploads do not require hard-link support", async () => {
  const spy = spyOn(fs, "linkSync").mockImplementation(() => {
    const error = new Error("EOPNOTSUPP: hard links unsupported") as NodeJS.ErrnoException;
    error.code = "EOPNOTSUPP";
    throw error;
  });
  try {
    const response = await upload("no-link.txt", "content", "error");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ uploaded: ["no-link.txt"], skipped: [], errors: [] });
  } finally {
    spy.mockRestore();
  }
  expect(fs.readFileSync(path.join(directory, "no-link.txt"), "utf8")).toBe("content");
  expect(tempFiles()).toEqual([]);
});

test("a partial write on the no-link fallback removes the incomplete destination", async () => {
  const target = path.join(directory, "no-link-partial.txt");
  const linkSpy = spyOn(fs, "linkSync").mockImplementation(() => {
    const error = new Error("EOPNOTSUPP: hard links unsupported") as NodeJS.ErrnoException;
    error.code = "EOPNOTSUPP";
    throw error;
  });
  const originalWrite = fs.writeFileSync;
  const writeSpy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === "number") {
      originalWrite(args[0], "con");
      throw new Error("disk full");
    }
    return originalWrite(...args);
  });
  try {
    const response = await upload("no-link-partial.txt", "content", "error");
    expect(response.status).toBe(207);
    expect(await response.json()).toEqual({
      uploaded: [],
      skipped: [],
      errors: [{ name: "no-link-partial.txt", error: "disk full" }],
    });
  } finally {
    writeSpy.mockRestore();
    linkSpy.mockRestore();
  }
  expect(fs.existsSync(target)).toBe(false);
  expect(tempFiles()).toEqual([]);
});

test("a no-link fallback does not remove a destination another writer replaced", async () => {
  const name = "no-link-race.txt";
  const target = path.join(directory, name);
  const linkSpy = spyOn(fs, "linkSync").mockImplementation(() => {
    const error = new Error("EOPNOTSUPP: hard links unsupported") as NodeJS.ErrnoException;
    error.code = "EOPNOTSUPP";
    throw error;
  });
  const originalWrite = fs.writeFileSync;
  const writeSpy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === "number") {
      originalWrite(target, "theirs");
      throw new Error("disk full");
    }
    return originalWrite(...args);
  });
  try {
    const response = await upload(name, "our-bytes", "error");
    expect(response.status).toBe(207);
  } finally {
    writeSpy.mockRestore();
    linkSpy.mockRestore();
  }
  expect(fs.readFileSync(target, "utf8")).toBe("theirs");
  expect(tempFiles()).toEqual([]);
});

test("uploads and replaces a long legal file name whose temp suffix would exceed the name limit", async () => {
  const name = `${"a".repeat(220)}.txt`;
  const created = await upload(name, "long", "error");
  expect(created.status).toBe(200);
  expect(await created.json()).toEqual({ uploaded: [name], skipped: [], errors: [] });
  expect(fs.readFileSync(path.join(directory, name), "utf8")).toBe("long");
  const replaced = await upload(name, "longer", "overwrite");
  expect(replaced.status).toBe(200);
  expect(await replaced.json()).toEqual({ uploaded: [name], skipped: [], errors: [] });
  expect(fs.readFileSync(path.join(directory, name), "utf8")).toBe("longer");
  expect(tempFiles()).toEqual([]);
});
