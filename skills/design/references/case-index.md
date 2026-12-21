# 사례 조회 방법 (비규범, internal 전용 · external이면 적용하지 않는다)

이 파일은 사례 목록을 담지 않는다. 사례를 찾는 방법만 적는다.
정본은 design-system 저장소의 `docs/cases/README.md` 하나다. 사례 목록·분류·상태는 그 파일에서만 읽는다.
사례 목록이나 상태를 이 Skill에 복사하지 않는다. 복사본은 정본과 어긋나 누락을 만든다.

## 1. 정본 HEAD 확인

작업 시작 시 design-system의 최신 HEAD를 먼저 확인하고 전체 SHA를 작업 기록에 남긴다.

- `knowledge-resolve` 스킬을 쓸 수 있으면 그것으로 현재 유효한 정본과 HEAD를 확인한다.
- 쓸 수 없으면 `git ls-remote https://github.com/ranikun-labs/design-system.git refs/heads/main`(또는 `dev`)으로 원격 HEAD를 읽는다. `gh api`로 같은 ref를 읽어도 된다.
- 이 파일이나 SKILL.md에 적힌 SHA는 조회 기준이 아니다. 최신 사례 검색은 항상 위에서 확인한 현재 HEAD로 한다.
- 확인한 HEAD 전체 SHA를 작업 기록(`exploration-log.md`의 "정본 기준")에 쓴다.

## 2. 사례 조회

1. 확인한 HEAD 기준으로 `docs/cases/README.md`를 읽는다. 이 파일이 색인이다.
2. 제품·문제 유형 태그가 맞는 행만 고른다.
3. 고른 사례 파일만 연다. 전체 사례를 한꺼번에 읽지 않는다.
4. 사례의 검증 상태(예: NOT_RUN, 시안 검증, 미적용)는 정본 표기 그대로 인용한다. 다시 해석하거나 "검증됨"으로 바꾸지 않는다.

## 3. 판정 규칙

- 정본 접근 실패, HEAD 확인 실패, 색인 읽기 실패는 `UNKNOWN`이다. "사례 없음"으로 판정하지 않는다.
- 로컬 복사본에 사례가 없다는 이유로 "없음"이라고 쓰지 않는다. 정본을 확인한 뒤에만 "없음"을 말한다.
- 정본 HEAD를 확인했고 `docs/cases/README.md`에 맞는 행이 없을 때만 "관련 사례 없음"으로 적는다. 이때 확인한 SHA를 함께 적는다.
- 사례는 규칙이 아니다. 규범과 계약의 정본은 SKILL.md §1 경로다.

## 4. 사례 등록·보강

- 사례 등록·보강은 SKILL.md §8의 종결 시 1회 판단을 따른다.
- design-system 저장소에 직접 쓰지 않는다. 승인된 제안만 별도 작업으로 반영한다.
