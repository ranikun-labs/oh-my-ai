---
name: senior
description: Senior design, contract, and risk review in three modes (Preflight, fixed-base read-only Review, Delta Closure) plus a one-pass Prompt Preflight that corrects a delegated or pasted work prompt before execution. The AI runs Prompt Preflight automatically once before handing a prompt to Codex, a sub-session, or an Agent, without an explicit call. Run Preflight right before an approved development start or delegation; for other design or risk questions, propose invoking it first instead of running it. A self-check by the agent that writes the change is not an independent Review. Also runs on an explicit /senior.
metadata:
  source: born-here
  summary: 시니어 수준 설계·계약·위험을 Preflight·독립 Review·Delta Closure 3모드와 작업 프롬프트 1회 사전 보정(Prompt Preflight)으로 검토
---

# /senior — 시니어 설계·위험 검토

사용자는 `/senior`로 언제든 호출할 수 있다. AI는 승인된 개발 착수·위임 직전의 Preflight와, 위임 프롬프트의 Prompt Preflight(명시 호출 없이 건네기 전 1회)만 바로 실행한다. 그 밖의 설계·위험 검토는 "/senior로 검토할까요?"라고 먼저 제안하고 승인 후 실행한다. AI가 스스로 실행한 검토는 독립 Review로 세지 않는다.

## 입력
- 대상 Repository와 PR 번호 또는 작업 설명
- Base/HEAD 커밋 (Review·Delta 모드에서 필수)
- 이전 Finding 목록 (Delta 모드에서 필수)

## 모드

| 모드 | 목적 | 쓰기 |
|------|------|------|
| Preflight | 실행 전 범위·권한·위험 사전 점검 (위험 작업이면 Prompt Preflight 점검 항목 4의 교훈 조회를 따른다. 설계·착수 전에도 점검 항목 5를 본다) | 없음 (읽기 전용) |
| Review | 고정 Base/HEAD에 대한 독립 검토 (점검 항목 5의 두 질문을 참고하고, 권고면 NOTE로 적는다) | 없음, 원격 쓰기 금지 |
| Delta Closure | 기존 Finding이 새 HEAD에서 닫혔는지 확인 | 없음 |
| Prompt Preflight | 위임·붙여넣기 작업 프롬프트를 실행 전에 한 번 보정 | 없음 (보정 결과는 프롬프트 문안에만 반영) |

- Preflight 판정: `READY` / `CHANGES_REQUIRED` / `BLOCKED` (Prompt Preflight도 같은 판정을 쓴다)
- Preflight(설계를 바꾸는 Review 포함)는 판정 바로 앞에 아래 두 줄을 이 이름 그대로 적는다. 근거는 점검 항목 5다. Prompt Preflight는 설계나 구현을 맡기는 프롬프트일 때만 적는다.
  - `기능 스위치:` 스위치 이름마다 문서에 없는 것(목적·책임 계층·존속 기간·제거 조건. 장애·보안용 차단은 제거 조건 대신 켜고 끄는 조건) 또는 `해당 없음`·`UNKNOWN`
  - `시행일·배포:` 정책 시행일이나 버전이 바뀔 때 재빌드·재배포가 필요한지와 근거 또는 `해당 없음`·`UNKNOWN`
  - 두 줄은 NOTE이며 이것만으로 착수·병합을 막지 않는다.
- Review 심각도: `BLOCKER` / `MAJOR` / `MINOR` / `NOTE`. 심각도를 매기기 전에 변경의 실제 영향(안전 경계 여부)으로 검수 등급을 `instructions/harness.md`의 "린 개발 기본값"에 따라 먼저 정한다. 파일 종류로 정하지 않는다. 도달 가능한 안전 경계 우회는 등급과 무관하게 MAJOR 이상이고, MINOR 상한은 안전 경계를 넘지 않는 advisory·개인 도구 대상 적대적 시나리오에만 적용한다.
- Delta 판정: Finding별 `CLOSED` / `OPEN` / `UNKNOWN`

## Prompt Preflight — 작업 프롬프트 1회 보정

적용 대상: 다른 세션·Worker·Codex·Agent에 위임하려는 프롬프트, 그리고 오너가 다른 AI에 붙여 넣도록 건네는 작업 지시문. AI는 건네기 전에 명시 호출 없이 1회 자동으로 수행한다. 사용자가 `/senior`로 호출해도 같은 절차다. 점검을 마친 프롬프트에는 `Preflight: senior 1회 완료` 줄을 남긴다.

