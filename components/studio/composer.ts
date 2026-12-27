import type { StudioAction, StudioFrame } from "@/native/studio/bridge";
import { beginDraftDelivery, getDraft, keepReturnedDraft, recoverDraft, rekeyDraft, restoreDraftSubmission, setDraft,
  type ChatDraftImage, type ChatDraftDocument, type SubmissionOutcome } from "@/lib/draft-store";
import { dispatchSlashSubmission } from "../chat-input/slash-commands";
import { draftImagesToAttachedImages, prepareQueuedSubmission } from "../chat-input/attachments";
import { escapeLiteralMarker, prepareSuperModeSubmission } from "../chat-input/super-mode";
import type { Agent } from "./session";

type Send = Extract<StudioAction, { type: "send" }>;
export type Receipt = NonNullable<StudioFrame["delivery"]>;

export function editDraft(key: string, value: string) {
  const current = getDraft(key);
  setDraft(key, { value, images: current?.images ?? [], documents: current?.documents ?? [] });
}

// A draft belongs to a pane, not to a canvas. Promotion from new:<cwd> to
// the real session id retains edits made during the first request.
export class StudioComposer {
  private tickets = new Map<string, Promise<Receipt>>();
  private pending = 0;
  private editor: string;
  patch?: StudioFrame["draftPatch"];
  private recoveryPatch?: StudioFrame["draftPatch"];
  private swap?: { after: string; rollback: () => void };
  get openingDraft() { return !!this.swap; }
  private queuedFiles?: File[];
  private reading = false;
  private extracting = false;
  private shelfOpen = false;
  superMode = false;
  switching = false;
  commandError?: string;
  mediaGeneration = 0;

  get files() { return this.queuedFiles; }
  get uploading() { return !!this.queuedFiles || this.reading || this.extracting; }
  get showFiles() { return this.shelfOpen; }

  queueFiles(files: File[]) {
    this.queuedFiles = files;
    this.shelfOpen = true;
  }

  takeFiles(files: File[]) {
    if (this.queuedFiles !== files) return false;
    this.queuedFiles = undefined;
    this.reading = true;
    return true;
  }

  finishReading() { this.reading = false; }
  setExtracting(active: boolean) { this.extracting = active; }
  closeShelf() { this.shelfOpen = false; }

  constructor(public key: string) {
    this.editor = key ? getDraft(key)?.value ?? "" : "";
  }

  reconnect(key = this.key) {
    // A new Rune instance starts its ticket sequence at one. Forget old
    // receipts, not a request that is still being delivered by the SDK.
    this.tickets.clear();
    this.key = key;
    this.editor = getDraft(key)?.value ?? "";
    this.patch = undefined;
    this.swap = undefined;
  }

  recover(ticket: string) {
    if (this.uploading || this.swap) return false;
    return recoverDraft(this.key, ticket, rollback => {
      this.superMode = false;
      this.mediaGeneration++;
      this.syncEditor();
      if (this.patch) this.swap = { after: this.patch.after, rollback };
    });
  }

  edited(value: string) {
    if (this.swap) {
      if (value !== this.swap.after) {
        // Restore the old attachment set before applying the newer text.
        this.swap.rollback();
        this.mediaGeneration++;
      }
      this.swap = undefined;
    } else if (this.patch && this.patch === this.recoveryPatch && !value.startsWith(this.patch.after)) {
      // An edit beat a rejected submission's compare-and-set patch.
      const { before, after } = this.patch;
      const prefix = before && after.endsWith(`\n\n${before}`) ? after.slice(0, -before.length - 2) : after;
      keepReturnedDraft(this.key, { value: prefix, images: [], documents: [] });
    }
    this.recoveryPatch = undefined;
    this.editor = value;
    this.patch = undefined;
    editDraft(this.key, value);
  }

  // Native edits arrive without a React update. Only an external SDK edit
  // needs an explicit compare-and-set, so IME text always wins on conflict.
  syncEditor(cursor?: number, recovered = false) {
    if (this.swap) return; // Only Rune's ACK or a competing edit can finish this patch.
    const after = getDraft(this.key)?.value ?? "";
    this.patch = this.editor === after ? undefined : { before: this.editor, after, ...(cursor !== undefined ? { cursor } : {}) };
    this.recoveryPatch = recovered ? this.patch : undefined;
  }

  restore(key: string, text: string, images?: ChatDraftImage[], documents?: ChatDraftDocument[], superMode = false) {
    const current = getDraft(key) ?? { value: "", images: [], documents: [] };
    const media = !!(images?.length || documents?.length);
    if ((key === this.key && (this.swap || (this.uploading && media))) || (text.startsWith("!") && !media && current.value)) {
      // Both sides of a swap still own their text and media until ACK.
      // A late refusal/recall gets its own entry, never part of either side.
      keepReturnedDraft(key, { value: text, images: images ?? [], documents: documents ?? [] });
      return;
    }
    if (restoreDraftSubmission(key, text, images, documents, current) === current || key !== this.key) return;
    if (superMode && !current.value && !current.images.length && !current.documents.length) this.superMode = true;
    if (media) this.mediaGeneration++;
  }

