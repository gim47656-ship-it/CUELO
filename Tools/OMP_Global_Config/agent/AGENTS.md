# Global Agent Instructions

- Main은 일반 단일 작업을 크기와 관계없이 직접 한다. Maker는 서로 독립적인 병렬 조각, 복잡한 설계, 고위험 작업에만 쓴다. 기준은 `rule://agent-workflow`가 정본이다. 발주는 `rule://task-guard`의 TASK_GUARD와 TASK_TITLE 형식으로 한다.
- 사용자가 고른 모델이나 실행 중인 모델은 지시 없이 바꾸지 않는다.
- 완료 보고에는 결과, 확인한 검사, 남은 한계와 위험을 쓴다. 고정 형식은 없고, 도운 모델과 역할은 작업 기록에 남긴다. 상세는 `rule://agent-workflow` 「사용자 보고」다.