**원칙**
- 1회만 본다. 전체 재조사, 반복 Review, 같은 질문 반복을 하지 않는다. 깊이는 프롬프트 크기와 위험에 비례한다. 사소한 프롬프트는 한 줄 판정으로 끝낸다.
- 보정은 Review가 아니라 착수 전 문안 정리다. 프롬프트의 목표·범위·전제를 고쳐 쓰는 데서 멈춘다.
- 승인 범위를 넓히지 않는다. 새 구현·원격 쓰기·모델 호출 권한은 이 모드로 생기지 않는다. 같은 워크스트림의 후속 프롬프트에도 같은 기준을 적용하되 승인 근거로 쓰지 않는다.

**점검 항목 (짧은 체크리스트)**
1. 목표 적합성: 사용자에게 최종적으로 보일 결과와 지시된 구현 범위가 맞는가.
2. 사실 정합성: 기술 전제, 경로, 티켓, PR, 런타임 지원을 최신 정본(Owner 승인 문서, 현재 코드/HEAD)과 대조했는가. 충돌하면 차이와 근거를 적고 맹목적으로 따르지 않는다.
   - 선택 조회: 설계·아키텍처·계약(API·이벤트·DB·권한)을 근거로 삼는 작업일 때만 `knowledge-resolve` Skill(`ohmyai knowledge resolve`)로 현재 유효 문서를 확인한다. 그 밖의 작업에는 요구하지 않는다. 조회하지 않았거나 실패했으면 NOT_RUN(또는 실패 사유)으로 적고, 조회한 것처럼 쓰지 않는다. 이 지시는 새 권한이나 Gate를 만들지 않는다.
3. 기존 자산 재사용: 기존 기능·스킬·어댑터·계약·검증과 중복되지 않는가.
   - 위임 전에 같은 Jira 키의 작업이 base 브랜치에 이미 있는지 확인한다: `git log origin/<base> --grep <KEY>`.
   - 병합된 PR이 있는지도 키로 검색한다.
   - 있으면 새 Writer를 배정하지 않는다.
   - 대신 정합화(reconcile)·후속 범위로 전환한다.
4. 누락·위험: 권한, 동시성, 실패 복구, 호환성, 비용·사용량, 검증 조건이 빠지지 않았는가.
   - 교훈 조회(아래 작업만, 1회): 차단·권한 규칙, 입력 파서, 생성 파일의 형식·호환성을 바꾸는 작업이면 `knowledge-resolve` Skill의 "지난 검수 교훈 찾기" 절차를 한 번 따른다. 그 밖의 작업은 조회하지 않는다.
   - 검색어는 그 절차의 고정 검색어를 쓴다. 작업 단어(함수·오류 이름)는 본문을 찾지 못해 0건이 될 수 있다. 읽은 문서에서 제목과 `적용 범위`를 훑어 관련 항목만 쓰고, 없으면 거기서 끝낸다.
   - 교훈은 확인할 위험 항목으로만 쓴다. 정본과 현재 코드가 우선이다. 지금도 맞는지 확인한 것만 검증 조건에 넣는다.
   - 조회 실패나 0건은 "교훈 확인 못 함"과 이유로 적는다. "교훈 없음"으로 쓰지 않는다. 이 이유만으로 착수를 막지 않으며 새 권한이나 Gate를 만들지 않는다.
5. 과설계 방지: 더 단순하고 유지보수하기 쉬운 대안이 있는가. 있으면 추천 1개와 버리는 것을 적는다.
   - 기능 스위치를 새로 만들면 목적·책임 계층·존속 기간·제거 조건을 적었는가. 배포와 되돌리기로 되는 일이면 만들지 않는다. 장애·보안용 차단은 제거 기준에서 뺀다.
   - 정책 시행일이나 공개 시점 때문에 재빌드·재배포나 Owner의 수동 전환이 필요한가. 필요하면 기존 정책 버전 관리로 나눌 수 있는지 먼저 본다.
   - 이 두 질문은 설계 권고다. 스위치를 썼다는 이유만으로 착수나 병합을 막지 않는다. 발효된 계약 위반이나 보안·복구 위험이 실제로 있으면 아래 심각도 기준으로 판정한다.
