import { NextResponse } from "next/server";
import { listHistory } from "@/native/server/engine";
import { HistoryIO } from "@/lib/server/sessions";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    return await listHistory(new HistoryIO(req, ""), req);
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
