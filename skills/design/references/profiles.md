# 프로필: internal / external

상태: 내부 검증용 · 외부 공개·MCP 등록·활성화는 Owner 승인 전 보류.

| 항목 | internal | external |
|---|---|---|
| 정본 위치 | `ranikun-labs/design-system` (`references/ds-canon-map.md`) | 사용자가 입력으로 준 위치(저장소·폴더·문서 중 하나) |
| 접근 전제 | Ranikun 저장소 접근 가능 | Ranikun 비공개 저장소·패키지 없이 동작 |
| 컴포넌트 라이브러리 | `@ranikun-labs/react-ui` 우선 | 사용자가 지정한 라이브러리. 지정이 없으면 제품 안의 기존 컴포넌트 |
| 정본을 못 읽을 때 | SKILL.md §1 규칙(검수 `UNKNOWN`) | 같음. 추측으로 판정하지 않는다 |
| 내부 정책·개인 설정 | 내부 문서를 따를 수 있다 | 읽지도 인용하지도 않는다 |

## external 경계

- Ranikun 내부 정책, 개인 설정, 비공개 경로, 계정 정보, 자격 증명을 출력·예시·근거에 쓰지 않는다.
- 사용자 정본이 없으면 검수 판정은 `UNKNOWN`이고, 제작 범위를 대안·와이어로 축소한다.
- 이 Skill은 규칙을 만들어 주지 않는다. 사용자 정본의 규칙을 찾아 가리키고 적용한다.
- Skill 호출(사내 작업)은 internal이 기본이다. external 인터페이스 입력으로 들어오면 `profile`이 필수이고, 없으면 묻는다.
