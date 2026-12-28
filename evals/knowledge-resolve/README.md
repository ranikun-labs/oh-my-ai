# 조회 품질 평가 세트 (knowledge resolve)

- 목적: `ohmyai knowledge resolve` 조회 품질 개선 전후를 같은 23문항으로 비교한다.
- 문항: `eval-set.json` (23문항. 문항·기대 문서·기대 상태를 바꾸면 기준점을 다시 세운다.)
- 기준점: `baseline-2026-12-21.md` (PASS 16 / PARTIAL 6 / FAIL 1, 기준 SHA 1e1dd192, 재측정 30659b9e에서 동일)

## 재실행 방법
1. oh-my-ai를 비교할 커밋에 맞춘다.
2. docs 클론 부모 디렉터리를 정한다. 클론 경로는 `<루트>/<레포 id>`여야 한다.
   필요한 클론: `harness-foundation-docs`, `shared-ai-architecture`, `carelog-architecture`, `finance-harness-architecture` (`config/knowledge-repos.json` 등록 4개).
3. 실행 (CI에서 실행하지 않는다):
   - `node evals/knowledge-resolve/run-eval.mjs --root <루트> --out <결과 디렉터리>`
   - 또는 `OHMYAI_EVAL_ROOT=<루트> node evals/knowledge-resolve/run-eval.mjs --out <결과 디렉터리>`
   - `eval-set.json`은 고치지 않는다. 러너가 실행 시 문항의 `--root /home/user` 값만 `<루트>`로 바꾼다.
   - 문항 Q19는 의도적으로 없는 경로를 쓰므로 바뀌지 않는다.
4. 결과를 낸 docs 레포가 하나도 없는 문항(코어가 `unreachable`·`remote_mismatch`·`drift` 등으로 모든 레포를 제외한 경우)이 있으면 러너가 WARN을 내고 종료 코드 1로 끝난다(`--allow-unreachable`로만 우회). 이 실행 결과는 기준점과 비교하지 않는다. 클론 위치·설정을 고친 뒤 다시 실행한다. `offline`·`stale_clone`은 로컬 기준 결과가 있으므로 실패가 아니고 NOTE로만 표시한다.
5. 결과 디렉터리의 stdout을 기대값과 대조해 PASS/PARTIAL/FAIL을 기록한다. 판정 기준은 baseline 문서의 "판정 기준"을 따른다.
6. 실행 중 resolver가 docs 레포에 `git fetch`를 하므로 원격 추적 ref가 갱신된다. 작업 파일은 바뀌지 않는다.

## 재현 실행 (잠금 SHA, RPL-574)
1. `docs-lock.json`에 docs 4개 레포의 커밋 SHA가 적혀 있다. 원본 클론(`<루트>/<레포 id>`)을 바꾸지 않는다.
2. 잠긴 SHA로 임시 루트를 만든다(원본은 읽기만 하고, 네트워크 fetch도 없다):
   - `node evals/knowledge-resolve/prepare-docs-root.mjs --src <루트> --out <빈 임시 디렉터리>`
   - 잠긴 SHA가 원본 클론에 없으면 "클론에 없다" 오류로 끝나고 아무 것도 만들지 않는다.
   - 원본 클론은 shallow(얕은 클론)가 아니어야 한다. 얕은 원본으로 만든 임시 루트는 이력이 끊겨 있다. 임시 루트를 다시 `--src`로 재사용하지 않는다(얕은 임시 루트에서 다시 만들면 실패한다). 잠긴 커밋의 파일 내용은 온전하므로 이 제약이 점수에 영향을 주지는 않는다.
3. 23문항 또는 보충 세트를 임시 루트로 실행한다(항상 `--offline`):
   - `node evals/knowledge-resolve/run-eval.mjs --root <임시 루트> --offline --lock-check --out <결과 디렉터리>` (`--lock-check`는 선택. 재지정 루트 문항이 조회한 레포 전체를 잠금과 대조하고 `resolved-sha.json`을 남긴다)
   - `node evals/knowledge-resolve/run-supplement.mjs --root <임시 루트> --out <결과 디렉터리>`
4. `run-supplement.mjs`는 문항이 조회한 레포 중 하나라도 resolver가 본 manifest SHA가 잠금과 다르거나 대조할 수 없으면(접근 불가 등) `lock-mismatch.json`을 쓰고 종료 코드 1로 끝난다. 재현 결과는 전 레포가 잠금과 일치해야 한다.
5. 보충 세트의 `scorecard.json`은 시간·경로 없이 결정적으로 만들어진다. 같은 임시 루트에서 두 번 실행해 파일을 비교하면 된다.

고정 정보: oh-my-ai는 실행한 커밋 SHA를, docs는 `docs-lock.json` SHA를 같이 적는다. `scorecard.json`의 `oh_my_ai_sha`·`docs_lock`이 그 기록이다.

