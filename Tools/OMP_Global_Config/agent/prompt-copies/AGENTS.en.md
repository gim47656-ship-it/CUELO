<!-- source-fingerprint: da6e412711018281 -->
# Global Agent Instructions

- Main does ordinary single tasks directly, whatever their size. Use Makers only for independent parallel slices, complex design, or high-risk work; `rule://agent-workflow` is canonical. Dispatch uses the `rule://task-guard` TASK_GUARD/TASK_TITLE format.
- Never change a user-chosen or running model without instruction.
- A completion report states the result, the checks run, and remaining limits and risks. No fixed format; helper models and roles go in the work record. Details: `rule://agent-workflow` "사용자 보고".
