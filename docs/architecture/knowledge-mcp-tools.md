# 지식 도구의 MCP 노출: knowledge_resolve·knowledge_init 설계 초안

- 상태: **Draft — 설계 초안.** 구현 승인, 배포 승인, 비밀값 등록 승인, 쓰기 도구 허용 승인이 아니다.
- 작성: 2026-12-08, RPL-357 Writer 세션. 근거 수준: 레포 코드 읽기와 `knowledge resolve` 실행(온라인·오프라인). 실제 GitHub API 호출과 람다 실행은 하지 않았다.
- 범위: 기술 구조만 다룬다. 가격·사업 판단은 공개 레포에 쓰지 않는다.
- 표기: `[코드]` 레포에서 직접 확인, `[추정]` 코드에서 추론, `[UNKNOWN]` 확인 못 함.
- 선행 문서: [`remote-harness-server.md`](remote-harness-server.md) (D3 람다·S3·DynamoDB, D5 기본/고급 모드, §11 인증).

## 1. 결론 (5줄)

1. 목표: Owner(2026-12-08) 요구대로, 하네스 MCP만 연결하면 (a) 새 docs 레포의 지식 구조를 자동으로 세팅하고 (b) 지금 유효한 문서를 찾게 한다. 원칙은 기능을 먼저 로컬 코드로 만들고, 그 다음 MCP에 붙이는 것이다.
2. 지금 `knowledge resolve`/`init`/`check`는 로컬 git 클론과 파일 시스템에 묶여 있어 서버에서 그대로 돌릴 수 없다 `[코드]`.
3. 방안: 판정 코어(목록 → 결과)를 순수 함수로 떼고, 저장소 읽기를 어댑터(로컬 git / GitHub API)로 뺀다. 로컬 CLI의 출력·exit code는 바꾸지 않는다.
4. 첫 도구는 읽기 전용 `knowledge_resolve`다. 고정 커밋 SHA만 읽고, 서버에는 "오프라인 기준" 상태가 없다. `knowledge_init`(쓰기)은 기본 브랜치에 직접 쓰지 않고, 새 브랜치와 PR만 만든다. 쓰기는 읽기가 검증된 뒤로 미룬다.
5. GitHub 권한은 **GitHub App 설치 토큰**을 추천한다(개인 토큰보다 최소 권한·회전·사람 계정 분리에 유리). 단점은 App 생성·설치·키 보관 절차가 생긴다는 것이다.

## 2. 해결할 문제

- 새 docs 레포를 만들 때마다 사람이 `knowledge init`·`manifest`·`check` 셋업을 로컬에서 수동으로 돌린다 `[코드]`(`scripts/lib/knowledge.mjs` `runKnowledge`, 823행).
- 설계 작업 전 "지금 유효한 문서"를 찾으려면 로컬에 docs 레포가 클론되어 있어야 한다 `[코드]`(`knowledge-resolve.mjs` `processRepo`, 231행 — 클론 없으면 `unreachable`).
- 원격 하네스 MCP를 쓰는 클라이언트(Claude 앱·ChatGPT Web 등)는 로컬 CLI를 실행할 수 없다 `[코드]`(`server/README.md` 도구 설명).

## 3. 현재 구조와 서버 재사용을 막는 의존