## 보충 세트 (eval-set-supplement.json, RPL-574)
- 목적: 기존 23문항이 거의 다루지 않는 두 유형을 따로 잰다. (a) 검색 대상 필드(id·경로·제목·범위·헤딩) 밖의 본문·머리말에만 답이 있는 질문, (b) 결정 근거·발효 시점을 찾는 질문. 음성 문항은 관련 없는 문서가 섞이는지 본다.
- 문항 8개. 각 문항은 `evidence`에 레포·경로·절 이름을 적는다. 기대값은 실행 전에 정했다.
- 기존 23문항 점수와 합치지 않는다. 같은 점수표에 나란히 더하지 않는다.
- 기준점: `supplement-baseline-2026-12-22.md` (PASS 5 / PARTIAL 0 / FAIL 3 / NOT_RUN 0).

### 채점 규칙 (eval-supplement-lib.mjs와 같다)
- NOT_RUN: resolver가 실행되지 않았거나(종료 코드 ≠ 0, spawn 오류), stdout이 JSON이 아니거나, 문항이 조회한 docs 레포 중 하나라도 ok·offline·stale_clone이 아니다(접근 불가·제외 상태). 일부만 읽힌 결과는 음성 문항을 포함해 채점하지 않는다. NOT_RUN은 PASS·PARTIAL·FAIL과 따로 센다.
- 기대 문서가 있는 문항:
  - PASS: 모든 기대 문서가 맞는 위치·상태(eligibility 또는 제외 사유)로 있고, 금지 문서가 결과에 없다.
  - FAIL: 기대 문서가 하나도 맞지 않는다.
  - PARTIAL: 그 밖(일부만 맞거나, 금지 문서가 결과에 섞였다).
- 음성 문항(기대 문서 0개): PASS는 금지 문서가 결과에 없고, `expect_empty`이면 결과가 0건일 때다. 그 밖은 FAIL.
- PASS는 노이즈(관련 없는 결과 수)를 감점하지 않는다. 노이즈는 점수표의 결과 수로 따로 본다.

## 본문 검색 실험 기록 (2026-12-22, RPL-574)
- 보고된 실험 결과(Owner 지시 요약값, 이 PR에서 재실행하지 않았다): 본문 검색 변형 9개를 시험했다. 개선 문항 0건, 기존 23문항 중 12문항 하락.
- 하락 원인: ADR id(예: ADR-0013)가 다른 문서 본문에 인용된 것이 그 문서 검색에 일치해 노이즈가 됐다.
- id 키워드를 메타데이터(id·제목 필드)에서만 맞추도록 바꾸자 하락이 회복됐다.
- 응답 크기는 +6.7%(바이트 실측). 토큰 비용은 측정하지 않았다(UNKNOWN).
- 이 실험이 증명한 것: 시험한 구현안은 기각한다.
- 이 실험이 증명하지 못한 것: 본문 검색이 전혀 필요 없다는 결론. 기존 세트에서 본문이 필요한 문항은 Q15 하나뿐이라서, 본문 검색의 필요성 자체는 아직 판단할 근거가 부족하다.
- 재검토 조건: 보충 세트에서 개선이 있고, 기존 23문항 하락이 0건이며, 비용을 측정했을 때. 설계 배경은 `docs/architecture/knowledge-mcp-tools.md` §12.6을 본다(이 PR에서 그 문서는 고치지 않았다).
- 본문 후보 명령의 채택 조건 정본은 `docs/architecture/knowledge-mcp-tools.md` §13.3이다.
- Vector DB·임베딩·새 검색 인프라는 승인되지 않았다.
- 분명히 할 점: 재현 가능한 평가 체계를 만든 것과 제품 검색 품질 개선은 다른 일이다. 품질 개선은 아직 이루지 못했다.

## 실제 활용을 볼 때 (RPL-608)
- 조회 명령 사용률(명령을 실행한 비율)과 활용률(찾은 정본을 읽고 결과에 반영한 비율)은 다르다. 명령 실행 수만으로 활용률을 말하지 않는다.
- 1/121은 명령 사용률이다. 121은 한 세션에서 관찰한 하위 AI의 업무 수이며, 설계·계약 근거가 필요했던 업무 수가 아니다.
- 활용률은 측정하지 않았다(UNKNOWN). 파일을 직접 읽었거나 Skill로 찾은 경우는 세지 못했다.

## 단위 테스트 (네트워크·docs 클론 불필요)
- `node scripts/test-knowledge-eval-runner.mjs`: 러너의 루트 재지정과 접근 불가 판정 로직.
- `node scripts/test-knowledge-eval-lock.mjs`: 잠금 형식, 잠금 불일치, 임시 루트 준비(로컬 fixture 저장소로만 검사).
- `node scripts/test-knowledge-eval-supplement.mjs`: 보충 세트 채점기(PASS·PARTIAL·FAIL·NOT_RUN 음성 사례, 결정성, 문항 형식).
