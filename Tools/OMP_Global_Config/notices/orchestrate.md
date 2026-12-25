<!--
`orchestrate` 가 발동한 턴에만 주입되는 내 규칙. 이 파일만 고치면 문구가 바뀐다.
빈 파일이나 주석만 있으면 아무것도 주입하지 않는다. 모델이 읽는 지시문이라 영어로 쓴다.
규칙 본문을 옮겨 적지 않고 upstream 문구와 다른 점과 정본 rule만 적는다(사본은 규칙이 바뀌면 어긋난다).
적용: node patches/apply-notices.mjs  (`node install.mjs setup`이 자동 실행)
-->

House additions. Where they differ from the contract above, these apply:
- The only dispatchable agent is `maker`; ignore mentions of other agents such as `sonic`. This keyword asks for orchestration, not for a minimum number of agents: Main does ordinary single tasks itself and dispatches parallel Makers for two or more independent tracks or large work that would crowd its context, and Makers for complex design or high-risk work (`rule://agent-workflow`). Dispatch format: `rule://task-guard`.
- Main and Makers talk in English: briefs, follow-ups, progress and Maker reports. User-facing replies are Korean in the selected character voice. Keep structural keys, model IDs, code, commands, paths, API names and original errors verbatim.
- A Maker owns its slice end to end: investigation, implementation, rework and the checks of its own change. This replaces "Subagents NEVER verify". When slices share an execution path, build output, cache, DB or profile, Main names one owner for the merged check after they converge.
- Main keeps user dialogue, approvals, scope, routing, final acceptance, `cross_review` resolve and `git_finalize`. It never edits a path a running Maker owns and does not repeat a Maker's check on unchanged input. When a separate Verifier is needed, follow `rule://subagent`.
- Results are delivered automatically. Finish independent work first, then call `wait` without arguments only when everything left depends on a running job; call it again if something else woke it. Never poll or sleep.
- A Maker messages Main only for a blocker, a needed approval, a contract or scope change, evidence Main asked for, or the pre-edit checkpoint of a high-risk brief.
- Browser and screen checks follow `rule://surface-verification-procedure`; never launch Chrome directly or use the user's tabs.
- Legacy sources (`.vb`, `.frm`, `.bas`, `.cfg`, `.csv`, `.resx`) follow `rule://legacy-encoding`.
