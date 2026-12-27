import { useLayoutEffect, useMemo, useState } from "react";
import type { StudioAction, StudioFrame } from "@/native/studio/bridge";
import type { AskAnswers } from "../chat-window/ExtensionDialog";
import type { ExtensionAskDialogQuestion } from "@/lib/types";
import { useI18n } from "@/hooks/useI18n";
import type { Agent, SessionChannel } from "./session";
import { pendingQuestion, rendererError } from "./projection";
import { formActivity, formProblem, formResponse } from "./form";

type Answer = Extract<StudioAction, { type: "answer" }>;
type Request = NonNullable<Agent["extensionDialog"]>;
type Response = Parameters<Agent["respondToExtensionUi"]>[1];
type Question = NonNullable<StudioFrame["question"]>;

export function isAnswer(action: object): action is Answer {
  if (!("type" in action) || action.type !== "answer" || !("key" in action) || typeof action.key !== "string"
    || !("id" in action) || typeof action.id !== "string" || !("choice" in action) || typeof action.choice !== "string") return false;
  if (action.choice === "input") return "text" in action && typeof action.text === "string" && !("answers" in action);
  if ("text" in action) return false;
  if (action.choice === "activity" && !("answers" in action)) return true;
  if (action.choice !== "submit" && action.choice !== "activity") return !("answers" in action)
    && (/^option:(0|[1-9][0-9]*)$/.test(action.choice) || ["review", "chat", "cancel"].includes(action.choice));
  if (!("answers" in action) || !Array.isArray(action.answers)) return false;
  for (const row of action.answers) {
    if (!row || typeof row !== "object" || typeof row.id !== "string" || !Array.isArray(row.selected)
      || (row.custom !== undefined && typeof row.custom !== "string")) return false;
    for (const index of row.selected) if (!Number.isSafeInteger(index) || index < 0) return false;
  }
  return true;
}

// Rebuild from the exact questions on screen. Never use option labels, JSON,
// permissions or form values supplied by a generic renderer command.
function validateAnswers(questions: ExtensionAskDialogQuestion[], rows: Answer["answers"]): AskAnswers | null {
  if (!rows || rows.length !== questions.length || !rows.length) return null;
  const selected: AskAnswers["selected"] = Object.create(null);
  const custom: AskAnswers["custom"] = Object.create(null);
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const row = rows[i];
    if (q.id !== row.id || Object.hasOwn(selected, q.id)) return null;
    const indexes = new Set(row.selected);
    if (indexes.size !== row.selected.length || row.selected.some(index => !q.options[index]?.label)) return null;
    const text = row.custom?.trim() ?? "";
    const count = indexes.size + Number(!!text);
    if (!count || (!q.multi && count !== 1)) return null;
    selected[q.id] = [...indexes];
    custom[q.id] = text;
  }
  return { selected, custom };
}

// SDK requests are immutable. A reused ID, a stale overlay closure or an old
// async import must not answer the next request or another conversation.
class Delivery {
  private enabled = false;
  private serializing?: Request;
  private activity = new WeakMap<Request, number>();
  private reports = new WeakMap<Request, ReturnType<typeof formActivity>>();

  constructor(private source: SessionChannel, private session: Agent["activeSessionId"]) {}

  connect(enabled: boolean) {
    this.enabled = enabled;
    return () => { this.enabled = false; this.serializing = undefined; };
  }

  detach(request: Request | null) {
    if (request) this.reports.get(request)?.cancel();
  }

  private owner() {
    const agent = this.source.agent.read();
    return this.enabled && this.session && agent?.activeSessionId === this.session ? agent : null;
  }

  private live(request: Request) {
    const agent = this.owner();
    if (agent?.extensionDialog !== request || request.closed || this.serializing === request
      || (agent.extensionResponse?.id === request.id && agent.extensionResponse.status === "sending")) return;
    if ("expiresAt" in request && request.expiresAt !== undefined) {
      // A timed ask restarts on activity. Only replays carry the new deadline.
      const last = this.activity.get(request);
      const until = last !== undefined && request.timeout ? Math.max(request.expiresAt, last + request.timeout) : request.expiresAt;
      if (!Number.isFinite(until) || until <= Date.now()) return;
    }
    return agent;
  }

  respond = (request: Request, reply: Response) => {
    // Keep a pending trailing snapshot if submission fails. A successful
    // response removes the SDK request, whose layout cleanup cancels it.
    void this.live(request)?.respondToExtensionUi(request, reply);
  };

  notify = (request: Request, data?: string) => {
    const agent = this.live(request);
    if (!agent || (request.method !== "ask" && request.method !== "form") || !request.timeout
      || !Number.isFinite(request.timeout) || request.timeout <= 0) return;
    const now = Date.now();
    if (request.method === "ask" && now - (this.activity.get(request) ?? -Infinity) < 1000) return;
    this.activity.set(request, now);
    // Timed forms use their own throttled editor snapshot. An ask sends no content.
    void agent.sendExtensionCustomInput(request, request.method === "form" && data ? data : "activity");
  };

