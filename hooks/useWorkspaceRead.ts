"use client";

import { useEffect, useMemo, useState } from "react";

type Read<T, R> = (signal: AbortSignal, refresh: R) => Promise<T>;

export function readError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

// The memoized reader identifies the selection. A refresh may keep its last
// successful response, but a different selection never inherits that data.
export function useWorkspaceRead<T, R>(read: Read<T, R> | null, active: boolean, refresh: R) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => active && read ? { read, refresh, attempt } : null, [active, read, refresh, attempt]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    data: T | null;
    error: Error | null;
  }>();

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void request.read(signal, request.refresh).then(data => {
      if (!signal.aborted) setResult({ request, data, error: null });
    }, reason => {
      if (signal.aborted) return;
      setResult(previous => ({
        request,
        data: previous?.request.read === request.read ? previous.data : null,
        error: readError(reason),
      }));
    });
    return () => controller.abort();
  }, [request]);

  const retained = result?.request.read === read ? result : null;
  return {
    loading: request !== null && result?.request !== request,
    error: result?.request === request ? result.error : null,
    // Polling views need to keep the warning with these values until a read succeeds.
    lastError: retained?.error ?? null,
    data: retained ? retained.data : null,
    previous: result?.data,
    retry: () => setAttempt(value => value + 1),
  };
}
