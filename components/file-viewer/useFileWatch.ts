"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { getFileApiUrl } from "./file-api";

/** A live tab follows the path even while Git reports deletion. The server watches
 * the parent for a replacement; only leaving the file should close the stream. */
export function useFileWatch(
  filePath: string,
  sourceSessionId: string | null | undefined,
  onChange: (event: MessageEvent<string>) => void,
) {
  const [watching, setWatching] = useState(false);
  const changed = useEffectEvent(onChange);
  useEffect(() => {
    const stream = new EventSource(getFileApiUrl(filePath, "watch", sourceSessionId));
    let version: string | undefined;
    stream.addEventListener("connected", event => {
      if (version !== undefined && version !== event.lastEventId) changed(event);
      version = event.lastEventId;
      setWatching(true);
    });
    stream.addEventListener("change", event => {
      version = event.lastEventId;
      changed(event);
    });
    stream.addEventListener("error", () => setWatching(false));
    return () => stream.close();
  }, [filePath, sourceSessionId]);
  return watching;
}