  custom = (request: NonNullable<Agent["extensionCustomUi"]>, data: string) => {
    const agent = this.owner();
    if (agent?.extensionCustomUi === request && !request.closed) void agent.sendExtensionCustomInput(request, data);
  };

  inbox: Agent["respondToInbox"] = async (request, reply) => {
    const agent = this.owner();
    if (!agent?.inboxQuestions.includes(request) || request.closed || !request.background
      || (request.expiresAt !== undefined && !(request.expiresAt > Date.now()))) return;
    try { await agent.respondToInbox(request, reply); }
    catch (error) { throw new Error(rendererError(error instanceof Error ? error.message : String(error))); }
  };

  async answer(request: Request, question: Question, action: Answer, review: () => void, t: ReturnType<typeof useI18n>["t"]) {
    if (!isAnswer(action) || question.id !== action.id || request.id !== action.id || !this.live(request)) return;
    if (request.method === "form" && question.ask?.form && !request.background) {
      if (action.choice === "cancel") { this.respond(request, { cancelled: true }); return; }
      if (action.choice !== "submit" && action.choice !== "activity") return;
      const data = formResponse(request.form, action.answers);
      if (!data) return action.choice === "submit" ? t("chat.formInvalid") : undefined;
      if (action.choice === "activity") {
        if (!question.ask.timed) return;
        let report = this.reports.get(request);
        if (!report) {
          report = formActivity(payload => this.notify(request, payload));
          this.reports.set(request, report);
        }
        report.change(data);
        return;
      }
      const problem = formProblem(request.form, question.ask.questions, data, t);
      if (problem) return problem;
      this.respond(request, { value: JSON.stringify(data) });
      return;
    }
    if (request.method === "ask" && question.ask) {
      if (action.choice === "activity") { if (!action.answers) this.notify(request); return; }
      if (action.choice === "submit") {
        const answers = validateAnswers(question.ask.questions, action.answers);
        if (!answers) return;
        this.serializing = request;
        let value: string;
        try {
          const { askSubmissionValue } = await import("../chat-window/ExtensionDialog");
          if (this.serializing !== request) return;
          value = askSubmissionValue(request.questions, answers);
        } finally { if (this.serializing === request) this.serializing = undefined; }
        this.respond(request, { value });
        return;
      }
    }
    if (action.choice === "input" && question.input && (request.method === "input" || request.method === "editor")) {
      if (typeof action.text === "string" && (question.input.allowEmpty || action.text.trim())) this.respond(request, { value: action.text });
      return;
    }
    if (!question.choices.some(choice => choice.id === action.choice)) return;
    if (action.choice === "review") { review(); return; }
    if (action.choice === "cancel" && question.escapeCancels) { this.respond(request, { cancelled: true }); return; }
    if (action.choice === "chat" && request.method === "ask") { this.respond(request, { value: JSON.stringify({ kind: "chat" }) }); return; }
    if (request.method === "select") {
      const index = request.options.findIndex((_, i) => action.choice === `option:${i}`);
      if (index >= 0) this.respond(request, { value: request.options[index] });
    }
  }
}

export function useStudioQuestions(state: Agent | null, source: SessionChannel, enabled: boolean) {
  const { t, locale } = useI18n();
  const [review, setReview] = useState<{ request: Request; open: boolean } | null>(null);
  const [failed, setFailed] = useState<{ request: Request; message: string } | null>(null);
  const request = state?.extensionDialog ?? null;
  if (review && review.request !== request) setReview(null);
  if (failed && failed.request !== request) setFailed(null);
  const session = state?.activeSessionId ?? null;
  const host = useMemo(() => new Delivery(source, session), [source, session]);
  useLayoutEffect(() => host.connect(enabled), [host, enabled]);
  useLayoutEffect(() => () => host.detach(request), [host, request]);
  const panel = review?.request === request ? review.request : null;
  const open = !!panel && !!review?.open;
  const question = useMemo(() => request && !open ? pendingQuestion(request, t, locale === "ko") : null, [request, t, locale, open]);
  const delivery = state?.extensionResponse?.id === request?.id ? state?.extensionResponse : null;
  const answer = (action: Answer) => {
    if (!request || !question || !enabled) return;
    setFailed(null);
    void host.answer(request, question, action, () => setReview({ request, open: true }), t)
      .then(message => { if (message) setFailed({ request, message }); },
        () => setFailed({ request, message: t("lazyView.failed") }));
  };
  const panels = state && (panel || state.extensionCustomUi || state.inboxQuestions.length) ? {
    panel, host, open, fold: () => { if (panel) setReview({ request: panel, open: false }); },
    delivery: delivery?.error ? { ...delivery, error: rendererError(delivery.error) } : delivery ?? null,
    inbox: state.inboxQuestions, custom: state.extensionCustomUi,
  } : null;
  return { question, panels, answer, loading: delivery?.status === "sending", error: failed?.request === request ? failed.message : undefined };
}