| 의존 | 위치 `[코드]` | 서버에서 문제 |
|---|---|---|
| `git` 바이너리를 `spawnSync`로 실행 | `knowledge-resolve.mjs` `git()` 68행 | 람다 런타임에 git이 있다고 가정할 수 없다 `[추정: 관리형 Node 런타임에 git 미포함, 확인 필요]` |
| 로컬 클론 경로(`DEFAULT_ROOT` = 상위 디렉터리 기준) | 18행, 373행 | 서버에는 클론이 없다 |
| `git fetch origin <branch>` 후 `origin/<branch>` 읽기 | 262행, 266행 | 서버는 항상 원격 조회가 필요하다 |
| `git read-tree`·`checkout-index`로 임시 트리 추출 | `extractTree` 119행 | 파일 시스템 쓰기와 임시 디렉터리 필요 |
| `os.tmpdir()`에 임시 트리 생성 | 277행 | 람다는 `/tmp`만 쓸 수 있다 `[추정]` |
| `walkMarkdown`이 `fs.readdirSync`로 문서 목록 작성 | `knowledge.mjs` 299행 | 목록은 원격 트리에서 와야 한다 |
| `gitIgnored`가 `git check-ignore`로 `.gitignore` 적용 | `knowledge.mjs` 326행, 333행 | 원격 트리에는 git 명령이 없다. 대체 구현이 필요하다 |
| `planInit`·`applyInit`이 `safeLstat`·`mkdirSync`·`writeFileSync` 사용 | 609행, 671행 | 쓰기 경로는 원격 Git 데이터 API로 바꿔야 한다 |
| `knowledge check`의 `GITHUB_ACTIONS` 주석·step summary | 823행 이후 | 서버 도구에는 필요 없다(CLI 전용 유지) |

확인된 사실: 서버 도구 쪽 코드는 이미 "판정 로직은 복사하지 않고 `scripts/lib`의 함수를 그대로 부른다"는 방식이다 `[코드]`(`server/src/tools/model-policy.mjs` 2행, `tech-hive-check.mjs` 2행). 지식 도구도 같은 방식을 따르되, 입력 소스만 바꾸면 된다.

## 4. 분리 방안

```
[순수 코어]  manifest(문서 목록) + 파일 원천 인터페이스 → 판정 결과
   ├ 입력: listMarkdown(), readFile(path), isIgnored(path)   ← 인터페이스만 안다
   ├ buildManifest / serializeManifest / judge / planInit 의 순수 부분
   └ 출력: 현재 CLI와 같은 JSON 형태 (schema_version 1)

[어댑터 A] 로컬 git   : fs.readdir + git check-ignore + git show <sha>:<path>   (CLI 전용, 현행 동작 유지)
[어댑터 B] GitHub API : git refs → commits → trees(recursive) → blobs, .gitignore 파싱
```

조건: **로컬 CLI의 출력 문자열·exit code·JSON 골든 결과가 한 글자도 바뀌지 않는다.** 이를 위해 리팩터 PR은 기능 변경 없이 기존 테스트와 CLI 출력 스냅샷만 통과시킨다.

어댑터 B의 구현 주의점 `[추정, 구현 때 검증]`:

- Git Trees API의 `truncated: true`는 **실패로 처리**한다(일부만 읽고 "문서 없음"으로 결론 내리지 않는다).
- 트리 항목 mode `120000`(심볼릭 링크)은 건너뛴다. 현재 `walkMarkdown`도 링크를 따라가지 않는다 `[코드]`(299행 이후 주석).
- `.gitignore` 대체: 루트 파일만 읽고 하위 `.gitignore`는 미지원이면 **fail-closed**(해당 레포 `structure_error`)로 한다. 부분 구현으로 "무시된 문서가 목록에 올라오는" 일을 막는다. 정확한 패턴 호환은 `[UNKNOWN]`.
- 로컬의 `stale_clone`·`offline` 상태는 서버에 없다. 원격 조회가 실패하면 그 레포는 결과에서 빠진다(`unreachable`).

## 5. MCP 도구 계약 초안

### 5.1 `knowledge_resolve` (읽기 전용)

