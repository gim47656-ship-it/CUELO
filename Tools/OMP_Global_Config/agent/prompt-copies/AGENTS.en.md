<!-- source-fingerprint: 77a7d3b4ac281ec6 -->
# Global Agent Instructions

- Main does ordinary single tasks directly, whatever their size. Use Makers only for independent parallel slices, complex design, or high-risk work; `rule://agent-workflow` is canonical. Dispatch uses the `rule://task-guard` TASK_GUARD/TASK_TITLE format.
- Never change a user-chosen or running model without instruction.
- Final report of a task (user format 2026-11-07, restored 2026-12-07), in this order: one-line result → location, evidence, key numbers → per item a short bold title (current behavior, plain cause, checks and numbers, limits) → helper roles → actual model list (children, Makers, cross-reviewers, helper models such as skim/draft; "none" if none) → cleanup and what was kept and why → side effects and next check date → whether the request is complete. Details: `rule://agent-workflow` "사용자 보고".
