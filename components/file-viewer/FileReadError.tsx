import { ActionButton } from "@seed-design/react";
import { useI18n } from "@/hooks/useI18n";

export function FileReadError({ label, request }: {
  label: string;
  request: { lastError: Error | null; loading: boolean; retry: () => void };
}) {
  const { t } = useI18n();
  if (!request.lastError) return null;
  return (
    <div role="alert" aria-busy={request.loading}
      style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: 8, padding: 12, color: "var(--danger)", fontSize: 13 }}>
      <span>{label}</span>
      <span style={{ fontSize: 12, color: "var(--text-dim)", overflowWrap: "anywhere" }}>{request.lastError.message}</span>
      <ActionButton variant="neutralWeak" size="small" disabled={request.loading} onClick={event => {
        // The button disappears on success. Keep subsequent keys in the active file.
        event.currentTarget.closest<HTMLElement>(".file-viewer-shell")?.focus({ preventScroll: true });
        request.retry();
      }}>
        {request.loading ? t("i18n.loading") : t("files.retry")}
      </ActionButton>
    </div>
  );
}
