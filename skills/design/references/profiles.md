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
- 사용자 정본이 없으면 검수 판정은 `UNKNOWN`이고, 제작 범위를 대안·와이어로 축소한다. 단, 완성 시안을 명시적으로 요청받으면 SKILL.md §3.4a를 따른다.
- 이 Skill은 규칙을 만들어 주지 않는다. 사용자 정본의 규칙을 찾아 가리키고 적용한다.
- 프로필 기본값은 `external`이다. 결정 규칙은 SKILL.md §0만 정본으로 본다(이 문서는 복제하지 않는다). internal은 §0의 후보 조건(origin host `github.com`, owner `ranikun-labs`)과 고정 URL(`https://github.com/ranikun-labs/design-system.git`) 인증 접근 성공을 모두 만족할 때만 적용한다. 사용자 명시만으로는 받아들이지 않는다.
- 사용자 정본이 다루지 않는 항목, 또는 다른 문서·저장소로 위임한 항목은 `UNKNOWN(정본 미포함 또는 위임: 항목명)`으로 쓴다. Ranikun 정본이나 내부 규칙으로 채우지 않는다.
- external의 판정 키는 `정본 경로 § 절 제목`이다. 사용자 정본에 없는 항목 ID 체계를 만들어 주지 않는다.
- 상태 화면 구분(실제 0건·미연결·로딩·오류)은 SKILL.md §3 규칙을 internal과 같이 적용한다.
