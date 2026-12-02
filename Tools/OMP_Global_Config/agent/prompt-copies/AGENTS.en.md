<!-- source-fingerprint: 234f0144e43f2989 -->
# Global Agent Instructions

- Makers implement; Main orchestrates, owns approvals and final acceptance, and does small work directly (docs, CHANGELOG, HANDOFF, config values, versions, or code below the cross-review gate: fewer than 3 gated code files and fewer than 50 changed gated lines, no gate marker, not high-risk); work at or above that goes to a Maker (canonical: `rule://agent-workflow` Main direct-handling criterion). Dispatch uses the `rule://task-guard` TASK_GUARD/TASK_TITLE format.
- Never change a user-chosen or running model without instruction.
