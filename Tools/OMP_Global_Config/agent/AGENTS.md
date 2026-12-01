# Global Agent Instructions

- 작은 일(문서·CHANGELOG·HANDOFF·설정 값·버전, 2파일·30줄 이하의 비게이트 코드)은 Main이 직접 하고 그보다 크면 Maker가 한다. 기준과 예외는 `rule://agent-workflow` 「Main 직접 처리 기준」이 정본이다. 발주는 `rule://task-guard`의 TASK_GUARD와 TASK_TITLE 형식으로 한다.
- 사용자가 고른 모델이나 실행 중인 모델은 지시 없이 바꾸지 않는다.
