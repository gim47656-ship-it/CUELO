import { NextResponse } from "next/server";
import { RunXrayError } from "@/lib/run-xray";

export function listLimit(value: string | null, fallback: number, maximum: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), maximum) : fallback;
}

export function listFailure(error: unknown): NextResponse {
  const status = error instanceof RunXrayError ? error.status : 500;
  return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
}
