# 조회 품질 평가 세트 (knowledge resolve)

- 목적: `ohmyai knowledge resolve` 조회 품질 개선 전후를 같은 23문항으로 비교한다.
- 문항: `eval-set.json` (23문항. 문항·기대 문서·기대 상태를 바꾸면 기준점을 다시 세운다.)
- 기준점: `baseline-2026-12-21.md` (PASS 16 / PARTIAL 6 / FAIL 1, 기준 SHA 1e1dd192, 재측정 30659b9e에서 동일)

## 재실행 방법
1. oh-my-ai를 비교할 커밋에 맞춘다.
2. 문항의 `--root /home/user`는 docs 클론 부모 경로다. 다른 머신이면 `eval-set.json`의 `args`를 로컬 경로로 바꾸고, 바꾼 사실을 결과에 기록한다.
   필요한 클론: `harness-foundation-docs`, `shared-ai-architecture`, `carelog-architecture`, `finance-harness-architecture` (`config/knowledge-repos.json` 등록 4개).
3. 실행: `node evals/knowledge-resolve/run-eval.mjs --out <결과 디렉터리>` (CI에서 실행하지 않는다.)
4. 결과 디렉터리의 stdout을 기대값과 대조해 PASS/PARTIAL/FAIL을 기록한다. 판정 기준은 baseline 문서의 "판정 기준"을 따른다.
5. 실행 중 resolver가 docs 레포에 `git fetch`를 하므로 원격 추적 ref가 갱신된다. 작업 파일은 바뀌지 않는다.
