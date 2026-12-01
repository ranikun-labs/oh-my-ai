# 채팅 F1 예시 — RPL-119

> 이 예시는 채팅 기본 F1(30초 안에 파악) 형식을 보여준다. 사실은 [같은 역사적 스냅샷의 정본 예시](f1-report-rpl119.md)에서만 가져왔다. 정본 보고서가 아니며 advisory checker를 통과했다고 주장하지 않는다.

## 🔴 1. 막힌 것/Owner 결정 (결정마다 1줄)
- 원격 publication: 이 후보를 원격에 올리는 일은 아직 승인되지 않았다. 승인하시면 기존 RPL-119 Source 절차에 따라 branch/PR handoff를 준비합니다. (되돌리기: 해당 없음, 아직 게시하지 않음)
- Source Merge: 막힘. Required CI와 fixed-head 독립 Review가 NOT_RUN이라 병합 승인을 아직 요청할 수 없다. 두 결과가 끝난 뒤 기존 Owner Merge Gate 승인을 따로 요청한다. (되돌리기: 병합 전이라 해당 없음)

## 🟡 2~3. 다음 순서
| # | 할 일 | 상태·누가 |
|---|---|---|
| 2 | exact-base와 diff를 재확인하고 승인된 branch/PR handoff 준비 | NOT_RUN · 원본 문서 재확인과 branch/PR 준비 담당 |
| 3 | Required CI와 fixed-head 독립 Review 실행 | NOT_RUN · 담당 작업 배정 전 |

## 기능 요약 (표)
| 기능명 | 사용 가능 범위 | Gate 상태 | 다음 목표 |
|---|---|---|---|
| RPL-119 F1 보고 체커 (정본 형식 검사) | 로컬 Node 22/24 fixture에서 보고서 필드 46/46, 구조 48/48, Skill 호출 패턴 49/49, 기존 라우터 호환 2/2 통과. 지원 Runtime에서의 Native 발견·호출은 NOT_RUN | Native Test: PASS(로컬 fixture만) · CI: NOT_RUN · Independent Review: NOT_RUN · Runtime E2E: NOT_RUN · Owner Gate: PENDING | 후보를 기존 RPL-119 Source 절차로 이행 |

체커는 보고서의 보이는 구조와 필드만 확인하며 사실의 진실성은 확인하지 않는다. 이 로컬 후보는 설치, Native Runtime 적용, 배포를 하지 않았다.

## ⚪ 나중에
- Child-process cross-CWD fixture: sandbox `spawnSync` `EPERM`으로 NOT_RUN. 직접 `/tmp` shell probe는 통과했다.
- 정본 advisory checker: NOT_RUN. 이 예시는 정본 보고서가 아니다.

---
지금 정하실 것은 1개입니다. 원격 publication 승인 여부를 정해 주시면 진행합니다. Source Merge 승인은 CI와 독립 Review가 끝난 뒤 따로 요청합니다.
