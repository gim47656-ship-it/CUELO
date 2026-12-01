# Global Agent Instructions

- 구현은 Maker가 한다. Main은 조율하고 승인·최종 수용을 맡으며 저장소 파일을 쓰지 않는다(`/thin-main off` 세션만 예외). 발주는 `rule://task-guard`의 TASK_GUARD와 TASK_TITLE 형식으로 한다.
- 사용자가 고른 모델이나 실행 중인 모델은 지시 없이 바꾸지 않는다.