- 입력(추정 스키마): `topic`(문자열, 선택), `repos`(허용 목록 열거형, 선택), `types`(`spec|adr|decision|history`, 기본 전체), `include_draft`(기본 false), `include_partial`(기본 true).
- 로컬 CLI의 `--offline`·`--root` 입력은 **서버 도구에 넣지 않는다**(서버에 클론이 없다).
- 고정 SHA 읽기: 요청 한 건 안에서 (1) 각 레포의 브랜치 헤드를 한 번 조회해 커밋 SHA를 고정하고, (2) 그 SHA에서만 트리·블롭을 읽는다. 한 응답 안에서 SHA가 섞이지 않는다.
- 캐시: 커밋 SHA는 불변이므로 `(레포, 커밋 SHA)`별 판정 결과는 캐시해도 낡지 않는다. 브랜치 헤드 조회는 매번 한다. 이 캐시는 첫 단계에서는 넣지 않는다(미리 넣으면 무효화 규칙이 늘어난다).
- 출력: `coverage[레포].state` = `ok` | `unreachable` | `remote_mismatch` | `manifest_missing` | `drift` | `structure_error`. `verified`는 이번 요청에서 헤드를 실제로 조회해 고정했을 때만 `true`다. `source_sha`를 레포별로 함께 준다.
- 의미 유지: `effective`·`partial`·`uncertain`·`draft`·`excluded`와 "결과 없음 ≠ 문서 없음" 문구를 CLI와 같게 유지한다 `[코드]`(`knowledge-resolve.mjs` `NOTE` 19행, `judge` 164행).
- 실패 시 응답: 레포 하나가 실패해도 나머지 레포 결과는 준다. 실패 레포는 `coverage`에 이유를 남기고 결과에서 뺀다(fail-closed).

### 5.2 `knowledge_init` (쓰기: 새 브랜치 + PR만)

- 입력: `repo`(허용 목록 열거형), `base`(기본 `main`으로 고정, 입력 없음 권장).
- 출력: `action` = `created_pr` | `existing_pr` | `no_change`, `pr_url`, `branch`, `planned_actions`(생성 예정 경로와 `manual` 항목).
- 동작: (1) 기본 브랜치 헤드 SHA를 고정 → (2) `planInit`의 순수 부분으로 계획 → (3) `create`가 없으면 `no_change` → (4) 브랜치명을 결정적으로 만든다(예: `knowledge-init/<짧은 SHA>-<계획 내용 해시>`) → (5) Git Data API로 blob·tree·commit을 만들고 ref를 생성 → (6) PR 생성.
- 멱등성: 같은 입력이면 같은 브랜치명이다. ref 생성이 "이미 있음"으로 실패하면 같은 head의 열린 PR을 찾아 `existing_pr`로 돌려준다. 열린 PR이 없으면 실패로 보고한다(자동 재생성 금지).
- 금지: 기본 브랜치 직접 쓰기, force push, PR 자동 병합, `manual` 항목 자동 작성(현행 `planInit`도 README 첫 줄은 덮어쓰지 않는다 `[코드]` 645행).
- 동시 init: 두 요청이 같은 계획을 만들면 같은 브랜치명 → 두 번째는 `existing_pr`. 다른 계획이면 다른 브랜치가 생기므로, 이 경우는 Owner가 두 PR 중 하나를 닫아야 한다. 이를 막으려면 레포별 직렬화(DynamoDB 조건부 쓰기 잠금)가 필요하다. `[추정: 1차에서는 직렬화 없이 두고 PR 수 상한으로 막는다]`.

## 6. GitHub 권한 방식 비교와 추천

| 항목 | A. GitHub App 설치 토큰 (추천) | B. Fine-grained PAT |
|---|---|---|
| 권한 범위 | 설치 시 고른 레포에만, 권한을 contents:read(resolve)·contents:write+pull_requests:write(init)로 나눈다 | 토큰 만든 사람의 권한 범위. 레포 선택은 가능하나 사람 계정에 묶인다 |
| 수명 | 설치 토큰은 짧다(공식 문서 기준 약 1시간 `[UNKNOWN: 구현 전 재확인]`) | 만료일을 길게 잡기 쉽다 |
| 회전 | 키(개인 키) 교체 + 설치 토큰 자동 발급 | 사람이 수동으로 재발급 |
| 테넌트 분리 | 설치 단위로 나뉜다 | 한 사람의 토큰이 여러 레포를 본다 |
| 비용·운영 | App 생성·설치, 개인 키를 Secrets Manager에 보관 | 토큰 하나 보관. 단순하다 |
| 감사 | App 이름으로 기록된다 | 사람 계정으로 기록되어 자동화와 구분이 어렵다 |

