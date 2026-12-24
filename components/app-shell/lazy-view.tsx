"use client";

import { lazy, Suspense, useState, type ComponentType, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

/** An open page can outlive its build: after an update the old chunk is gone and only a reload finds the new one. */
function LoadFailed() {
  const { t } = useI18n();
  return (
    <div role="alert" className="inspector-empty">
      <p>{t("lazyView.failed")}</p>
      <button type="button" onClick={() => window.location.reload()}>{t("lazyView.reload")}</button>
    </div>
  );
}

/** A secondary screen whose code is fetched the first time it renders. A failed fetch stays inside the screen. */
export function lazyView<P extends object>(load: () => Promise<ComponentType<P>>): ComponentType<P> {
  const View = lazy<ComponentType<P>>(() => load().then(
    (view) => ({ default: view }),
    (error) => {
      console.error("[cuelo] a screen failed to load", error);
      return { default: LoadFailed };
    },
  ));
  return function LazyView(props: P) {
    return <Suspense fallback={null}><View {...props} /></Suspense>;
  };
}

/** Mounts its content at the first visit and keeps it mounted, so a hidden view keeps its state. */
export function OnceVisited({ active, children }: { active: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  return visited ? children : null;
}
