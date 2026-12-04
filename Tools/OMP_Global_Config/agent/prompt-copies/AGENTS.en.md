<!-- source-fingerprint: f21fabd0ffb853e5 -->
# Global Agent Instructions

- Main does ordinary single tasks directly, whatever their size. Use Makers only for independent parallel slices, complex design, or high-risk work; `rule://agent-workflow` is canonical. Dispatch uses the `rule://task-guard` TASK_GUARD/TASK_TITLE format.
- Never change a user-chosen or running model without instruction.
