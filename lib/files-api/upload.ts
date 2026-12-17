import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import fs from "fs";
import path from "path";
import {
  getAllowedFileRoots,
  isFilePathAllowed,
  mapLegacyWindowsPath,
  readLegacyPathMap,
} from "@/lib/file-access";
import { isApiRequestAllowed } from "@/lib/request-security";
import {
  inspectUploadTargets,
  parseUploadConflictStrategy,
  validateUploadFileNames,
} from "@/lib/file-upload";
import { parseFormDataWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { filePathFromSegments } from "./path";

const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;

async function getUploadDirectory(segments: string[]): Promise<
  { directory: string } | { response: NextResponse }
> {
  const directory = mapLegacyWindowsPath(filePathFromSegments(segments), readLegacyPathMap());
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(directory, allowedRoots)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    return { response: NextResponse.json({ error: "Upload directory not found" }, { status: 404 }) };
  }
  if (!stat.isDirectory()) {
    return { response: NextResponse.json({ error: "Upload target is not a directory" }, { status: 400 }) };
  }

  // A browsable directory can be a symlink. Resolve both sides before writes
  // so a symlink inside an allowed root cannot redirect uploads outside it.
  const realDirectory = fs.realpathSync(directory);
  const realRoots = new Set<string>();
  for (const root of allowedRoots) {
    try {
      realRoots.add(fs.realpathSync(root));
    } catch {
      // Ignore stale session roots that no longer exist.
    }
  }
  if (!isFilePathAllowed(realDirectory, realRoots)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }

  return { directory: realDirectory };
}

function parseUploadFileNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

const UNSUPPORTED_LINK_CODES = new Set(["EOPNOTSUPP", "ENOTSUP", "ENOSYS", "EPERM", "EACCES", "EINVAL", "EXDEV", "EMLINK"]);

function isUnsupportedLinkError(error: unknown): boolean {
  return UNSUPPORTED_LINK_CODES.has((error as NodeJS.ErrnoException)?.code ?? "");
}

function writeExclusiveFile(destination: string, bytes: Buffer): void {
  const fd = fs.openSync(destination, "wx");
  let info: fs.Stats | undefined;
  try {
    info = fs.fstatSync(fd);
    fs.writeFileSync(fd, bytes);
    fs.closeSync(fd);
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {
      // The descriptor may already be closed after a failed write.
    }
    if (info) {
      try {
        const current = fs.lstatSync(destination);
        if (current.isFile() && current.dev === info.dev && current.ino === info.ino) {
          const partial = fs.readFileSync(destination);
          // Only remove bytes that are our own incomplete prefix; leave a file
          // another writer changed alone.
          if (partial.length <= bytes.length && bytes.subarray(0, partial.length).equals(partial)) {
            fs.unlinkSync(destination);
          }
        }
      } catch {
        // Keep any file whose ownership or contents are unclear.
      }
    }
    throw error;
  }
}

export async function handleFileUpload(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const { path: segments } = await params;
    const uploadDirectory = await getUploadDirectory(segments);
    if ("response" in uploadDirectory) return uploadDirectory.response;
    const { directory } = uploadDirectory;
    const type = request.nextUrl.searchParams.get("type") ?? "upload";

    if (type === "upload-check") {
      const body = await request.json().catch(() => null) as { fileNames?: unknown } | null;
      const fileNames = parseUploadFileNames(body?.fileNames);
      if (!fileNames) {
        return NextResponse.json({ error: "fileNames must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadFileNames(fileNames);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
      return NextResponse.json(inspectUploadTargets(directory, fileNames));
    }

    if (type !== "upload") {
      return NextResponse.json({ error: "Invalid upload request type" }, { status: 400 });
    }

    const strategy = parseUploadConflictStrategy(request.nextUrl.searchParams.get("conflict"));
    if (!strategy) {
      return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
    }

    let formData: FormData;
    try {
      formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      throw error;
    }
    const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
    if (files.some((file) => file.size > MAX_UPLOAD_FILE_BYTES)) {
      return NextResponse.json({ error: "Each upload must be 25MB or smaller" }, { status: 413 });
    }
    if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
      return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
    }
    const fileNames = files.map((file) => file.name);
    const validationError = validateUploadFileNames(fileNames);
    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: 400 });
    }

    const inspection = inspectUploadTargets(directory, fileNames);
    if (strategy === "error" && inspection.conflicts.length > 0) {
      return NextResponse.json({
        error: "One or more files already exist",
        conflicts: inspection.conflicts,
        nonReplaceable: inspection.nonReplaceable,
      }, { status: 409 });
    }

    const conflictSet = new Set(inspection.conflicts);
    const nonReplaceableSet = new Set(inspection.nonReplaceable);
    const uploaded: string[] = [];
    const skipped: string[] = [];
    const errors: Array<{ name: string; error: string }> = [];

    for (const file of files) {
      const destination = path.join(directory, file.name);
      if (conflictSet.has(file.name) && strategy === "skip") {
        skipped.push(file.name);
        continue;
      }
      if (conflictSet.has(file.name) && nonReplaceableSet.has(file.name)) {
        errors.push({ name: file.name, error: "Cannot replace a directory or symbolic link" });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = Buffer.from(await file.arrayBuffer());
      } catch (error) {
        errors.push({ name: file.name, error: error instanceof Error ? error.message : String(error) });
        continue;
      }

      const overwrite = conflictSet.has(file.name);
      const temp = path.join(directory, `.cuelo-upload-${process.pid}-${randomUUID()}.tmp`);
      if (overwrite) {
        try {
          fs.writeFileSync(temp, bytes, { flag: "wx" });
          fs.renameSync(temp, destination);
          uploaded.push(file.name);
        } catch (error) {
          try {
            fs.unlinkSync(temp);
          } catch {
            // The temp file was never created or was already renamed.
          }
          errors.push({ name: file.name, error: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }

      try {
        fs.writeFileSync(temp, bytes, { flag: "wx" });
        try {
          fs.linkSync(temp, destination);
        } catch (linkError) {
          if (!isUnsupportedLinkError(linkError)) throw linkError;
          // No hard links on this filesystem: remove the temp file and write
          // the destination exclusively, refusing concurrent writers.
          fs.unlinkSync(temp);
          writeExclusiveFile(destination, bytes);
          uploaded.push(file.name);
          continue;
        }
        try {
          fs.unlinkSync(temp);
          uploaded.push(file.name);
        } catch (cleanupError) {
          errors.push({
            name: file.name,
            error: `Uploaded file, but temporary file cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          });
        }
      } catch (error) {
        try {
          fs.unlinkSync(temp);
        } catch {
          // The temp file was never created or was already committed.
        }
        errors.push({ name: file.name, error: error instanceof Error ? error.message : String(error) });
      }
    }

    return NextResponse.json(
      { uploaded, skipped, errors },
      { status: errors.length > 0 ? 207 : 200 },
    );
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
