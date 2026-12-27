import { historyView } from "@/lib/server/sessions";
import { View } from "@/native/server/engine";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return historyView(req, id, View.Context);
}