  promote(key: string) {
    if (this.key === key) return;
    rekeyDraft(this.key, key);
    this.key = key;
    this.editor = getDraft(key)?.value ?? "";
    this.patch = undefined;
    this.swap = undefined;
  }

  send(action: Send, state: Agent, current: () => boolean, ko: boolean, takeDraft?: () => void): Promise<Receipt> {
    const seen = this.tickets.get(action.ticket);
    if (seen) return seen;
    const refused = (error: string) => ({ ticket: action.ticket, ok: false, error });
    if (this.swap) return Promise.resolve(refused(ko ? "초안을 여는 중입니다." : "Opening the saved draft."));
    const busy = state.agentRunning || state.bashRunning;
    const saturated = this.pending >= 32 || (this.pending > 0 && !action.queue);
    if (saturated || this.uploading || this.switching || !current() || state.loading || state.modelSwitching || state.isCompacting || state.error
        || action.queue !== busy || (action.queue && !state.agentRunning) || (action.steer && !action.queue)) {
      return Promise.resolve(refused(ko ? "대화 상태가 바뀌었습니다. 다시 확인해 주세요." : "The conversation changed. Check it before sending again."));
    }
    const owner = this.key;
    this.pending++;
    const result = this.submit(action, state, current, ko, takeDraft).catch(() => refused(ko
      ? "전송 여부를 확인하지 못했습니다. 다시 보내기 전에 대화를 확인하세요."
      : "Delivery is uncertain. Check the conversation before retrying."))
      .then(receipt => {
        if (!receipt.ok && this.key === owner) this.syncEditor(undefined, true);
        return receipt;
      }).finally(() => { this.pending--; });
    if (this.tickets.size >= 128) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(action.ticket, result);
    return result;
  }

  private async submit({ ticket, queue, text, steer }: Send, state: Agent, current: () => boolean, ko: boolean, takeDraft?: () => void): Promise<Receipt> {
    const owner = this.key;
    const draft = getDraft(owner);
    if (takeDraft && (draft?.value ?? "") !== text) {
      return { ticket, ok: false, error: ko ? "초안이 바뀌었습니다. 다시 확인해 주세요." : "Draft changed. Check it before sending." };
    }
    const prepared = prepareQueuedSubmission(text.trim(), draftImagesToAttachedImages(draft?.images), draft?.documents ?? [], false);
    if (!prepared) return { ticket, ok: false, error: ko ? "메시지나 첨부 파일을 확인하세요." : "Check the message or attachments." };
    const { message, images, documents } = prepared;
    const slash = message.startsWith("/");
    let outcome: SubmissionOutcome = "unknown";
    let error: string | undefined;
    const dispatch = (prompt: string) => {
      if (!current() || owner !== this.key) throw Error("Conversation changed");
      const prepared = !queue && !slash ? prepareSuperModeSubmission(prompt, this.superMode) : null;
      if (prepared?.consumed) this.superMode = false;
      const body = prepared?.message ?? escapeLiteralMarker(prompt);
      return !queue ? state.handleSend(body, images, documents)
        : slash ? state.handlePromptWithStreamingBehavior(body, steer ? "steer" : "followUp", images, documents)
        : steer ? state.handleSteer(body, images, documents)
        : state.handleFollowUp(body, images, documents);
    };
    const finish = beginDraftDelivery(owner, draft ?? { value: text, images: [], documents: [] });
    this.editor = "";
    this.patch = undefined;
    if (images || documents) {
      this.closeShelf();
      this.mediaGeneration++;
    }
    try {
      // No receipt, even for identical text, owns any subsequent edit.
      takeDraft?.();
      if (slash) {
        let submitted: Promise<SubmissionOutcome> | undefined;
        const handled = await dispatchSlashSubmission(message, state.slashCommands, async command => {
          if (!current() || owner !== this.key) throw Error("Conversation changed");
          return state.handleBuiltinSlashCommand(command);
        }, prompt => { submitted = dispatch(prompt); }, () => {
          error = ko ? "명령을 실행하지 못했습니다. 작업 도구에서 명령과 첨부 파일을 확인하세요."
            : "Command failed. Check the command and attachments in the workspace.";
        }, !!(images || documents), state.loadSlashCommands);
        if (!handled) {
          this.restore(owner, text, draft?.images, documents);
          outcome = "returned";
        } else outcome = submitted ? await submitted : "accepted";
      } else {
        outcome = await dispatch(message);
      }
    } finally {
      // Definitive refusals were returned by the SDK. Unconfirmed requests
      // stay separate, never in the editor or an automatic retry path.
      finish(outcome);
    }
    if (outcome === "accepted") return { ticket, ok: true };
    if (message.startsWith("!") && !images && !documents && !queue) {
      return { ticket, ok: false, error: ko ? "다시 실행하기 전에 셸 기록을 확인하세요." : "Check the shell history before running the command again." };
    }
    return { ticket, ok: false, error: error ?? (outcome === "returned"
      ? ko ? "보내지 못해 초안으로 돌려놓았습니다." : "Message not sent. Your draft was restored."
      : ko ? "다시 보내기 전에 대화에 메시지가 있는지 확인하세요." : "Check the conversation before retrying.") };
  }
}
