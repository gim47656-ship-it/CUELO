"use client";

import { lazy, Suspense } from "react";

interface IconProps { id: string; size: number }

function IconSpace({ size }: IconProps) {
  return <span aria-hidden="true" style={{ display: "inline-block", width: size, height: size, flexShrink: 0 }} />;
}

// Keep the provider names and controls usable even if the optional SVG chunk fails.
const Icon = lazy(() => import("./ProviderIcon").then(
  (icons) => ({ default: icons.ProviderIcon }),
  () => ({ default: IconSpace }),
));

export function ProviderIcon(props: IconProps) {
  return <Suspense fallback={<IconSpace {...props} />}><Icon {...props} /></Suspense>;
}
