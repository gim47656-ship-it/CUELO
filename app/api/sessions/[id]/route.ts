import { NextResponse } from "next/server";
import { editHistory, removeHistory, View } from "@/native/server/engine";
import { HistoryIO, historyView } from "@/lib/server/sessions";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

type Route = { params: Promise<{ id: string }> };

function refuse() {
  return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
}

export async function GET(req: Request, { params }: Route) {
  if (!isApiRequestAllowed(req)) return refuse();
  return historyView(req, (await params).id, View.Detail);
}

export async function PATCH(req: Request, { params }: Route) {
  if (!isApiRequestAllowed(req)) return refuse();
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  try {
    return await editHistory(new HistoryIO(req, (await params).id), req);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

export async function DELETE(req: Request, { params }: Route) {
  if (!isApiRequestAllowed(req)) return refuse();
  try {
    return await removeHistory(new HistoryIO(req, (await params).id), req);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
