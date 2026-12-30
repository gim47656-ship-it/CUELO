import { useId, type RefObject } from "react";
import { ActionButton } from "@seed-design/react";
import { useI18n } from "@/hooks/useI18n";
import styles from "./ProjectOverview.module.css";

export function ProjectReadError({ message, retry, heading }: {
  message: string;
  retry: () => void;
  heading: RefObject<HTMLHeadingElement | null>;
}) {
  const { t } = useI18n();
  const id = useId();
  return (
    <div className={styles.failure}>
      <span role="alert" id={id}>{message}</span>
      <ActionButton variant="neutralWeak" size="xsmall" aria-describedby={id} onClick={() => {
        // The button disappears on retry. Keep keyboard navigation in this section.
        heading.current?.focus({ preventScroll: true });
        retry();
      }}>
        {t("files.retry")}
      </ActionButton>
    </div>
  );
}
