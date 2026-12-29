# 묶음 생성 상세 (Bundle Create, RPL-286)

이 파일은 SKILL.md의 해당 절 상세다. 승인·중단 조건은 SKILL.md가 우선한다.

## 묶음 생성 (Bundle Create, RPL-286)

여러 티켓을 만들 때는 Jira를 직접 호출하지 말고 단건 프로토콜을 확장한 묶음 경로를 쓴다.
단건 경로와 G3 Target 경로는 그대로이며(기본값 레거시), 묶음은 Target Create를 지원하지 않는다.

```text
bundle_start -> jira.bundle_search_required (묶음 전체 검색 1회)
bundle_search_result -> bundle_preview_required (자식별 유형·Summary·Parent·필수 필드·중복 verdict)
bundle_approval -> jira.create_required (자식 1건씩 순차, bundle_index 포함)
bundle_create_result -> 다음 create_required 또는 종료 보고
```

- 필수 필드(Product·Repository·Area·Assignee·Priority 등)와 Contract 14필드, 하위 작업의 Parent는 Preview 전에 확인한다. 하나라도 비면 검색·Create 전에 중단(Create 0)한다.
- 자식별 중복 verdict가 exact(Parent 일치)면 재사용, similar·unclear·failed면 사람 판단 필요로 그 자식만 Create 0이다. 나머지만 Create한다.
- 묶음 `preview_id`는 정규화한 묶음 전체(자식별 Preview + verdict)의 SHA-256이다. 자식 하나라도 바뀌면 승인이 무효이고, 한 번 쓴 Preview는 재적재해도 다시 승인할 수 없다.
- 첫 실패에서 멈춘다. 결과는 `created`(Key 목록), `failed`(호출 전 거부, 변경 0), `possibly_applied`(모호, 자동 재시도 금지), `not_attempted`, `skipped`로 나눠 보고한다. 다음 실행은 중복 검색부터 시작한다.
- 남은 일: 자식별 병렬 생성, 실패 뒤 계속 진행 정책, Target Create 묶음은 후속이다.
