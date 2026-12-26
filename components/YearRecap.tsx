"use client";

import { useEffect, useRef } from "react";
import { mountRecap } from "./year-recap";

async function loadRecap() {
  const response = await fetch("/api/recap", { cache: "no-store" });
  if (!response.ok) throw new Error(`RECAP: ${response.status}`);
  return response.json();
}

export function YearRecap() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => mountRecap(host.current!, () => [{ name: "", load: loadRecap }]), []);
  return <div ref={host} style={{ alignSelf: "center", flexShrink: 0 }} />;
}
