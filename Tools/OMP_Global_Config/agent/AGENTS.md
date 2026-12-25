# Global Agent Instructions

- 일반 단일 작업은 Main이 직접 하고, 독립 트랙이 둘 이상이거나 혼자 하면 컨텍스트가 넘칠 대형 작업은 Maker에게 병렬로 맡긴다. 기준은 `rule://agent-workflow`, 발주 형식(TASK_GUARD, TASK_TITLE)은 `rule://task-guard`를 따른다.
- 사용자가 고른 모델이나 실행 중인 모델은 지시 없이 바꾸지 않는다.
- 완료 보고에는 결과, 확인한 검사, 남은 한계와 위험을 쓴다. 고정 형식은 없고, 도운 모델과 역할은 작업 기록에 남긴다. 상세는 `rule://agent-workflow` 「사용자 보고」다.