**추천: A (GitHub App).** 이유: 최소 권한을 레포 단위로 나누고, 짧은 수명 토큰이 노출 피해를 줄이며, 사람 계정에 묶이지 않는다. 버리는 것: 설정이 늘고(App 생성·설치 승인이 Owner 결정이 된다), 개인 키 보관 절차가 생긴다. PAT는 시범을 빠르게 하는 장점이 있지만, 사람 계정 의존과 수동 회전 때문에 쓰기 도구(init)에는 쓰지 않는다.

비밀값 보관: 개인 키는 AWS Secrets Manager에 두고 람다 실행 역할에 해당 시크릿 읽기만 준다(쓰기 권한 없음). 로그·응답·오류 문구에 토큰과 키를 넣지 않는다(기존 `lambda.mjs`의 "설정값은 응답·로그에 넣지 않는다" 원칙과 같다 `[코드]`).

## 7. 실패 모드와 동작 (fail-closed)

| 실패 | 동작 |
|---|---|
| GitHub 장애(5xx·연결 실패) | 해당 레포 `unreachable`, 결과에서 제외. 다른 레포는 계속 |
| rate limit(403/429 + 재설정 시각) | 해당 레포 `unreachable`, 재시도 시각을 `warnings`에 남김. 자동 재시도는 1회 이내 |
| 권한 없음(403/404) | `unreachable`, "권한 또는 레포 설정 확인" 문구. "문서 없음"으로 결론 내리지 않는다 |
| manifest drift | 현재 CLI와 같다: `drift`, 결과 제외 |
| 부분 실패 | 레포별 상태를 따로 준다. 한 레포 실패가 전체 실패가 되지 않는다. 단, 응답 전체가 빈 결과일 때는 "모든 레포 실패"를 명시한다 |
| 트리 `truncated` | 그 레포 `structure_error`, 결과 제외 |
| 동시 init | 5.2의 멱등성 규칙. 중복 PR은 상한으로 막는다 |
| 람다 타임아웃 | 응답을 받지 못한 요청은 부분 결과를 "검증됨"으로 표시하지 않는다. 타임아웃 값과 레포 수·문서 수에 따른 지연은 `[UNKNOWN: 실제 측정 필요]` |
| 응답 크기 | 결과가 커지면 잘라내기 규칙이 필요하다. 현재 서버에는 64 KB 제한이 없다(`server/README.md` 현재 한계). 1차에서는 `types`·`topic` 필터로 줄이고 상한을 측정 후 정한다 |

## 8. Owner 확인이 필요한 결정

1. GitHub App 생성과 설치 범위(어느 레포, 어떤 권한). **추천: 읽기 권한부터, 쓰기 권한은 init 단계에서 따로 승인.**
2. 개인 키 등록(비밀값). **추천: Secrets Manager, 람다 역할은 읽기만.** 등록 자체가 Owner 확인 대상이다(고정 목록: 비밀값).
3. 쓰기 도구(`knowledge_init`) 허용 범위: 허용 레포 목록, PR 생성까지만 허용할지, 열린 PR 수 상한. **추천: PR까지만, 레포 허용 목록은 현재 4개 중 명시 선택.** 병합은 Owner 확인을 받은 PR에서만 한다.
4. 람다 운영 배포(함수 URL 공개). 기존 D3 단계 4 승인과 묶인다.
5. 테넌트와 사용자 분리: 현재 고정 토큰에는 사용자 정보가 없다. 누가 어떤 레포를 읽을 수 있는지는 로그인(§11)이 붙기 전까지 정할 수 없다 `[UNKNOWN]`. **추천: 1차는 단일 테넌트(고정 허용 목록 4개)로 두고, 로그인 뒤에 레포 권한을 나눈다.**

