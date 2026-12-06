import { useContext, useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { ActionButton } from "@seed-design/react";
import { ComposerAttachContext } from "../ComposerAttachContext";
import { ImageRegionMarker, renderRegionImages } from "../ImageRegionMarker";
import type { Region, Size } from "@/lib/image-regions";
import { MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import { knownToolImageCount, loadToolImageCount, toolImageUrl } from "@/lib/message-display";

/**
 * 도구가 만들거나 확인한 이미지의 썸네일 줄. 개수와 바이트는 세션 기록에서 라우트가 꺼내 준다
 * (초기 기록에는 도구 결과 base64 가 없다). 누르면 원본 크기로 연다.
 */
export function ToolImageStrip({ sessionId, toolCallId }: { sessionId: string; toolCallId: string }) {
  const { t } = useI18n();
  const [count, setCount] = useState(() => knownToolImageCount(sessionId, toolCallId));
  const [zoomed, setZoomed] = useState<number | null>(null);
  const [failed, setFailed] = useState<ReadonlySet<number>>(() => new Set());

  useEffect(() => {
    if (count !== undefined) return;
    let current = true;
    void loadToolImageCount(sessionId, toolCallId).then((loaded) => {
      if (current) setCount(loaded);
    });
    return () => {
      current = false;
    };
  }, [count, sessionId, toolCallId]);

  if (!count) return null;
  const indexes = Array.from({ length: count }, (_, index) => index).filter((index) => !failed.has(index));
  if (indexes.length === 0) return null;
  return (
    <div className="tool-image-strip" data-tool-call-id={toolCallId}>
      {indexes.map((index) => (
        <button
          key={index}
          type="button"
          className="tool-image-thumb"
          aria-label={t("i18n.zoomIn")}
          onClick={() => setZoomed(index)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={toolImageUrl(sessionId, toolCallId, index)}
            alt=""
            loading="lazy"
            draggable={false}
            // 임시 폴더의 생성 파일은 지워질 수 있다. 깨진 그림 아이콘 대신 자리를 비운다.
            onError={() => setFailed((previous) => new Set(previous).add(index))}
          />
        </button>
      ))}
      {zoomed !== null && (
        <ToolImageDialog
          src={toolImageUrl(sessionId, toolCallId, zoomed)}
          fileName={`screen-${toolCallId.slice(-8)}-${zoomed + 1}`}
          onClose={() => setZoomed(null)}
        />
      )}
    </div>
  );
}

const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** 표시할 수 있는 구역 수. 표시한 그림 1장 + 구역마다 자른 그림 1장이 입력창의 이미지 한도 안에 들게 한다. */
const MAX_IMAGE_REGIONS = MAX_ATTACHED_IMAGES - 1;

/**
 * 도구 이미지 확대창. 그림 위를 끌어 고칠 곳을 상자로 표시할 수 있다. 「이 화면 수정 요청」은 표시가 없으면
 * 원본 그림 하나를, 있으면 상자를 새긴 원본 해상도 그림과 구역마다 자른 원본 조각을 붙이고, 구역 위치 설명을
 * 커서 자리에 넣은 뒤 입력창으로 돌아간다(보내지 않는다). 붙일 입력창이 없거나 이미지를 가져오지 못하면 창을
 * 닫지 않고 이유를 보인다.
 */
function ToolImageDialog({ src, fileName, onClose }: { src: string; fileName: string; onClose: () => void }) {
  const { t } = useI18n();
  const attachToComposer = useContext(ComposerAttachContext);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [regions, setRegions] = useState<Region[]>([]);
  const [natural, setNatural] = useState<Size | null>(null);
  // 받는 중인 이미지. 창을 닫거나(세션을 바꿔 창이 사라지는 경우 포함) 다시 누르면 끊고, 늦게 온 결과는 붙이지 않는다.
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    return () => {
      requestRef.current?.abort();
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  const close = () => {
    requestRef.current?.abort();
    onClose();
  };

  const requestEdit = async () => {
    if (!attachToComposer) {
      setError(t("toolImage.noComposer"));
      return;
    }
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setAttaching(true);
    setError(null);
    let files: File[];
    let text: string | undefined;
    try {
      const response = await fetch(src, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const extension = IMAGE_EXT_BY_MIME[blob.type];
      if (!extension) throw new Error(`unsupported ${blob.type}`);
      if (regions.length === 0 || !natural) {
        files = [new File([blob], `${fileName}.${extension}`, { type: blob.type })];
      } else {
        const rendered = await renderRegionImages(blob, regions);
        files = [
          new File([rendered.marked], `${fileName}-marked.png`, { type: "image/png" }),
          ...rendered.crops.map((crop, index) => new File([crop], `${fileName}-region-${index + 1}.png`, { type: "image/png" })),
        ];
        const range = regions.length === 1 ? "1" : `1~${regions.length}`;
        text = [
          t("toolImage.locatorIntro", { range }),
          ...regions.map((region, index) => t("toolImage.locatorRegion", {
            n: index + 1, x: region.x, y: region.y, w: region.w, h: region.h, width: natural.width, height: natural.height,
          })),
        ].join("\n") + "\n";
      }
    } catch {
      if (controller.signal.aborted) return;
      setAttaching(false);
      setError(t("toolImage.loadFailed"));
      return;
    }
    if (controller.signal.aborted || !dialogRef.current?.open) return;
    if (!attachToComposer(files, text)) {
      setAttaching(false);
      setError(t("toolImage.noComposer"));
      return;
    }
    onClose();
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className="tool-image-dialog"
      aria-label={t("toolImage.dialogLabel")}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <ImageRegionMarker
        src={src}
        regions={regions}
        max={MAX_IMAGE_REGIONS}
        onAdd={(region) => setRegions((current) => (current.length < MAX_IMAGE_REGIONS ? [...current, region] : current))}
        onNaturalSize={setNatural}
        regionLabel={(n) => t("toolImage.regionLabel", { n })}
      />
      {/* 안내 줄은 자리를 늘 지킨다. 상자를 그려 안내가 사라져도 창이 다시 가운데로 옮겨 그림이 밀리지 않게 한다. */}
      {error ? (
        <p role="alert" className="tool-image-error">{error}</p>
      ) : (
        <p className="tool-image-hint" data-hidden={regions.length > 0 && regions.length < MAX_IMAGE_REGIONS ? "true" : undefined}>
          {regions.length >= MAX_IMAGE_REGIONS ? t("toolImage.markLimit", { count: MAX_IMAGE_REGIONS }) : t("toolImage.markHint")}
        </p>
      )}
      <div className="tool-image-actions">
        <ActionButton
          variant="neutralSolid"
          size="medium"
          loading={attaching}
          onClick={() => void requestEdit()}
          title={t("toolImage.requestEditHint")}
        >
          {t("toolImage.requestEdit")}
        </ActionButton>
        {/* 표시가 없을 때도 (꺼진 채) 자리를 지켜, 첫 상자를 그릴 때 행동 줄이 줄바꿈되며 그림이 밀리지 않게 한다. */}
        <ActionButton variant="neutralWeak" size="medium" disabled={regions.length === 0} onClick={() => setRegions([])}>
          {t("toolImage.clearMarks")}
        </ActionButton>
        <ActionButton variant="neutralWeak" size="medium" onClick={close}>
          {t("i18n.close")}
        </ActionButton>
      </div>
    </dialog>,
    document.body,
  );
}
