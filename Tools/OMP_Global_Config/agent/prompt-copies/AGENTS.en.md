<!-- source-fingerprint: 14c3c36570308c64 -->
# Global Agent Instructions

- Makers implement; Main orchestrates, owns approvals and final acceptance, and does small work directly (docs, CHANGELOG, HANDOFF, config values, versions, or non-gated code within 2 files and 30 lines); larger work goes to a Maker (canonical: `rule://agent-workflow` Main direct-handling criterion). Dispatch uses the `rule://task-guard` TASK_GUARD/TASK_TITLE format.
- Never change a user-chosen or running model without instruction.
