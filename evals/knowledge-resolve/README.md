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

## 단위 테스트
- `node scripts/test-knowledge-eval-runner.mjs`: 러너의 루트 재지정과 접근 불가 판정 로직만 검사한다. docs 클론과 네트워크가 필요 없다.
