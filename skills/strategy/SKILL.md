---
name: strategy
description: 전략적 판단·대안 비교 의사결정 지원. /STRATEGY, /전략, "전략적으로 판단", 포지셔닝·경쟁 분석·사업/제품 방향 결정 요청에 사용. 사실 수집만 필요하면 research, 기술 위험 검토면 senior로 안내한다. 단순 사실 조사, 코드 리뷰, 실행 계획만 필요한 요청에는 쓰지 않는다.
metadata:
  source: born-here
  summary: 목표·근거를 바탕으로 전략 대안을 비교하고 추천 1개·성공지표·중단조건까지 정리하는 범용 전략 판단
  routing:
    visibility: optional
    risk_level: low
    task_types:
      - strategic_decision
    triggers:
      - kind: keyword
        values:
          - /STRATEGY
          - /전략
          - 전략적으로 판단
          - 전략 방향
          - 포지셔닝
          - 경쟁 분석
          - 대안 비교
          - 방향 결정
    use_when:
      - 목표와 제약을 놓고 대안을 비교해 방향을 정해야 하는 요청
    do_not_use_when:
      - 단순 사실 조사만 필요한 요청 (research 사용)
      - 코드 리뷰나 기술 위험 검토 (senior 사용)
      - 실행 계획·작업 분해만 필요한 요청
---

# Strategy — 근거를 해석해 방향을 결정한다

## 목적과 경계
- 목적: 흩어진 근거를 해석하고, 대안을 같은 기준으로 비교해 추천 1개와 그 근거·중단조건을 낸다.
- 이 Skill은 SWOT 생성기가 아니다. SWOT은 여러 도구 중 하나일 뿐이며 결론을 대신하지 않는다.
- 개발자 전용이 아니다. 사업·제품·마케팅·운영 판단에도 같은 흐름을 쓴다.
- 신규 Fx나 Core Skill이 아니다. 기존 Library 성격의 판단 보조 Skill이다.
- 이 Skill은 전략 제안을 만들 뿐이다. 구현, 게시, 원격 쓰기, 가격 변경의 승인이 아니다.

## 책임 분리
| 영역 | 담당 | 이 Skill과의 관계 |
|---|---|---|
| 사실 수집·출처 확인 | research | 근거가 부족하면 research를 권유한다 |
| 레퍼런스·기술 자료 보관 | tech-hive | 참고 자료 위치만 연결한다 |
| 해석·대안·결정 | strategy (이 Skill) | 본 대상 |
| 기술 위험·설계 리스크 | senior | 기술 위험이 주제면 senior를 안내한다 |
| 실행 계획·작업 분해 | 별도 계획 흐름 | 추천이 확정된 뒤 넘긴다 |
| 지식 축적·기록 동기화 | 별도 기록 흐름 | Decision Record 저장은 여기서 하지 않는다 |
| 한국어 핵심 정리·보고 | f1·engineering-communication-ko | 결과 전달 형식만 맡긴다 |

- 다른 Skill을 강제로 호출하지 않는다. 필요할 때만 한 줄로 권유하고 승인 후 실행한다.

## 흐름 (8단계)
1. 목표·맥락: 결정할 질문, 목표, 기한, 제약, 되돌리기 어려움을 적는다.
2. 근거 수집: 근거가 부족하면 research 사용을 권유한다. 확인 못 한 항목은 UNKNOWN으로 둔다.
3. 방법·프레임워크 선택: 질문에 맞는 도구만 고른다 ([frameworks.md](references/frameworks.md)).
4. 반대 관점: 추천하려는 쪽이 틀렸을 때의 반가설과 실패 시나리오를 먼저 쓴다.
5. 대안 비교: 같은 기준으로 최소 2개 대안을 비교한다. 현 상태 유지도 대안이다.
6. 판단: 추천 1개, 그 대안이 이기는 이유, 버리는 것의 비용을 쓴다.
7. 실행 방향: 성공지표, 검증법, 중단조건, 재검토 시점을 쓴다. 세부 작업 분해는 하지 않는다.
8. Decision Record (선택): 결정이 확정되면 [templates.md](references/templates.md)의 Decision Record 골격으로 정리한다.

