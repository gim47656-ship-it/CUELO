import type { NextRequest } from "next/server";
import { handleFileRead } from "@/lib/files-api/read";
import { handleFileUpload } from "@/lib/files-api/upload";

type FileRouteContext = { params: Promise<{ path: string[] }> };

export async function POST(request: NextRequest, context: FileRouteContext) {
  return handleFileUpload(request, context);
}

export async function GET(request: NextRequest, context: FileRouteContext) {
  return handleFileRead(request, context);
}
