import type { Dispatch, SetStateAction } from "react";
import type { useI18n } from "@/hooks/useI18n";
import type { WorkspaceLayoutAction } from "@/lib/workspace-layout";

/** The shell's translator (`useI18n().t`), handed to the extracted shell parts. */
export type Translate = ReturnType<typeof useI18n>["t"];
export type SetState<T> = Dispatch<SetStateAction<T>>;
export type WorkspaceLayoutDispatch = Dispatch<WorkspaceLayoutAction>;
