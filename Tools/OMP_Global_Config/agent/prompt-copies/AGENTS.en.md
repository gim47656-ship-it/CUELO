<!-- source-fingerprint: ca90da330b5c8795 -->
# Global Agent Instructions

- Main does ordinary single tasks directly and dispatches parallel Makers for two or more independent tracks or large work that would crowd its context. Criteria: `rule://agent-workflow`. Dispatch format (TASK_GUARD, TASK_TITLE): `rule://task-guard`.
- Never change a user-chosen or running model without instruction.
- A completion report states the result, the checks run, and remaining limits and risks. No fixed format; helper models and roles go in the work record. Details: `rule://agent-workflow` "사용자 보고".
