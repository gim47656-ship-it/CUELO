# Global Agent Instructions

- 작은 일(문서·CHANGELOG·HANDOFF·설정 값·버전, 게이트 코드 파일 3개 미만·게이트 줄 50줄 미만이고 marker·고위험이 아닌 코드)은 Main이 직접 하고 그 기준에 닿거나 넘으면 Maker가 한다. 기준과 예외는 `rule://agent-workflow` 「Main 직접 처리 기준」이 정본이다. 발주는 `rule://task-guard`의 TASK_GUARD와 TASK_TITLE 형식으로 한다.
- 사용자가 고른 모델이나 실행 중인 모델은 지시 없이 바꾸지 않는다.
