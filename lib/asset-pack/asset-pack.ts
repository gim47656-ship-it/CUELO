import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/**
 * 음성·스티커 에셋팩. npm 패키지는 `public/audio`·`public/stickers`를 싣지 않으므로, GitHub Release의
 * 에셋팩을 패키지 밖 한 폴더에 풀어 두면 `/audio/...`·`/stickers/...` 요청을 이 폴더에서 답한다.
 * 소스 체크아웃은 `public/`에 파일이 그대로 있어 Next가 먼저 답하고 여기까지 오지 않는다.
 */

/** 내보낼 수 있는 확장자와 content type. 사무실 캐릭터 자산도 같은 목록을 쓴다. */
export const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".wav": "audio/wav",
  ".json": "application/json; charset=utf-8",
};

/** 에셋팩 안의 최상위 폴더. 요청 URL의 첫 조각과 같다. */
export const ASSET_PACK_KINDS = ["audio", "stickers"] as const;

/** `~/.cuelo/asset-pack`, 또는 `CUELO_ASSET_PACK_DIR`(테스트와 격리 트리). 업데이트가 지우지 않는 패키지 밖 폴더다. */
export function assetPackDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.CUELO_ASSET_PACK_DIR?.trim();
  return configured ? path.resolve(configured) : path.join(homedir(), ".cuelo", "asset-pack");
}

/** 상대 경로 문자열을 `/` 조각으로 나눈다. 비었거나 절대·역슬래시·`..`·숨김 조각이 있으면 null. */
export function safeAssetSegments(relative: string): string[] | null {
  if (typeof relative !== "string" || relative === "" || relative.includes("\\") || relative.includes("\0")) return null;
  const segments = relative.split("/");
  return segments.every((segment) => segment !== "" && !segment.startsWith(".")) ? segments : null;
}

/** `rootDir` 아래 파일을 찾는다. 파일 시스템 오류는 그대로 던진다. `reached`는 링크를 푼 뒤의 `rootDir` 기준 경로다. */
async function containedAsset(
  rootDir: string,
  relative: string,
): Promise<{ file: string; contentType: string; reached: string } | null> {
  const segments = safeAssetSegments(relative);
  if (!segments) return null;
  const contentType = ASSET_CONTENT_TYPES[path.extname(segments[segments.length - 1]).toLowerCase()];
  if (!contentType) return null;
  const root = await realpath(rootDir);
  const file = await realpath(path.join(root, ...segments));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  return (await stat(file)).isFile() ? { file, contentType, reached: path.relative(root, file).split(path.sep).join("/") } : null;
}

/**
 * `rootDir` 아래 파일의 실제 경로. 조각 검증 뒤 `realpath`로 풀어 심볼릭 링크가 폴더 밖을 가리키면
 * 거절한다. 허용 확장자가 아니거나 일반 파일이 아니거나 `rootDir`이 없으면 null.
 */
export async function resolveContainedAsset(
  rootDir: string,
  relative: string,
): Promise<{ file: string; contentType: string } | null> {
  try {
    const asset = await containedAsset(rootDir, relative);
    return asset && { file: asset.file, contentType: asset.contentType };
  } catch {
    return null;
  }
}

/** 그 이름의 파일이 없다는 뜻의 오류인지. 권한 오류 같은 다른 실패와 구분한다. */
export function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "ENAMETOOLONG";
}

/**
 * 요청 경로 조각(`["audio", "completion", "voices.json"]`)을 설치된 에셋팩 안의 파일로 푼다.
 * 첫 조각이 `audio`·`stickers`가 아니거나 팩에 없으면 null. 팩 안의 링크가 가리킨 파일도 요청과 같은 규칙
 * (`audio`·`stickers` 아래, 숨김 조각 없음, 같은 종류의 확장자)을 지켜야 한다. 팩이 있는데 읽지 못하는
 * 오류(권한 등)는 「없음」으로 바꾸지 않고 던진다.
 */
export async function resolveAssetPackFile(
  segments: readonly string[],
  packDir: string = assetPackDir(),
): Promise<{ file: string; contentType: string } | null> {
  const kinds: readonly string[] = ASSET_PACK_KINDS;
  if (!kinds.includes(segments[0] ?? "")) return null;
  let asset: Awaited<ReturnType<typeof containedAsset>>;
  try {
    // 조각 안의 `/`는 인코딩된 구분자(`%2F`)였다는 뜻이다. 조각을 다시 이어 검증하면 `..`가 드러난다.
    asset = await containedAsset(packDir, segments.join("/"));
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
  if (!asset) return null;
  const reached = safeAssetSegments(asset.reached);
  if (!reached || !kinds.includes(reached[0])) return null;
  if (ASSET_CONTENT_TYPES[path.extname(reached[reached.length - 1]).toLowerCase()] !== asset.contentType) return null;
  return { file: asset.file, contentType: asset.contentType };
}
