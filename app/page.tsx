import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { I18nProvider } from "@/hooks/useI18n";
import { TRANSCRIPT_QUERY } from "@/hooks/agent-session/session-preload";
import { openingScript } from "@/lib/startup-reads";

export default function Home() {
  return (
    <>
      {/* Fetch both before hydration, with the same credentials as import() and fetch(). */}
      <link rel="modulepreload" href="/studio/studio.js" crossOrigin="anonymous" />
      <link rel="preload" href="/studio/studio_bg.wasm" as="fetch" type="application/wasm" crossOrigin="anonymous" />
      <script dangerouslySetInnerHTML={{ __html: openingScript(TRANSCRIPT_QUERY) }} />
      <Suspense>
        <I18nProvider>
          <AppShell entry="studio" />
        </I18nProvider>
      </Suspense>
    </>
  );
}
