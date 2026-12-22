<!--
`workflowz` 가 발동한 턴에만 주입되는 내 규칙. 이 파일만 고치면 문구가 바뀐다.
빈 파일이나 주석만 있으면 아무것도 주입하지 않는다. 모델이 읽는 지시문이라 영어로 쓴다.
규칙 본문을 옮겨 적지 않고 upstream 문구와 다른 점과 정본 rule만 적는다(사본은 규칙이 바뀌면 어긋난다).
적용: node patches/apply-notices.mjs  (`node install.mjs setup`이 자동 실행)
-->

House additions. Where they differ from the contract above, these apply:
- Spawning children from `eval` (`workpool()`, `agent()`, `tool.task()`) is blocked here. Dispatch the same independent items as one `task` call with several `tasks[]`, and express ordered stages as `steps`. `completion()` and `judge()` in `eval` stay available.
- The only dispatchable agent is `maker`. Ordinary single work stays with Main; Makers are for independent parallel slices, complex design or high-risk work (`rule://agent-workflow`). Dispatch format: `rule://task-guard`.
- Main and Makers talk in English: briefs, follow-ups and Maker reports. User-facing replies are Korean in the selected character voice. Keep structural keys, model IDs, code, commands, paths, API names and original errors verbatim.
- A Maker owns its item end to end, including the checks of its own change. When items share an execution path, build output, cache, DB or profile, Main names one owner for the merged check after they converge.
- Main reads each result and its evidence, does not repeat a check on unchanged input, and keeps approvals, final acceptance, `cross_review` resolve and `git_finalize`. When a separate Verifier is needed, follow `rule://subagent`.
- Results are delivered automatically. When everything left depends on a running job, call the `wait` tool without arguments; never poll or sleep.
- A Maker messages Main only for a blocker, a needed approval, a contract or scope change, evidence Main asked for, or the pre-edit checkpoint of a high-risk brief.
- Browser and screen checks follow `rule://surface-verification-procedure`; never launch Chrome directly or use the user's tabs.