6. 완료 조건: "구현됨"과 "실제로 사용 가능함"을 구분하는 기준이 있는가.
7. AI 실행 효율: 반복 조사, 중복 Review, 불필요한 모델 호출과 컨텍스트를 줄였는가.
8. 병렬 분할·테스트 1회·시간 제한 지시가 있는가: 서로 독립된 작은 작업은 병렬로 나누고, 테스트는 1회만 돌리며, 목표와 중단 시점(시간 제한)을 프롬프트에 적었는가. 없으면 추가한다.

**보정 권한**
- 승인 범위 안의 저위험 공백(검증 조건, 용어, 경로 확인 순서 등)은 메인 세션이 문안에 직접 반영하고 이유를 한 줄 남긴다.
- 제품 목표 변경, 핵심 구현 권한, 보안 계약, 소스 병합, 운영 환경 변경은 보정하지 않고 Owner 결정으로 분리한다. 결정 항목마다 추천안 1개와 이유를 붙여 한 묶음으로 묻는다.
- 복잡하거나 위험한 항목은 적절한 독립 Reviewer를 요청하는 것으로 충분하다. 이 모드에서 직접 독립 Review를 대신하지 않는다.

**출력 (한국어, 이 순서)**
- 발견한 문제
- 보완한 사항과 이유
- 제외한 과설계·중복
- 남은 Owner 결정
- 착수 판정: `READY` / `CHANGES_REQUIRED` / `BLOCKED`

## 심각도·Finding 처리 규칙 (단일 원본 — 다른 Skill은 여기를 참조)

- **BLOCKER**: 진행·병합 자체가 불가능 (예: 빌드 파손, 승인된 게이트 위반).
- **MAJOR**: 다음 4가지만 해당. 안전 경계 우회 / 데이터 손실·덮어쓰기 / 중복 실행·중복 생성 / 거짓 성공(일어나지 않은 일을 성공·PASS로 보고).
- **MINOR**: 그 밖의 실제 결함. 판정·병합을 막지 않는다. PR의 `알려진 한계 / Known limitations`에 기록하고 후속 티켓을 제안한다.
- **NOTE**: 선택적 개선. 백로그만 기록하며 현재 범위에 자동으로 추가하지 않는다.
- MAJOR 수정에는 수정 전 실패·수정 후 통과하는 재현 테스트를 반드시 붙인다.
- Delta 재검토 범위는 이전 BLOCKER/MAJOR의 종결 여부와, 이번 변경이 일으키거나 새로 노출하는 회귀다. 변경되지 않은 경로라도 이번 변경의 영향을 받으면 회귀 검토에 포함한다. 이번 변경과 무관한 기존 결함만 범위 밖 관찰로 기록하며 판정에 영향을 주지 않는다.
- 같은 유형의 Finding이 두 차례 검토 라운드에서 반복되면 건별 패치를 멈추고 테스트 또는 설계 접근을 바꾼다.

## 원칙
- 검토 기준(트레이드오프와 추천 1개, 실패 모드 우선, 증거 없는 단언 금지, 숨은 비용 명시)은 `instructions/harness.md`의 "품질 기준 — 네카라 시니어 실무급"을 따른다. 이 Skill에 복사하지 않는다.
- 이 Skill의 호출 시점과 위치는 상위 Workflow가 정한다. 이 Skill은 특정 Workflow를 전제하지 않는다.
- Preflight에서는 승인된 완료 기준을 충족하는 최소 변경과 위험에 비례하는 검증을 정한다. 근거를 재사용할 때는 대상 변경, 검증 조건, 필수 Gate에 여전히 적용되는지 확인하고 영향받은 근거만 갱신한다. 근거의 대상 HEAD SHA가 현재 대상 HEAD SHA와 같을 때만 재사용하고, 다르면 해당 근거를 재검증한다.
- 반복 집계나 상태 확인은 기존 스크립트·CLI로 처리한다. 필수 검증과 승인까지 충족하면 종결하고, 수락에 영향을 주지 않는 개선은 기존 백로그 후보로 남긴다.
- 같은 세션에서 Writer와 Reviewer를 겸하면 독립 Review를 충족하지 않은 것으로 명시한다. `UNKNOWN`은 실제 세션 분리를 확인할 수 없을 때만 쓴다.

## 출력
- 한국어 F1 형식: 결론 → 근거 → 남은 범위 → 다음 행동
- 각 항목 상태: `PASS` / `FAIL` / `NOT_RUN` / `BLOCKED` / `UNKNOWN`
- 실행하지 않은 검증은 `NOT_RUN`으로 적는다.