## 분석 모듈 (필요한 것만 고른다)
- S1 Context: 배경과 현재 상태 ([modules.md](references/modules.md))
- S2 Market: 시장 규모·성장·구조
- S3 Competition: 경쟁자 지형과 비교
- S4 Customer: 고객·문제·지불 의사
- S5 Product: 제품 가치와 차별점
- S6 Business: 수익 구조·단위 경제
- S7 Growth: 획득·확장·성장 루프
- S8 Decision: 대안 비교와 판단
- 질문 하나에 모듈 2~4개면 충분하다. 전부 채우는 것이 목표가 아니다.

## 깊이 (결정의 크기와 되돌리기 어려움에 비례)
- QUICK: 되돌리기 쉽고 영향이 작은 결정. 대안 2개, 근거 요약, 추천 1개.
- STANDARD: 팀·예산·고객에 영향이 있는 결정. 모듈 2~4개, 반대 관점, 성공지표·중단조건 포함.
- DEEP: 되돌리기 어렵거나 비용·계약이 큰 결정. 근거 출처 기록, 시나리오 2개 이상, 사전 부검(pre-mortem).
- 모델·추론 강도는 새로 정하지 않는다. 활성 모델 정책([모델 정책](../../instructions/harness.md))을 따른다.

## 품질 규칙 (필수)
- 모든 주장에 라벨을 붙인다: [사실] 출처가 있는 관찰 / [추정] 근거에서 추론 / [가설] 검증이 필요한 가정 / [제안] 우리가 해야 한다고 보는 것 / [승인된 결정] Owner가 확정한 것.
- 출처 없는 수치는 쓰지 않는다. 확인하지 못하면 UNKNOWN으로 쓰고 가설로 낮춘다.
- 자사 편향 금지: 자사에 유리한 근거만 고르지 않는다. 반대 근거를 같은 무게로 적는다.
- 경쟁사 강점과 자사 약점을 숨기지 않는다. 비교표에 반드시 둘 다 나온다.
- 현재 구현과 미래 비전을 구분한다. 아직 없는 기능을 현재 능력처럼 쓰지 않는다.
- 모든 추천에는 성공지표, 검증법, 중단조건(이 신호가 나오면 방향을 바꾼다)을 함께 쓴다.
- 전략 제안은 구현·게시·원격 쓰기의 승인이 아니다. 실행은 별도 승인 후에만 한다.
- 추천은 1개다. 옵션만 나열하고 끝내지 않는다. 근거 없는 동의도 하지 않는다.

## 공개 저장소 주의
- 가격·사업 판단·내부 계획 같은 전략 산출물은 공개 저장소에 커밋하지 않는다.
- 이런 산출물은 승인된 비공개 위치(예: Confluence 등 승인된 비공개 문서 공간)에만 둔다.
- 산출물 추적 정책은 harness 문서 산출물 정책을 따른다.

## 산출물
- Strategy Brief, Competitive Analysis, Product Strategy, Market Research, Business Proposal, GTM, Growth Roadmap, Decision Record, Strategic Review 9종.
- 골격과 필수 칸은 [templates.md](references/templates.md)를 따른다.
- 사례는 [examples.md](references/examples.md)를 본다(민감정보 없는 일반 사례).

## 상시 품질 원칙
- 트레이드오프, 추천 1개, 실패모드, 숨은 비용 같은 공통 품질 기준은 [instructions/harness.md](../../instructions/harness.md)를 참조한다. 이 파일에 복사하지 않는다.

## 출력
- 결론을 먼저 쓴다. 그 다음 근거 라벨별 정리, 대안 비교, 추천, 중단조건, 미확인(UNKNOWN/NOT_RUN과 사유), 다음 행동 순서로 쓴다.
- 채팅 보고는 짧게 쓰고, 길어지면 템플릿 골격으로 나눈다.
