"use client";

import type { SessionInfo } from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";
import { SessionItem, type SessionListActions } from "./session-row";

// The 즐겨찾기 section above the project list. Favourites also stay under their project.

export function FavoriteSessionsSection({
  sessions,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  onSelectSession,
  onToggleFavorite,
  actions,
}: {
  sessions: readonly SessionInfo[];
  selectedSessionId: string | null;
  runningSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  onSelectSession: (session: SessionInfo) => void;
  onToggleFavorite: (sessionId: string) => void;
  actions: SessionListActions;
}) {
  const { t } = useI18n();
  if (sessions.length === 0) return null;
  return (
    <>
      <section className="navigator-favorites" aria-labelledby="navigator-favorites-heading">
        <h2 id="navigator-favorites-heading" className="navigator-section-heading">{t("sessionMenu.favorites")}</h2>
        {sessions.map((session) => (
          <SessionItem
            key={session.id}
            session={session}
            isSelected={session.id === selectedSessionId}
            isRunning={runningSessionIds.has(session.id)}
            isUnread={unreadSessionIds.has(session.id)}
            isPinned
            onClick={() => onSelectSession(session)}
            onTogglePin={() => onToggleFavorite(session.id)}
            actions={actions}
          />
        ))}
      </section>
      <h2 className="navigator-section-heading">{t("sidebar.projects")}</h2>
    </>
  );
}
