import { useCallback, useEffect, useRef, useState } from "react";
import type { UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import { acquireCredentialAction, redeemCredentialReset, ResourceClientError, setCredentialEnabled, type UsageReport } from "@/lib/hanse-resource-client";
import { resetErrorFeedback, resetFeedback } from "./reset";
import type { CredentialActionKind, CredentialFeedback, Translate } from "./types";

/** Account toggle and saved-reset actions with their pending/feedback state; aborts in-flight work on unmount. */
export function useCredentialActions(usage: UsageSnapshotController, t: Translate) {
  const [pendingActions, setPendingActions] = useState<Map<number, CredentialActionKind>>(() => new Map());
  const [feedbackByCredential, setFeedbackByCredential] = useState<Map<number, CredentialFeedback>>(() => new Map());
  const credentialControllersRef = useRef<Set<AbortController>>(new Set());
  const pendingCredentialIdsRef = useRef<Set<number>>(new Set());

  useEffect(() => () => {
    for (const controller of credentialControllersRef.current) controller.abort();
  }, []);

  const reloadUsage = useCallback(() => usage.refresh(), [usage]);

  const toggleCredential = useCallback(async (report: UsageReport) => {
    if (!Number.isSafeInteger(report.credentialId) || (report.credentialId as number) <= 0) return;
    const credentialId = report.credentialId as number;
    const release = acquireCredentialAction(pendingCredentialIdsRef.current, credentialId);
    if (!release) return;
    const controller = new AbortController();
    credentialControllersRef.current.add(controller);
    usage.setPaused(true);
    setPendingActions((current) => new Map(current).set(credentialId, "toggle"));
    setFeedbackByCredential((current) => {
      const next = new Map(current);
      next.delete(credentialId);
      return next;
    });
    try {
      await setCredentialEnabled(credentialId, report.disabled === true, { signal: controller.signal });
      const refreshed = await reloadUsage();
      if (!controller.signal.aborted) {
        setFeedbackByCredential((current) => new Map(current).set(credentialId, {
          tone: "status",
          message: refreshed.status === "fresh"
            ? `계정을 ${report.disabled ? "켰습니다" : "껐습니다"}.`
            : "계정 설정 저장됨 · 표시 상태 새로고침 실패.",
        }));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const uncertain = error instanceof ResourceClientError
          && (error.kind === "timeout" || error.outcomeUnknown);
        setFeedbackByCredential((current) => new Map(current).set(credentialId, uncertain
          ? { tone: "error", message: "적용 여부 확인 필요 — 새로고침으로 계정 상태를 확인하세요." }
          : { tone: "error", message: `계정 전환 실패: ${error instanceof Error ? error.message : String(error)}` }));
      }
    } finally {
      credentialControllersRef.current.delete(controller);
      release();
      usage.setPaused(pendingCredentialIdsRef.current.size > 0);
      setPendingActions((current) => {
        const next = new Map(current);
        next.delete(credentialId);
        return next;
      });
    }
  }, [reloadUsage, usage]);

  const resetCredential = useCallback(async (report: UsageReport, creditId: string) => {
    if (!Number.isSafeInteger(report.credentialId) || (report.credentialId as number) <= 0) return;
    const credentialId = report.credentialId as number;
    const release = acquireCredentialAction(pendingCredentialIdsRef.current, credentialId);
    if (!release) return;
    const controller = new AbortController();
    credentialControllersRef.current.add(controller);
    usage.setPaused(true);
    setPendingActions((current) => new Map(current).set(credentialId, "reset"));
    setFeedbackByCredential((current) => {
      const next = new Map(current);
      next.delete(credentialId);
      return next;
    });
    try {
      const result = await redeemCredentialReset(credentialId, creditId, { signal: controller.signal });
      const feedback = resetFeedback(result, t, report.provider);
      const refreshed = await reloadUsage();
      if (result.ok && !result.consumedCreditIds?.length) {
        const updatedReport = refreshed.status === "fresh"
          ? refreshed.data.reports.find((item) => item.credentialId === credentialId)
          : undefined;
        const remaining = updatedReport?.savedReset?.availableCount;
        feedback.message = typeof remaining === "number"
          ? `리셋 사용함 · 남은 리셋 ${remaining}개`
          : "리셋 사용함 · 남은 개수를 확인하지 못했습니다.";
      }
      if (!controller.signal.aborted) {
        setFeedbackByCredential((current) => new Map(current).set(credentialId, feedback));
      }
    } catch (error) {
      const outcomeNeedsReadback = error instanceof ResourceClientError
        && (error.outcomeUnknown || error.kind === "timeout");
      if (outcomeNeedsReadback && !controller.signal.aborted) {
        await reloadUsage();
      }
      if (!controller.signal.aborted) {
        setFeedbackByCredential((current) => new Map(current).set(credentialId, resetErrorFeedback(error)));
      }
    } finally {
      credentialControllersRef.current.delete(controller);
      release();
      usage.setPaused(pendingCredentialIdsRef.current.size > 0);
      setPendingActions((current) => {
        const next = new Map(current);
        next.delete(credentialId);
        return next;
      });
    }
  }, [reloadUsage, usage, t]);

  return { pendingActions, feedbackByCredential, toggleCredential, resetCredential };
}
