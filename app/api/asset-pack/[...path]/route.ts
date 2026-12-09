import { readFile } from "node:fs/promises";
import { NextResponse } from "next/server";
import { isMissingFileError, resolveAssetPackFile } from "@/lib/asset-pack/asset-pack";
import { CUE_MANIFEST_PATH } from "@/lib/completion-audio";
import { isApiRequestAllowed } from "@/lib/request-security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * `next.config.ts`의 fallback rewrite가 `public/`에 없는 `/audio/...`·`/stickers/...` 요청을 여기로 보낸다.
 * 설치된 에셋팩(`~/.cuelo/asset-pack`)에서 답하고, 팩이 없으면 음성 매니페스트만 204(빈 매니페스트)로
 * 답한다. 브라우저 콘솔에 팩이 없다는 404가 매번 찍히지 않게 하려는 것이다. 그 밖의 파일은 404,
 * 팩이 있는데 읽지 못하면 500.
 */
export async function GET(req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  const { path: segments } = await params;
  try {
    const asset = await resolveAssetPackFile(segments);
    if (asset) {
      return new NextResponse(new Uint8Array(await readFile(asset.file)), {
        headers: { "Content-Type": asset.contentType, "Cache-Control": "public, max-age=0, must-revalidate", "X-Content-Type-Options": "nosniff" },
      });
    }
  } catch (error) {
    // 확인과 읽기 사이에 사라진 파일은 없는 파일과 같다. 팩이 있는데 읽지 못한 경우(권한 등)는 오류로 답한다:
    // 204는 화면에 「팩 없음」이라 알림을 끄게 하므로, 읽기 실패를 204로 바꾸면 안 된다.
    if (!isMissingFileError(error)) return NextResponse.json({ error: "Asset pack unreadable" }, { status: 500 });
  }
  if (`/${segments.join("/")}` === CUE_MANIFEST_PATH) {
    return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-cache" } });
  }
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
