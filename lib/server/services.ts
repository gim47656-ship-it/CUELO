// Keep SDK-only modules out of Next's edge build. Service ordering, including
// the dependency between crash recovery and worktree cleanup, lives in Rust.
export const services = {
  async attachments() {
    (await import("../attachment-cleanup")).ensureAttachmentCleanupScheduler();
  },
  async activity() {
    await (await import("../session-busy-state")).ensureSessionBusyStateWriter();
  },
  async wakes() {
    (await import("../push-wakes")).ensurePushWakes();
  },
  async usage() {
    (await import("../services/usage-runtime")).startUsageBackgroundJobs();
  },
  async sidechat() {
    (await import("../services/sidechat-runtime")).startSidechatBackgroundJobs();
  },
  async recover() {
    const { queued } = await (await import("../update-interrupt")).recoverAbruptStop();
    if (queued.length) console.log(`[update-interrupt] abrupt-stop recovery queued ${queued.length} session(s)`);
  },
  async worktrees() {
    await (await import("../session-worktree/runtime")).maintainRecordedSessionWorktrees("startup");
  },
};

export type Services = typeof services;
