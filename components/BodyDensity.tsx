"use client";

import { useEffect } from "react";
import { useBodyDensity } from "@/lib/body-density";

/** Mirrors the stored body text size onto `<html data-density>`; app/styles/18-density.css reads it. */
export function BodyDensity() {
  const density = useBodyDensity();
  useEffect(() => {
    const root = document.documentElement;
    if (density === "14") root.setAttribute("data-density", "14");
    else root.removeAttribute("data-density");
  }, [density]);
  return null;
}