## 9. 단계별 구현 계획 (각 단계 = PR 1개)

| 단계 | 내용 | 승인 필요 | 검증 |
|---|---|---|---|
| 1 | 순수 코어 분리 리팩터. 파일 원천 인터페이스 도입 | 불필요(기능 불변) | 기존 knowledge 테스트, CLI 출력 골든 비교 |
| 2 | GitHub 읽기 어댑터 + `knowledge_resolve` 서버 도구(고정 토큰, 허용 레포 4개) | 단계 2 승인(로컬) | 가짜 GitHub 응답 픽스처로 `truncated`·403·drift·심볼릭 링크 테스트 |
| 3 | 람다에 연결하고 함수 URL에서 확인 | Owner 승인(배포) | 실제 함수 URL NOT_RUN 전까지 "동작 확인됨" 아님 |
| 4 | GitHub App 등록과 읽기 권한 설치 | Owner 승인(권한·비밀값) | 설치 토큰으로 4개 레포 조회 확인 |
| 5 | `knowledge_init` dry-run(계획만 반환) | 쓰기 도구 허용 전 | 계획이 CLI `planInit`과 같은지 비교 |
| 6 | `knowledge_init` apply(브랜치·PR 생성), 멱등성 테스트 | Owner 승인(쓰기 범위) | 같은 입력 2회 → `existing_pr` |
| 7 | 로그인 연결과 사용자별 레포 권한 | §11 출시 차단 항목 선행 | 권한 없는 레포 요청 거부 테스트 |

## 10. 미확인 항목 (UNKNOWN)

- 람다 관리형 Node 런타임에 `git`이 없는지, 있다면 버전. (지금 설계는 git 없이 가능하다고 가정하지 않고 어댑터를 나눈다.)
- GitHub App 설치 토큰의 정확한 수명과 설치 단위 rate limit 값(구현 전 공식 문서 재확인).
- 레포당 문서 수와 블롭 수에 따른 지연·호출 수. 실측 전에는 추정 불가.
- `.gitignore` 패턴의 호환 범위(하위 디렉터리 `.gitignore` 포함).
- `ADR-0003`(Retrieval/Knowledge Runtime Ownership, 온라인 판정으로 유효)의 본문을 읽지 않았다. 지식 런타임을 어디에 둘지에 대한 결정이 이 설계와 충돌하는지 구현 전에 확인해야 한다.
- 응답 크기 상한과 잘라내기 규칙.

## 11. 지금 확인된 사실 (근거)

- `knowledge resolve` 온라인 실행(2026-12-08): 4개 레포 모두 `ok`. 유효 문서: `shared-ai-architecture` ADR-0003, ADR-0008(온라인 판정, verified). 오프라인 실행: 4개 레포 `offline`, 결과에 `(미확인)` 표시.
- 서버 도구 등록 방식: `server/src/app.mjs` `buildTools`(19행), 요청 앞단 검사 `server/src/request-guard.mjs`(Host·Origin·경로·메서드·크기·토큰·한도 순서).
- 서버 경계 검사: `server/` 밖 코드가 `server/`를 import하면 실패한다(`server/README.md` 테스트 절). 서버가 `scripts/lib`를 import하는 방향은 허용된다(기존 model-policy 도구가 그렇게 한다).
- 기존 설계 문서 §10.3 참고: 저장소 본문 조작은 로컬이 맡고, 서버에는 판정용 요약만 보낸다(`remote-harness-server.md` §10.3). 이 설계의 `knowledge_resolve`는 공개 docs 레포 본문을 읽으므로 이 원칙과 충돌하지 않는다. 다만 비공개 docs 레포를 추가하면 다시 검토해야 한다.
