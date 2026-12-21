# 외부 제공 인터페이스 (준비 상태)

상태: 내부 검증용 · 외부 공개·MCP 등록·활성화는 Owner 승인 전 보류. 이 문서는 입출력 계약만 정한다. MCP 서버·마켓플레이스·설치 스크립트·전역 설치에는 등록하지 않았다.

## 입력

| 입력 | 필수 | 설명 |
|---|---|---|
| `profile` | 예 | `internal` 또는 `external` (`references/profiles.md`). internal 입력도 SKILL.md §0 검증(origin 후보 + 고정 URL 인증 접근)을 거치며, 통과하지 못하면 external로 적용한다 |
| `canon_location` | external은 예 | 사용자의 디자인 시스템 위치(경로 또는 저장소). 읽기 가능해야 한다 |
| `canon_map` | 권장 | 사용자 정본 안의 주제별 경로. 주제: 정체성·디자인 철학, 브랜드·Theme·타이포, 컴포넌트·기술 스택, UX Writing·용어·String 규칙, 반응형 텍스트 규칙, 결정·변경 이력. 없는 주제는 정본 목차에서 찾고, 그래도 없으면 해당 항목 `UNKNOWN` |
| `product_context_path` | 권장 | 제품 정책·용어·AI 지침 문서 경로. 못 읽으면 `UNKNOWN` |
| `target_screens` | 예 | 대상 화면 또는 컴포넌트 목록 |
| `viewport_mode` | 예 | 확인할 폭과 Light/Dark 등 모드 |
| `mode` | 예 | `제작`, `검수`, `제작 후 검수` (SKILL.md §2) |

## 출력

- 판정 형식은 `references/verdict-format.md`를 그대로 쓴다.
- 근거는 `references/evidence.md` 틀로 남긴다.
- 정본 위치와 확인한 버전(전체 SHA 또는 문서 날짜)을 기록한다. 읽지 못한 항목은 `UNKNOWN`, 실행하지 못한 확인은 `NOT_RUN`과 이유를 적는다.

## 안전 경계

- 사용자 입력 경로는 읽기 전용으로만 다룬다. 정본에 쓰지 않는다.
- internal 전용 경로·정책을 external 출력에 섞지 않는다.
- 활성화(MCP·배포)와 외부 공개 API는 이 문서의 범위 밖이며 별도 Owner 승인이 필요하다.
