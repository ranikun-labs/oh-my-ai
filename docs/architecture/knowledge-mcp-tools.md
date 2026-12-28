# 지식 도구의 MCP 노출: knowledge_resolve·knowledge_init 설계 초안

- 상태: **Draft — 설계 초안.** 구현 승인, 배포 승인, 비밀값 등록 승인, 쓰기 도구 허용 승인이 아니다.
- 예외(절 단위): §12 "원천 계약 v2"는 Owner 승인이다. 12.1 결정 4건은 2026-12-21(RPL-573 코멘트 12042), 12.8 결정 Q1~Q9는 2026-12-22(RPL-573 코멘트 12097)에 승인됐다. 원천 계약 v2 범위의 스키마·코드·테스트 구현은 2026-12-22에 위임됐다. 이 문서 변경은 구현 완료나 배포가 아니다. 아래 두 예외를 뺀 나머지 절은 Draft 그대로다.
- 예외(절 단위): §13 "본문 후보 명령"은 2026-12-28 Owner 승인으로 발효됐다(RPL-608 코멘트 13124).
  - 발효 범위는 명령 계약과 구현 시작이다.
  - 이용자 제공과 기본값 켜기는 승인되지 않았다.
  - 채택 조건(§13.3)은 아직 충족되지 않았다.
  - 명령은 구현됐다. 기본은 꺼짐이고, 이용자에게 제공하기 전이다.
- 예외(읽기 방식): §4 어댑터 B와 §5.1의 압축 묶음 읽기는 같은 날 구현만 승인됐다(RPL-294, 승인 기록은 RPL-608 코멘트 13124). 기본은 꺼짐이고, 켜기는 별도 승인이다.
- 작성: 2026-12-08, RPL-357 Writer 세션. 개정: 같은 날, 독립 검수(PR #347, CHANGES_REQUIRED) 지적 반영.
- 근거 수준: 레포 코드 읽기, `knowledge resolve` 실행(온라인·오프라인), ADR-0009·ADR-0003 제목·해당 절 읽기. 실제 GitHub API 호출과 람다 실행은 하지 않았다.
- 범위: 기술 구조만 다룬다. 가격·사업 판단은 공개 레포에 쓰지 않는다.
- 표기: `[코드]` 레포에서 직접 확인, `[추정]` 코드에서 추론, `[UNKNOWN]` 확인 못 함.
- 선행 문서: [`remote-harness-server.md`](remote-harness-server.md) (D3 람다·S3·DynamoDB, D5 기본/고급 모드, §10.3 저장 경계, §11 인증), ADR-0009 Context Resolver(`shared-ai-architecture`), ADR-0003 Retrieval/Knowledge Runtime Ownership(`shared-ai-architecture`).

## 1. 결론 (5줄)

1. 목표: Owner(2026-12-08) 요구대로, 하네스 MCP만 연결하면 (a) 새 docs 레포의 지식 구조를 자동으로 세팅하고 (b) 지금 유효한 문서를 찾게 한다. 원칙은 기능을 먼저 로컬 코드로 만들고 MCP에 붙이는 것이다.
2. 지금 `knowledge resolve`/`init`/`check`는 로컬 git 클론과 파일 시스템에 묶여 있어 서버에서 그대로 돌릴 수 없다 `[코드]`.
3. 방안: 판정 코어(목록 → 결과)를 순수 함수로 떼고, 저장소 읽기를 어댑터(로컬 git / GitHub API)로 뺀다. 로컬 CLI의 출력·exit code는 바꾸지 않는다.
4. 첫 도구는 읽기 전용 `knowledge_resolve`다. `knowledge_init`(쓰기)은 로그인·사용자별 권한(7단계)과 DynamoDB 잠금이 먼저 있어야 하며, 쓰기 범위는 `knowledge-init/` 접두사 새 ref 생성과 PR 생성까지로 고정한다.
5. GitHub 권한은 **GitHub App 설치 토큰**을 추천한다(개인 토큰보다 최소 권한·회전·사람 계정 분리에 유리). 병합 권한은 주지 않는다.

## 2. 해결할 문제

- 새 docs 레포를 만들 때마다 사람이 `knowledge init`·`manifest`·`check` 셋업을 로컬에서 수동으로 돌린다 `[코드]`(`scripts/lib/knowledge.mjs` `runKnowledge`, 823행).
- 설계 작업 전 "지금 유효한 문서"를 찾으려면 로컬에 docs 레포가 클론되어 있어야 한다 `[코드]`(`scripts/lib/knowledge-resolve.mjs` `processRepo`, 242행 — 클론 없으면 `unreachable`).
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

**무시 여부를 확인하지 못했을 때 (Owner 승인 2026-12-28, RPL-608).** 무시 문서가 결과에 나오지 않게, 무엇을 읽는지에 따라 다르게 다룬다.

- **고정 커밋을 읽는 로컬 조회**(`resolve`, `show`, `candidates`, "검토 중" 목록): 그 저장소를 결과에서 빼고 이유를 표시한다(fail-closed).
  - 상태는 `unreachable`이다. "검토 중" 목록은 0개가 아니라 "확인 못 함"이다.
  - 나머지 저장소의 결과는 그대로 낸다.
  - 비용: 그 저장소의 정상 문서도 함께 빠진다. 이유를 없앤 뒤 다시 조회해야 한다.
- **작업 폴더를 읽는 명령**(`manifest`, `check`): 경고만 남기고 `.gitignore` 필터를 건너뛴다(fail-open). 전과 같다. 제한 시간을 넘기면 중단하는 것도 전과 같다.
- **서버**: `isIgnored`가 예외를 던지고 그 레포를 `structure_error`로 제외한다(fail-closed). 전과 같다.

확인된 사실: 서버 도구 쪽 코드는 이미 "판정 로직은 복사하지 않고 `scripts/lib`의 함수를 그대로 부른다"는 방식이다 `[코드]`(`server/src/tools/model-policy.mjs` 2행, `tech-hive-check.mjs` 2행). 지식 도구도 같은 방식을 따르되, 입력 소스만 바꾼다.

## 4. 분리 방안

```
[순수 코어]  manifest(문서 목록) + 파일 원천 인터페이스 → 판정 결과
   ├ 입력: listMarkdown(), readFile(path), isIgnored(path)   ← 인터페이스만 안다
   ├ buildManifest / serializeManifest / judge / planInit 의 순수 부분
   └ 출력: 현재 CLI와 같은 JSON 형태 (schema_version 1)

[어댑터 A] 로컬 git   : fs.readdir + git check-ignore + git show <sha>:<path>   (CLI 전용. 무시 확인 실패 처리는 §3)
[어댑터 B] GitHub API : git refs → commits → trees(recursive) → blobs, .gitignore 파싱 (fail-closed)
             └ 스위치가 켜졌을 때만: refs → commits → trees → 같은 커밋의 압축 묶음 (아래 설명, 기본 꺼짐)
```

어댑터 B의 압축 묶음 읽기(RPL-294, 2026-12-28 구현 승인):

- 목적: 문서를 하나씩 받는 GitHub 요청 수를 줄인다.
- 스위치: 환경 변수 `OHMYAI_KNOWLEDGE_TARBALL`이 정확히 `on`일 때만 쓴다. 기본은 꺼짐이고, 켜기는 별도 승인이다.
- 방법: 고정한 커밋의 압축 묶음을 레포당 한 번 받는다. 꺼낸 파일마다 git blob SHA를 계산해 트리의 값과 대조한다.
- 바뀌지 않는 것: 판정 규칙과 응답은 파일별 읽기와 같다.
- 실패하면: 묶음을 받거나 풀지 못했거나 SHA가 다르면 묶음을 버리고 파일별 읽기로 돌아간다.
- 돌아가지 않는 경우: `api.github.com`의 401·403·404, 두 host(`api.github.com`과 내려받기 host)의 429, 시간 초과는 `unreachable`이다. 내려받기 host의 그 밖의 오류는 파일별 읽기로 돌아간다. 원천 구조 오류는 지금처럼 `structure_error`다.

조건: **로컬 CLI의 출력 문자열·exit code·JSON 골든 결과가 한 글자도 바뀌지 않는다.** 리팩터 PR은 기능 변경 없이 기존 테스트와 CLI 출력 스냅샷만 통과시킨다.

어댑터 B 구현 주의점 `[추정, 구현 때 검증]`:

- Git Trees API의 `truncated: true`는 **실패로 처리**한다(일부만 읽고 "문서 없음"으로 결론 내리지 않는다).
- 트리 항목 mode `120000`(심볼릭 링크)은 건너뛴다. 현재 `walkMarkdown`도 링크를 따라가지 않는다 `[코드]`(299행 이후 주석).
- `.gitignore` 대체: 루트 파일만 읽고 하위 `.gitignore`는 미지원이면 **fail-closed**(해당 레포 `structure_error`)로 한다. 정확한 패턴 호환은 `[UNKNOWN]`.
- 로컬의 `stale_clone`·`offline` 상태는 서버에 없다. 원격 조회가 실패하면 그 레포는 결과에서 빠진다(`unreachable`).

## 5. MCP 도구 계약 초안

### 5.0 ADR-0009와의 차이와 개정 필요

ADR-0009 §3.1 입력 계약은 `offline: bool`(기본 false, 로컬 `origin/*` 기준)을 가진다 `[ADR-0009 60행]`. 이 설계는 **서버 도구에서 `offline`을 뺀다**(서버에 클론이 없으므로 로컬 기준 입력이 의미 없다). ADR-0009 §3.1·§3.5(`offline=true` 시 로컬 `origin/*` 사용)는 서버 경로에 적용되지 않는다. 구현 전에 ADR-0009를 개정하는 단계를 둔다(§9 1·2단계). CLI 경로에는 `offline`을 그대로 둔다.

### 5.1 `knowledge_resolve` (읽기 전용)

- 입력(추정 스키마): `topic`(문자열, 선택), `repos`(허용 목록 열거형, 선택), `types`(`spec|adr|decision|history` 중 선택, 기본 `spec,adr,decision` `[코드: knowledge-resolve.mjs DEFAULT_TYPES 22행]`), `include_draft`(기본 false), `include_partial`(기본 true).
- `offline` 입력은 없다(§5.0). 로컬 CLI의 `--root` 입력도 서버 도구에 넣지 않는다(서버에 클론이 없다).
- 고정 SHA 읽기: 요청 한 건 안에서 (1) 각 레포의 기본 브랜치 헤드를 한 번 조회해 커밋 SHA를 고정하고, (2) 그 SHA에서만 트리·블롭을 읽는다. 한 응답 안에서 SHA가 섞이지 않는다.
  - `OHMYAI_KNOWLEDGE_TARBALL`이 정확히 `on`이면 블롭을 하나씩 받는 대신 같은 커밋의 압축 묶음을 받고, 파일별 blob SHA를 트리와 대조한다. 기본은 꺼짐이다. 자세한 설명은 §4에 있다.
- 캐시: 커밋 SHA는 불변이므로 `(레포, 커밋 SHA)`별 판정 결과는 캐시해도 낡지 않는다. 브랜치 헤드 조회는 매번 한다. 첫 단계에서는 캐시를 넣지 않는다(무효화 규칙이 늘어난다).
- 출력: `coverage[레포].state`는 5종이다(`ok` | `manifest_missing` | `drift` | `structure_error` | `unreachable`. §12.4). `remote_mismatch`는 MCP 출력에 없다(CLI 전용, §12.8 Q1). `verified`는 이번 요청에서 SHA를 고정하고 `state`가 `ok`일 때만 `true`다(`drift`는 SHA를 고정했어도 `false`). 레포별로 `manifest_sha`와 `source_revision`을 함께 준다. 두 값은 같은 고정 커밋 SHA다. 이름에 manifest가 있지만 manifest 파일의 해시가 아니다(§12.4).
- 의미 유지: `effective`·`partial`·`uncertain`·`draft`·`excluded`와 "결과 없음 ≠ 문서 없음" 문구를 CLI와 같게 유지한다 `[코드]`(`knowledge-resolve.mjs` `NOTE` 19행, `judge` 164행).
- 판정 규칙의 의미 소유자: effective-time 판정의 의미(언제부터 유효한지)는 ADR-0003 §3·§5에 따라 Product/Domain이 소유한다 `[ADR-0003 §3, §5 요지]`. 이 설계는 판정 **코드**만 옮기고 의미는 바꾸지 않는다. 이 규칙을 바꿀 결정 권한자는 Owner 확인 항목이다(§8).
- 실패 시: 레포 하나가 실패해도 나머지 레포 결과는 준다. 실패 레포는 `coverage`에 이유를 남기고 결과에서 뺀다(fail-closed).

### 5.2 `knowledge_init` (쓰기: 새 ref와 PR만)

**쓰기 경계 계약 (구현 승인 전 필수, 코드·테스트로 강제):**

1. 입력에 `base`(또는 브랜치·ref를 고르는 어떤 입력)를 **받지 않는다.** 읽는 기준은 레포 설정의 기본 브랜치 헤드로 고정한다.
2. 서버가 호출하는 쓰기 API는 **`refs/heads/knowledge-init/` 접두사 ref 생성(POST)만** 허용한다. 기존 ref 갱신(PATCH), force, 기본 브랜치 대상 쓰기, 병합(merge) API 호출 경로는 **코드에 두지 않는다.** 이 금지는 호출 허용 목록(allowlist) 테스트로 확인한다.
3. PR은 `knowledge-init/` 헤드에서 기본 브랜치로만 연다. 병합, 리뷰 승인, 라벨 변경 권한은 쓰지 않는다.
4. 레포 하나당 열린 `knowledge-init/` PR은 **최대 1개**다(§5.2 동시성).

- 출력: `action` = `created_pr` | `existing_pr` | `no_change` | `outcome_unknown`, `pr_url`, `branch`, `planned_actions`(생성 예정 경로와 `manual` 항목).
- 동작: (1) 기본 브랜치 헤드 SHA를 고정 → (2) 순수 코어의 `planInit` 부분으로 계획 → (3) `create`가 없으면 `no_change` → (4) 브랜치명을 결정적으로 만든다(`knowledge-init/<짧은 SHA>-<계획 내용 해시>`) → (5) Git Data API로 blob·tree·commit을 만들고 ref를 **새로** 생성 → (6) PR 생성.
- 멱등성: 같은 입력이면 같은 브랜치명이다. ref 생성이 "이미 있음"으로 실패하면 같은 head의 열린 PR을 찾아 `existing_pr`로 돌려준다. 열린 PR이 없으면 `outcome_unknown` 절차(§7)를 따른다. 자동 재생성은 하지 않는다.
- 금지: 기본 브랜치 직접 쓰기, force push, PR 자동 병합, `manual` 항목 자동 작성(현행 `planInit`도 README 첫 줄은 덮어쓰지 않는다 `[코드]` 645행).

**동시 init과 잠금 (D3 준수):**

- D3(Owner 확정 2026-12-04)은 "상태는 첫 쓰기 도구부터 DynamoDB"라고 정했다 `[remote-harness-server.md D3]`. 그래서 `knowledge_init`은 **DynamoDB 조건부 쓰기 잠금**을 쓴다. 키는 레포 단위(`REPO#<id>`), 잠금 항목에 소유 요청 ID와 만료 시각을 둔다.
- 잠금 획득은 조건부 쓰기(없을 때만 생성)로 한다. 만료된 잠금만 교체할 수 있다. 잠금을 잡은 요청만 ref 생성과 PR 생성을 한다.
- **열린 PR 상한: 레포당 1개.** 집행 위치는 서버이며, ref를 만들기 **전에** 같은 레포의 열린 `knowledge-init/` PR을 조회한다. 하나라도 있으면 새로 만들지 않고 `existing_pr`을 돌려준다. 이 조회는 잠금 안에서 한다.
- 잠금 만료 시간은 "ref 생성 + PR 생성" 최대 소요 시간보다 길게 둔다. 값은 `[UNKNOWN: 실측 필요]`.

## 6. GitHub 권한 방식 비교와 추천

| 항목 | A. GitHub App 설치 토큰 (추천) | B. Fine-grained PAT |
|---|---|---|
| 권한 범위 | 설치 시 고른 레포에만. 권한을 나눈다: 읽기 `contents:read`, 쓰기 `contents:write`(ref 생성용)·`pull_requests:write`(PR 생성용) | 토큰 만든 사람의 권한 범위. 레포 선택은 가능하나 사람 계정에 묶인다 |
| 병합 권한 | **주지 않는다.** `pull_requests:write`는 PR 생성·수정이므로 병합 API 호출을 쓰지 않는 것을 §5.2 허용 목록으로 막는다 | 사람 권한에 따라 병합 가능. 자동화 토큰에 줄 수 없다 |
| 보호 규칙 전제 | 기본 브랜치에 PR 필수 규칙을 두고 **App을 우회 허용 목록에 넣지 않는다.** 이 설정이 없으면 쓰기 도구 구현 금지 | 같은 전제 |
| 수명 | 설치 토큰은 짧다(공식 문서 기준 약 1시간 `[UNKNOWN: 구현 전 재확인]`) | 만료일을 길게 잡기 쉽다 |
| 회전 | 개인 키 교체 + 설치 토큰 자동 발급(§6.1) | 사람이 수동으로 재발급 |
| 테넌트 분리 | 설치 단위로 나뉜다 | 한 사람의 토큰이 여러 레포를 본다 |
| 운영 | App 생성·설치, 개인 키를 Secrets Manager에 보관 | 토큰 하나 보관. 단순하다 |
| 감사 | App 이름으로 기록된다 | 사람 계정으로 기록되어 자동화와 구분이 어렵다 |

**추천: A (GitHub App).** 이유: 최소 권한을 레포 단위로 나누고, 짧은 수명 토큰이 노출 피해를 줄이며, 사람 계정에 묶이지 않는다. 버리는 것: 설정이 늘고(App 생성·설치는 Owner 결정이 된다), 개인 키 보관 절차가 생긴다. PAT는 시범을 빠르게 하는 장점이 있지만 사람 계정 의존과 수동 회전 때문에 쓰기 도구에는 쓰지 않는다.

### 6.1 토큰 운용 (F-09)

- **요청별 축소:** 설치 토큰 발급 시 `repositories`에 요청이 필요한 레포 하나만 넣는다(읽기는 전체 허용 목록, 쓰기는 대상 레포 한 개). 토큰 권한 범위를 요청마다 최소로 한다.
- **메모리 캐시 수명:** 토큰은 람다 인스턴스 메모리에만 둔다. 만료 전 안전 마진(예: 만료 5분 전)이 지나면 재발급한다. 캐시 수명은 토큰 수명을 넘지 않는다. 디스크·로그·DynamoDB에 저장하지 않는다.
- **키 회전 절차:** 새 개인 키를 Secrets Manager에 추가 → 람다가 새 키로 토큰을 발급하는지 확인 → 이전 키 비활성화 → 이전 키 삭제. 각 단계는 Owner 확인 대상이다(비밀값).
- **비밀값 보관:** 개인 키는 Secrets Manager에 두고 람다 실행 역할에 해당 시크릿 **읽기만** 준다(쓰기 권한 없음).
- **오류 본문:** 토큰·키·설치 ID를 오류 메시지, 응답, 로그에 넣지 않는다. 고정 문구와 레포 id만 쓴다(기존 `lambda.mjs`의 "설정값은 응답·로그에 넣지 않는다" 원칙과 같다 `[코드]`).

## 7. 실패 모드와 동작 (fail-closed)

| 실패 | 동작 |
|---|---|
| GitHub 장애(5xx·연결 실패) | 해당 레포 `unreachable`, 결과에서 제외. 다른 레포는 계속 |
| rate limit(403/429 + 재설정 시각) | 해당 레포 `unreachable`, 재시도 시각을 `warnings`에 남김. 자동 재시도는 1회 이내 |
| 권한 없음(403/404) | `unreachable`, "권한 또는 레포 설정 확인" 문구. "문서 없음"으로 결론 내리지 않는다 |
| manifest drift | 현재 CLI와 같다: `drift`, 결과 제외 |
| 부분 실패 | 레포별 상태를 따로 준다. 한 레포 실패가 전체 실패가 되지 않는다. 모든 레포가 실패하면 그 사실을 명시한다 |
| 트리 `truncated` | 그 레포 `structure_error`, 결과 제외 |
| `.gitignore` 해석 실패 | `isIgnored` 예외 → 그 레포 `structure_error`, 제외(fail-closed. 로컬 명령의 처리는 §3) |
| 동시 init(같은 레포) | 잠금 획득 실패 → 잠금 소유자의 결과를 기다리지 않고 `existing_pr` 조회 후 응답(§5.2) |
| **ref 생성 성공 후 PR 생성 실패** | `outcome_unknown`. 다음 호출은 같은 계획의 `knowledge-init/` ref가 있으면 **그 ref를 재사용**해 PR만 다시 만든다. 새 브랜치명으로 다시 쓰지 않는다. PR 생성 재시도는 1회. 그래도 실패하면 ref 이름과 실패 사유 코드를 보고하고 멈춘다 |
| **outcome_unknown 정의** | 쓰기 요청의 응답을 받지 못했거나 결과가 확인되지 않은 상태(타임아웃, 연결 끊김). 확인 전까지 같은 계획을 새 브랜치로 다시 쓰지 않는다. 열린 PR·ref를 조회해 확인한 뒤에만 다음 단계로 간다 |
| 람다 타임아웃 | 응답을 받지 못한 요청은 부분 결과를 "검증됨"으로 표시하지 않는다. 타임아웃 값과 레포 수·문서 수에 따른 지연은 `[UNKNOWN: 실제 측정 필요]` |
| 응답 크기 | 지금은 건수 상한만 있다: 결과·제외·경고 각 50건. 바이트 상한은 없다. 제안값은 32,768바이트다(미구현, 아래 "응답 크기와 호출량") |
| 호출량 | GitHub 읽기는 도구 호출 한 번에 GET 200회·7초까지다. 넘은 레포는 `too_large`(`structure_error`) 또는 `timeout`(`unreachable`)으로 제외한다. 서버 요청 한도를 넘으면 429와 `Retry-After`로 거부한다 |

**응답 크기와 호출량 (`knowledge_resolve`, RPL-608)**

지금 코드에 있는 상한 `[코드]`:

- 건수: `results`·`excluded`·`warnings` 각 50건(`server/src/tools/knowledge-resolve.mjs`). 넘으면 앞 50건만 주고 `truncated_results`의 해당 값을 `true`로 한다. `counts`는 자르기 전 전체 수다. 빠진 수는 `counts`에서 받은 항목 수를 빼면 나온다.
- GitHub 읽기: 레포 4개가 GET 200회와 7초를 함께 쓴다. 요청 한 건은 4초까지다(`scripts/lib/knowledge-github.mjs`).
- 서버 요청(`server/src/request-guard.mjs`). 이 도구만의 한도가 아니라 서버 전체 한도다. 인스턴스마다 따로 세므로 전체 합계는 보장하지 않는다. 시범 토큰(`pilotToken`) 모드는 전체 분당 30회와 IP별 분당 20회를 쓴다. OAuth 모드는 인증된 계정별 분당 30회(묶음 요청은 담긴 메시지 수만큼 센다)와 인스턴스별 분당 120회를 쓴다. 두 값은 Open Beta 시범값이며(Owner 승인 2026-12-28, harness-foundation-docs DEC-218) 인스턴스 메모리 근사다. 둘 다 없는 로컬 루프백 기본 구성에서는 꺼진다.

아직 없는 상한 (제안값, 미구현):

- 응답 한 건은 `structuredContent`를 JSON으로 바꾼 UTF-8 기준 32,768바이트 이하로 한다.
- 이 값은 `content`의 한 줄 요약과 JSON-RPC 봉투를 세지 않는다. 둘을 더한 HTTP 본문은 같은 16회에서 265~266바이트 컸고 최대 18,498바이트였다(로컬 모의, HTTP 헤더 제외). 요약 안내가 길어지면 이 차이도 커진다.
- 이유: 2026-12-28 로컬 모의 측정에서 가장 큰 응답이 18,232바이트였다(제안값의 약 56%). 조건은 레포 4개, 검색어 없음과 검색어 7개, 기본 입력과 가장 넓은 입력, 모두 16회다. 중앙값은 기본 입력 3,966바이트, 넓은 입력 4,067바이트다. 실제 도구 함수에 로컬 클론을 GitHub 응답처럼 연결해 쟀고, 실제 GitHub와 서버는 부르지 않았다.
- 건수 상한만으로는 이 크기를 지키지 못한다. 측정한 항목 평균 크기로 세 목록을 50건씩 채우면 약 53,000바이트다 `[추정]`.
- 문서 허브의 `document_hub_search`도 32,768바이트다(`contracts/document-hub-tools.schema.json`의 `max_response_bytes`). 단위는 같지만 다른 API다. 숫자가 같은 것은 위 측정 결과이며, 넘을 때의 동작은 가져오지 않는다. 문서 허브는 자르지 않고 오류로 끝내고, 이 도구는 이미 있는 잘림 표시를 쓴다.
- 넘으면 조용히 자르지 않는다. `excluded`, `warnings`, `results` 순서로 각 목록의 뒤 항목부터 항목 단위로 뺀다. 뺀 목록은 `truncated_results`를 `true`로 하고 `counts`는 전체 수를 유지한다. 한 줄 요약에는 빠진 수와 "`topic`·`repos`·`types`로 좁혀 달라"는 안내를 넣는다.
- 빼지 않는 것: `coverage`(레포별 상태, 읽기 거부·실패 이유, 커밋), `counts`, `truncated_results`, `query`, `note`. 항목은 통째로만 뺀다. 남은 항목의 `id`·`eligibility`·`reason`·`superseded_by`·`verified` 같은 필드는 지우거나 줄이지 않는다.
- 빼지 않는 것만으로 한도를 넘거나, `counts.results`가 1 이상인데 `results`에 한 건도 담지 못하면 오류로 답한다. 정상적인 빈 결과로 답하지 않는다.
- 불완전 표시: `results`가 하나라도 빠지면 전체 결과가 아니다. 구조화된 값은 지금 있는 `truncated_results`와 `counts`로 충분해 새 필드가 필요 없다. 요약은 부족하다. 지금은 `results`가 잘렸다는 표시만 있고, 빠진 수와 `excluded`·`warnings`의 잘림은 나오지 않는다 `[코드]`.
- `excluded`가 빠지면 어떤 문서가 폐기·대체됐는지 놓칠 수 있다. 요약에 이 사실을 적는다. 받은 `excluded`에 없다는 이유로 유효한 문서라고 판단하지 않는다.
- `excluded`나 `results` 항목을 뺀 뒤에는 `effective_from_invalid` 경고를 응답에 남은 문서만으로 다시 만든다(§12.3의 3번). `counts.warnings`는 이렇게 다시 만든 경고 목록 전체의 자르기 전 수다.

켜기 전 조건: 이 도구는 공개 허용 목록이 비어 있으면 모든 레포를 거부한다(기본값). 허용 목록을 채워 켜기 전에 바이트 상한과 초과 테스트를 구현하고, 그때의 문서로 실제 GitHub와 서버에서 크기를 다시 잰다. 이용자별·일별 호출 상한과 비용 상한은 이 도구에 아직 없다. 두 상한도 켜기 전에 정한다. 시범 배포의 동시 실행 상한과 예산 알림은 비용 상한이 아니다(`server/deploy/lambda-pilot.sh`). 이 절은 구현이나 활성화 승인이 아니다.

## 8. Owner 확인이 필요한 결정

1. GitHub App 생성과 설치 범위(어느 레포, 어떤 권한). **추천: 읽기 권한부터, 쓰기 권한은 6단계에서 따로 승인.**
2. 개인 키 등록과 회전(비밀값). **추천: Secrets Manager, 람다 역할은 읽기만.** 고정 목록(비밀값) 해당.
3. 쓰기 도구(`knowledge_init`) 허용 범위: 허용 레포 목록(현재 4개 중 명시 선택), 열린 PR 상한 1개/레포, 병합은 사람 승인 PR에서만. **추천: 이 범위 그대로.**
4. **고정 토큰 소유자 1인 시범 예외:** 7단계 전에 6단계 쓰기 도구를 고정 토큰(사용자 정보 없음)으로 먼저 쓸지 여부. **추천: 하지 않는다.** 예외를 허용하려면 Owner가 명시 승인해야 하며, 승인 기간과 쓰기 범위를 같이 정한다.
5. 테넌트와 사용자 분리: 누가 어떤 레포를 읽고 쓸 수 있는지. 로그인(§11)이 붙은 뒤 정한다 `[UNKNOWN]`. **추천: 1차는 단일 테넌트(고정 허용 목록 4개), 로그인 뒤 레포 권한을 나눈다.**
6. 판정 규칙의 의미 소유자: effective-time 판정 규칙을 누가 바꾸는지(ADR-0003 §3·§5상 Product/Domain). 이 설계는 판정 코드만 옮긴다. **추천: 의미 변경은 Product/Domain 결정, 코드 이전은 Shared AI 구현.**
7. ADR-0009 개정 승인: `offline` 입력 제외와 서버 전용 실패 규칙을 ADR-0009에 반영하는 개정(§5.0).
8. 람다 운영 배포(함수 URL 공개). 기존 단계 4 승인과 묶인다.

## 9. 단계별 구현 계획 (각 단계 = PR 1개)

| 단계 | 내용 | 승인 필요 | 검증 |
|---|---|---|---|
| 1 | ADR-0009 개정(서버 경로: `offline` 제외, 서버 실패 규칙, 쓰기 경계 연결). ADR-0003 판정 의미 소유자 명시 | Owner 승인(§8-6·7) | 문서 링크 검수 |
| 2 | 순수 코어 분리 리팩터. 파일 원천 인터페이스 도입 | 불필요(기능 불변) | 기존 knowledge 테스트, CLI 출력 골든 비교 |
| 3 | GitHub 읽기 어댑터 + `knowledge_resolve` 서버 도구(고정 토큰, 허용 레포 4개) | 단계 3 승인(로컬) | 가짜 GitHub 응답 픽스처로 `truncated`·403·drift·심볼릭 링크 테스트 |
| 4 | 람다에 연결하고 함수 URL에서 확인 | Owner 승인(배포) | 실제 함수 URL은 NOT_RUN 전까지 "동작 확인됨" 아님 |
| 5 | GitHub App 등록과 읽기 권한 설치, 토큰 운용(§6.1) | Owner 승인(권한·비밀값) | 설치 토큰으로 4개 레포 조회 확인 |
| 6 | **선행: 7단계 완료.** `knowledge_init` dry-run → apply(쓰기 경계 계약 §5.2, DynamoDB 레포 단위 잠금, 레포당 열린 PR 1개 상한, `outcome_unknown` 재사용). **구현 승인 조건:** (a) 쓰기 후 기본 브랜치 직접 변경 0건 테스트, (b) 호출 허용 목록 테스트(POST `knowledge-init/`만, PATCH·force·병합 경로 없음), (c) 같은 입력 2회 → `existing_pr`, (d) ref 생성 후 PR 실패 → 재사용 테스트 | Owner 승인(쓰기 범위, §8-3) | 위 (a)~(d) 테스트 통과, 기본 브랜치 보호 규칙 설정 확인 |
| 7 | 로그인 연결과 사용자별 레포 권한(remote-harness-server §11, §10.3). 6단계의 선행 조건 | §11 출시 차단 항목 선행 | 권한 없는 레포 요청 거부 테스트 |
| 8 | 연결 시험: 클라이언트별 로그인 → 조회 → 갱신 → 재조회 | 7 뒤 1회 | 실제 클라이언트 확인 전까지 NOT_RUN |

**단계별 현재 상태 (2026-12-08 기준)**

- 1단계 (ADR-0009 개정, ADR-0003 판정 의미 소유자 명시): 완료 — shared-ai-architecture PR #22, commit `e265c6c` (ADR-0009 §8, ADR-0003 §22).
- 2단계 (순수 코어 분리 리팩터): 완료 — PR #349, commit `0b7e943`.
- 3단계 (GitHub 읽기 어댑터 + `knowledge_resolve` 서버 도구): 완료 — PR #353, commit `cf99591`. Lambda 배포 run `47992753284` 성공, smoke `tools/list` 통과. 최신 배포 run: https://github.com/ranikun-labs/oh-my-ai/actions/runs/48023612819 (PR #366 이후).
- 4단계 (람다에 연결하고 함수 URL에서 확인): 배포 완료. 최신 배포 run: https://github.com/ranikun-labs/oh-my-ai/actions/runs/48023612819 (PR #366 이후). 서버 호출은 성공했으나 GitHub 403(`github_forbidden`)로 4개 레포가 `unreachable`. 토큰의 조직 접근 설정 확인 대기(Owner).
- 5–8단계: 미착수(외부 사용자 단계).

## 10. 미확인 항목 (UNKNOWN)

- 람다 관리형 Node 런타임에 `git`이 없는지, 있다면 버전. (지금 설계는 git 없이 가능하다고 가정하지 않고 어댑터를 나눈다.)
- GitHub App 설치 토큰의 정확한 수명과 설치 단위 rate limit 값(구현 전 공식 문서 재확인).
- 레포당 문서 수와 블롭 수에 따른 지연·호출 수. 실측 전에는 추정 불가.
- `.gitignore` 패턴의 호환 범위(하위 디렉터리 `.gitignore` 포함).
- ADR-0003(온라인 판정으로 유효)은 §3·§5 요지만 확인했다. §6 이후 Ingestion·Lifecycle 절과 이 설계의 충돌 여부는 1단계 개정 때 전문을 확인한다.
- 잠금 만료 시간, 토큰 재발급 안전 마진의 실제 값.
- 응답 크기 상한과 잘라내기 규칙: 제안은 §7에 있다. 구현과 실제 서버 측정은 미확인이다.

## 11. 지금 확인된 사실 (근거)

- `knowledge resolve` 온라인 실행(2026-12-08): 4개 레포 모두 `ok`. 유효 문서: `shared-ai-architecture` ADR-0003, ADR-0008(온라인 판정, verified). 오프라인 실행: 4개 레포 `offline`, 결과에 `(미확인)` 표시.
- 서버 도구 등록 방식: `server/src/app.mjs` `buildTools`(19행), 요청 앞단 검사 `server/src/request-guard.mjs`(Host·Origin·경로·메서드·크기·토큰·한도 순서).
- 서버 경계 검사: `server/` 밖 코드가 `server/`를 import하면 실패한다(`server/README.md` 테스트 절). 서버가 `scripts/lib`를 import하는 방향은 허용된다(기존 model-policy 도구가 그렇게 한다).
- 저장 경계: 저장소 본문 조작은 로컬이 맡고 서버에는 판정용 요약만 보낸다(`remote-harness-server.md` §10.3). 이 설계의 `knowledge_resolve`는 공개 docs 레포 본문을 읽으므로 이 원칙과 충돌하지 않는다. 비공개 docs 레포를 추가하면 다시 검토한다.

## 12. 원천 계약 v2 (Owner 승인 2026-12-21·2026-12-22, RPL-573)

- 상태: 12.1 결정 4건은 2026-12-21, 12.8 결정 Q1~Q9는 2026-12-22에 Owner가 추천 방향대로 승인했다(RPL-573 코멘트 12042·12097). 원천 계약 v2 범위의 스키마·코드·테스트 구현은 2026-12-22에 위임됐다. 이 절의 문서 변경은 구현 완료나 배포가 아니다. 구현은 12.9 순서를 따랐다. 전환은 PR #621로 dev에 병합됐다(326276b5, 운영 배포 아님). 12.2~12.7의 명확화 항목 중 12.8 결정이 다루는 부분은 확정됐다.
- 기준 코드: `origin/dev` `88ad491e`. 기존 파일:행은 이 SHA 기준이다. 이 절에서 새로 적은 근거는 `0383837c`에서 확인했다.
- 이번 정리에서 고친 참조(함수 이름·줄)의 근거는 현재 dev `326276b5` 기준이다. 전환 전 줄 번호는 현재 줄과 다를 수 있다.
- 용어: "v1"은 `tool_schema_version` 1(v2 전환 전 버전), "v2"는 이 절이 정한 버전이다. v2 전환(스키마·서버·테스트)은 PR #621로 dev에 병합됐다(326276b5). 이는 dev 병합이며 운영 배포가 아니다.

### 12.1 승인된 결정 4건 (2026-12-21 Owner 승인, RPL-573 코멘트 12042)

| # | 결정 | 승인 내용 |
|---|---|---|
| D-1 | 스키마 v2 | `effective_from` 추가와 `tool_schema_version` 2 승인 |
| D-2 | 원천 상태값 | `coverage.state` 5개 고정 승인(12.4) |
| D-3 | 정렬 | 관련도 정렬은 선택 옵션이며 기본 정렬은 그대로 둔다(12.5) |
| D-4 | 본문 검색 | 현재 구현안 채택 안 함. 재설계(12.6) |

- 결정 기록: 12.1의 4건도 PR #29에 함께 기록한다(병합 전). 위치는 `shared-ai-architecture`의 `docs/decisions/README.md`이며, 기록 PR은 https://github.com/ranikun-labs/shared-ai-architecture/pull/29 다. 병합 여부는 이 문서에서 단정하지 않는다.

2026-12-21 승인 4건(코멘트 12042):

| 번호 | 결정 | 문서 위치 |
|---|---|---|
| D-1 | 스키마 v2, `effective_from` 추가 | 12.1, 12.2, 12.3 |
| D-2 | `coverage.state` 5종 고정 | 12.4 |
| D-3 | 기본 정렬 유지, 관련도 정렬은 선택 옵션 | 12.5 |
| D-4 | 본문 검색 현행 구현안 불채택, 재설계 | 12.6 |

2026-12-22 승인 12건(코멘트 12097, 번호는 코멘트 순서):

| 번호 | 결정 | 문서 위치 |
|---|---|---|
| 1 | Q1: MCP는 5종만, CLI 전용 3종 이름 유지 | 12.4, 12.8 |
| 2 | Q4: `effective_from` 형식 오류는 그 문서만 `null`과 경고 | 12.3, 12.8 |
| 3 | 비-Git 원천 대비: coverage에 `source_kind`(지금 `git`)와 `source_revision`(커밋 SHA) 추가. `source: "github"`와 `manifest_sha`는 v2에서 유지, 정리는 v3 | 12.2(2), 12.4 |
| 4 | Q7: MCP coverage 필드 6개 고정, 추가 속성 거부. `fetched`는 CLI에만 | 12.4, 12.8 |
| 5 | §5.1을 §12.4에 맞춤(상태 5종, `manifest_sha`, 값은 커밋 SHA) | 5.1, 12.4 |
| 6 | Q3: 한 번에 전환, 저장소 안 호출처 검색 결과를 근거로 남김 | 12.2(5·6), 12.8, 12.9 |
| 7 | Q6: `doc_missing`을 v2 전환과 함께 `excluded`(`source_removed`)로도 남김 | 12.4, 12.7(INV-07), 12.8 |
| 8 | Q2: CLI JSON과 `schema_version` 불변 | 12.2(8), 12.8 |
| 9 | Q5: 미래 `effective_from`은 날짜만 표시 | 12.3, 12.8 |
| 10 | Q8·Q9: 기본 정렬만, `rank` 없음 | 12.5, 12.8 |
| 11 | 평가: 기존 23문항·기준점 유지, 별도 세트 분리, 완료 정의는 "재현 가능한 평가 + 판정 기록" | 12.6 |
| 12 | 공개 차단 테스트의 CI 누락은 RPL-604로 처리 | 12.8(결정 기록), RPL-604 |

### 12.2 스키마 v2 호환 규칙

1. 버전: `tool_schema_version`은 1에서 2로 올렸다(`server/src/tools/knowledge-resolve.mjs`의 `TOOL_SCHEMA_VERSION`, `contracts/knowledge-resolve.schema.json`의 `tool_schema_version`과 output `const`). v1 값은 1이었다.
2. v2 변경은 **추가만** 허용한다. 기존 필드의 이름·타입·의미는 그대로 둔다. 필드 제거, 이름 변경, 타입 변경, 의미 변경은 v3에서만 한다.
3. 왜 버전을 올리나: v1 스키마의 item은 `additionalProperties: false`였다(전환 전 `contracts/knowledge-resolve.schema.json`의 `results` item 정의). 서버는 출력을 이 계약으로 검사하므로(`server/src/tools/knowledge-resolve.mjs:79–81`) v1 상태에서는 item에 필드를 하나도 더할 수 없다.
4. 소비자 규칙: 소비자는 자기가 선언한 버전의 계약만 받아들인다. 선언과 다른 `tool_schema_version`은 거부한다. 구버전을 조용히 해석하지 않는다.
5. 서버 규칙: 서버는 v1 필드를 제거하지 않는다. v2 전환은 한 번에 한다(12.8 Q3). 요청 인자나 설정으로 v1·v2를 골라 주는 기능은 이 계약에 없다.
6. v1 소비자 확인(2026-12-22, 저장소 안 `git grep`, 기준 `0383837c`): 버전 값에 의존하는 곳은 서버 도구, 계약 파일, 서버 테스트, 입력 오류 문구(`server/src/app.mjs` `validateInput` 분기)뿐이다. 배포 점검 스크립트는 도구 이름만 본다. 저장소 밖 MCP 클라이언트 수는 UNKNOWN이다. 공존 기간은 두지 않는다(12.8 Q3).
7. 입력 필드 추가도 추가 변경이다. 이번 결정으로 v2 입력에 `rank`는 넣지 않는다(12.8 Q8·Q9). 입력 스키마도 `additionalProperties: false`다(`contracts/knowledge-resolve.schema.json:10`).
8. CLI JSON: 로컬 CLI는 `schema_version` 1을 출력하고 `tool_schema_version`은 출력하지 않는다(`scripts/lib/knowledge-resolve.mjs:278`). v2 전환은 **MCP 도구 출력에만** 적용한다. CLI JSON·골든 출력·`schema_version` 1은 바뀌지 않는다. CLI에 `effective_from`은 넣지 않는다(12.8 Q2).

### 12.3 effective_from (발효일)

1. 출처: 문서 frontmatter의 `effective_from` 키 하나만 읽는다.
2. 읽지 않는 곳: 본문, 상태 셀("Accepted — effective 2026-08-26" 같은 문구), git 커밋 날짜, 파일명. 상태 셀의 날짜는 지금도 `status_raw` 원문으로만 남는다(`scripts/lib/knowledge-core.mjs:266`, `:295`).
3. 형식 규칙(12.8 Q4):
   - 키 없음, `null`, `~`, 빈 값은 `null`이고 경고가 없다.
   - `YYYY-MM-DD` 실제 날짜만 값으로 낸다.
   - 그 밖의 값(시각이 붙은 ISO 값 포함)은 `null`이고 경고 `effective_from_invalid`를 낸다. 레포는 제외하지 않는다. 경고는 이번 응답의 `results`나 `excluded`에 실제로 나온 문서에만 낸다(경고는 `MAX_WARNINGS`=50에서 잘리므로 전체에 내면 기존 경고를 밀어낸다). 메시지에는 id와 경로만 넣고 원문 값은 넣지 않는다.
   - 한계: 시각이 붙은 값을 쓰는 문서(리뷰에서 확인한 예: harness-foundation-docs ADR-0023)는 날짜가 표시되지 않는다. 시각 형식 허용은 Owner 결정이 필요한 후속 제안이며 이번 결정에 없다.
4. 키가 없는 문서: 값은 `null`이고 경고는 없다. 판정은 지금처럼 status 기반(`eligibility`)으로 한다. "기존 문서는 모두 `null`"이라는 가정은 사실이 아니다. 이 키를 가진 문서가 있으므로(예: 다른 docs 레포의 ADR) 구현 PR이 실제 값을 확인한다.
5. 미래 날짜: 날짜는 표시만 한다. 날짜로 유효성을 판정하지 않으며 별도 플래그도 없다. `effective_from`은 어떤 경우에도 `eligibility`를 바꾸지 않는다(12.8 Q5).
6. 날짜 기반 판정은 없다. `effective_from`은 `scripts/lib/knowledge-core.mjs`의 `readEffectiveFrom`이 읽어 표시만 하고(v2 옵션에서만), `judge`는 바꾸지 않는다. 따라서 v2 전환이 기존 결과의 `eligibility`를 바꾸면 안 된다.
7. 필드 계약:

| 위치 | 키 | 타입 | 비고 |
|---|---|---|---|
| `results` 항목·`excluded` 항목 | 필수 | 문자열(`YYYY-MM-DD`) 또는 `null` | 경고 코드 `effective_from_invalid`는 MCP 출력에만 나온다. CLI `warnings`는 바뀌지 않는다. |
| 목록(manifest) | 싣지 않는다 | - | 싣으면 목록이 바뀌어 drift가 난다. |

### 12.4 coverage.state (원천 상태 5종)

`coverage[레포].state`는 아래 5개 값 중 하나만 쓴다. 다른 값은 계약이 거부한다. 값을 추가하려면 스키마 버전을 올려야 한다.

| state | 뜻 | 현재 발생 위치 | 그 레포의 항목 | 경고 코드 | 소비자 행동 |
|---|---|---|---|---|---|
| `ok` | 고정 SHA에서 목록·구조·drift 검사를 통과했다 | 서버 `scripts/lib/knowledge-core.mjs`의 `judgeSnapshot` ok 반환, 서버 `server/src/tools/knowledge-resolve.mjs`의 coverage 구성, CLI `scripts/lib/knowledge-resolve.mjs:138` | 결과에 포함 | `manifest_warning`, `doc_missing` 등 | 결과를 쓴다. `verified=true`는 이번 요청의 고정 SHA 기준이다 |
| `manifest_missing` | 목록 파일이 없다 | `judgeSnapshot`의 `stop("manifest_missing", …)` | 없음(결과·제외 모두) | `manifest_missing` | "문서 없음"으로 결론 내리지 않는다. 목록 생성 안내를 한다 |
| `drift` | 커밋된 목록이 원본과 다르다 | `judgeSnapshot`의 `stop("drift", …)` | 없음 | `drift` | 결론 내리지 않는다. 목록 재생성 안내를 한다 |
| `structure_error` | 목록 구조 오류, 트리 잘림, `.gitignore` 해석 불가, 상한 초과 등 | `judgeSnapshot`의 `stop("structure_error", …)`; 서버 `scripts/lib/knowledge-github.mjs:40–60`(`tree_truncated`, `gitignore_unsupported`, `nested_gitignore`, `too_large`, `internal_error`, `unsupported_remote`) | 없음 | 원인 코드 | 결론 내리지 않는다. 원천 구조를 고친다 |
| `unreachable` | 읽지 못했다(권한, 401·403·404, 429, 5xx, 연결·시간 초과, 허용 목록 밖, 공개 아님) | `knowledge-github.mjs:40–60`(`github_*`, `network_error`, `timeout`, `repo_not_allowed`, `repo_not_public`); CLI `knowledge-resolve.mjs:145`, `:148`, `:150`, `:170`, `:182` | 없음 | 원인 코드, 재시도 가능 시각(있으면) | "문서 없음"이 아니다. 권한·네트워크를 확인하고 나중에 다시 조회한다 |

공통 규칙:
- 비-`ok` 레포의 항목은 `results`와 `excluded` 어디에도 넣지 않는다.
- 경고 코드는 원인 코드다. 소비자 판단은 `coverage.state`로 한다.
- 레포 상태가 `ok`가 아니면 `verified`는 `false`다.
- CLI 전용 이름 `remote_mismatch`·`stale_clone`·`offline`은 CLI 출력에만 남는다. MCP는 이 세 값을 내지 않고, 5종 중 다른 값으로도 옮기지 않는다(12.8 Q1).
- MCP coverage 항목은 `{state, reason, manifest_sha, verified, source_kind, source_revision}`만 쓴다. 추가 속성은 스키마가 거부해야 한다. CLI 전용 `fetched`는 CLI 출력에만 둔다(12.8 Q7).

coverage 필드 계약(6개 모두 필수):

| 필드 | 타입 | 값 |
|---|---|---|
| `state` | 문자열 | 5종 enum 중 하나 |
| `reason` | 문자열 또는 `null` | 원인 코드 |
| `manifest_sha` | 문자열 또는 `null` | 고정 커밋 SHA(40자 또는 64자 소문자 16진수, 어댑터 `scripts/lib/knowledge-github.mjs:37`과 같다) |
| `verified` | 불리언 | `state`가 `ok`일 때만 `true`. `drift`는 SHA를 고정했어도 `false` |
| `source_kind` | 문자열 | `"git"` 고정 |
| `source_revision` | 문자열 또는 `null` | 고정 커밋 SHA(`manifest_sha`와 같은 값, 같은 SHA 형식) |
- `source_kind`는 지금 `"git"`만 쓴다. 새 `source_kind` 값을 추가할 때 스키마 버전을 올리는 규칙은 미결정이다(문서에 규칙이 없다).
- `manifest_sha`와 `source_revision`은 같은 값인 고정 커밋 SHA다. 이름에 manifest가 있지만 manifest 파일의 해시가 아니다.
- 원천을 읽기 전에 실패하면(권한·네트워크·허용 목록 등) 둘 다 `null`이다.
- 원천을 읽은 뒤 판정에서 예외가 나면 SHA는 유지하고 `state`만 `structure_error` 등으로 바꾼다. `verified`는 `false`다.
- `output.source`(`"github"`)와 `manifest_sha` 이름은 v2에서 그대로 두고, 정리는 v3에서 한다.

### 12.5 정렬

1. 기본 정렬은 바꾸지 않는다. 문서 목록은 지금처럼 `id`, 그다음 `path` 사전순이다(`scripts/lib/knowledge-core.mjs:502`). 기본 출력의 v1 필드 값은 v1과 같다(버전 값과 승인된 추가 필드는 제외).
2. 관련도 정렬(`rank`)은 MCP 입력으로 열지 않는다. v2에는 `rank` 입력이 없고, 응답 `query`에도 `rank`를 넣지 않는다. 기존 `query` 객체와 필드는 v1 그대로 둔다(12.8 Q8·Q9).
3. 관련도 정렬을 여는 날에는 그때 별도 결정과 골든을 함께 만든다. 이번 변경에는 포함되지 않는다.
4. 관련도 점수를 어떤 신호로 계산할지는 12.6 재설계 결과를 본 뒤 정한다. 이 절은 점수 방식을 정하지 않는다.

2. 로컬 CLI에만 선택 옵션 `--sort relevance`를 둔다(Owner 승인 2026-12-22). 기본값은 꺼짐이며, 옵션을 주지 않으면 출력이 기존과 바이트 단위로 같다.
   - 켜면 맞은 검색어 수(`matched`) 내림차순으로 정렬한다. 동점은 기존 순서를 유지하는 안정 정렬이다.
   - 결과 집합·필드·coverage·제외 목록(excluded)·경고는 바꾸지 않는다. 순서만 바뀐다.
   - 점수는 출력하지 않는다. 출력 필드를 추가하지 않는다.
   - `--topic`이 없으면 정렬 기준이 없으므로 옵션을 줘도 순서를 바꾸지 않는다.
   - 잘못된 값(relevance 외)은 사용 오류(exit 2)로 거부한다.
   - 공통 코어(`scripts/lib/knowledge-core.mjs`의 `sortByRelevance`) 한 경로만 쓴다. 서버 경로와 원격 MCP 도구 입력에는 추가하지 않는다.
3. 이 옵션은 순서만 바꾸는 선택 기능이다. 검색 정확도(무엇이 검색되는가)를 바꾸지 않는다. 기본 정렬을 바꾸는 결정이 아니다. 평가 결과는 `evals/knowledge-resolve/sort-option-2026-12-22.md`를 본다.
4. 관련도 점수를 어떤 신호로 계산할지는 12.6 재설계 결과를 본 뒤 정한다. 이 절은 점수 방식을 정하지 않는다.

### 12.6 본문 검색

1. 현재 구현안은 채택하지 않는다(Owner 결정 D-4).
2. 종료된 실험 결과(RPL-574 코멘트 12052): 변형 9개를 시험했고 개선 문항은 0건이었다. 실험은 종료했다. 12문항 하락 원인은 ADR-ID 키워드가 다른 문서 본문의 인용과 일치한 것이었다. ID 키워드를 메타데이터에서만 맞추자 모두 회복됐다. 중간 수치(코멘트 12017, PASS 16→4·+104%·12문항 회귀)는 이 종결 기록으로 대체된다. 응답 크기는 바이트 실측 기준 TL-id 변형이 +6.7%다. 실제 토큰 비용은 측정하지 않았다(UNKNOWN). 이 PR에서 재측정하지 않았다.
3. 재설계 제약: Vector DB, 임베딩(embedding), 별도 검색 인프라를 도입하지 않는다. 현재 단계에서 Owner가 승인하지 않은 항목이다.
4. 종료된 실험의 보존 후보: 메타데이터 우선 + 크기 제한(TL-id)은 실험 후보로만 보존한다. 기본 검색 동작은 유지한다. TL-id를 포함해 **본문 일치 문서를 `results`에 섞는 방식**은 품질 개선이 확인되기 전에는 opt-in도 제품에 추가하지 않는다. 결과에 섞지 않는 별도 명령은 §13을 따른다. 섞는 방식은 아래 재검토 조건 중 하나라도 충족되면 다시 본다(출처: RPL-574 코멘트 12052, 공개용으로 표현을 줄임).
   - 메타데이터로 답할 수 없는 실제 질의 실패가 기록된다(사용 로그·이슈 근거).
   - 평가 세트가 Owner 승인으로 본문 전용 질문을 포함하도록 확장된다(기존 23문항·기준점은 유지).
   - 실제 토큰 측정 수단이 생겨 크기 예산을 토큰 기준으로 판정할 수 있다.
   - 본문 검색이 필요한 제품 요구가 Owner 승인으로 확정된다.
5. `knowledge resolve`와 MCP 도구의 입력·출력 계약에는 본문 검색을 넣지 않는다. 허용하는 본문 검색은 §13의 로컬 명령뿐이다.
6. 평가 세트: 기존 23문항(`evals/knowledge-resolve/eval-set.json`)과 기준점은 그대로 둔다. 본문 전용·결정 근거 문항은 별도 세트이며, 두 세트의 점수를 섞지 않는다. 재현 가능한 평가 체계를 만드는 일과 제품 검색 품질을 개선하는 일은 다른 작업이다. 평가 작업의 완료 정의는 "재현 가능한 평가 + 판정 기록"이다(결정 11). 품질 개선은 아직 이루지 못했다(위 2번 종료 결과 기준).

### 12.7 불변식 (RPL-575, 후속 구현 테스트가 강제)

상태 뜻:
- **지금 검증**: 기존 테스트가 있다는 뜻이다. 이 문서 PR에서는 실행하지 않았다(NOT_RUN).
- **v2 구현 때 검증**: v2 구현 PR(#621)에서 테스트를 추가했다. 이 문서 PR에서는 실행하지 않았다.
- **미래 기능 필요**: 해당 기능이 생기기 전에는 검증할 수 없다. NOT_RUN을 유지한다.

RPL-604 병합 후 이름 기준(검증 위치의 서버 테스트 파일명은 `beta-knowledge-*`로 바뀐다).

| ID | 정의 | 상태 | 검증 위치 |
|---|---|---|---|
| INV-01 | 접근 실패(401·403·404·5xx·타임아웃·네트워크)는 "결과 없음"과 다른 `coverage.state`로 보고한다. 접근 실패를 "문서 없음"으로 쓰지 않는다. | 지금 검증 | `server/test/beta-knowledge-source-contract.test.mjs`, `server/test/beta-knowledge-github.test.mjs` |
| INV-02 | 반환 항목마다 `repo`·`path`가 있고, `coverage[레포].source_revision`은 null이 아닌 커밋 SHA다. 승인된 v2는 항목별 revision이 아니라 레포별 `source_revision`이다. 초안의 항목별 `source_id`·`revision`은 v2 범위 밖이다. | 지금 검증 | `server/test/beta-knowledge-resolve-v2.test.mjs`(`INV-02`) |
| INV-03 | 요청자 `access_scope`와 교집합이 없는 문서는 반환하지 않는다. `excluded`에도 제목·본문을 넣지 않고 이유 코드만 쓴다. | 미래 기능 필요(NOT_RUN). `access_scope`가 없다. 로그인 설계(RPL-282·284) 뒤에 정한다. | 미정 |
| INV-04 | `access_scope` 집합이 비면 결과는 0건이고, `coverage`는 "접근 범위 없음"을 보고한다. | 미래 기능 필요(NOT_RUN). INV-03과 같은 설계 뒤에 정한다. | 미정 |
| INV-05 | 원천 응답이 잘리면(truncated) 일부만으로 결과를 만들지 않고 그 원천을 `structure_error`로 제외한다. | 지금 검증 | `server/test/beta-knowledge-github.test.mjs`, `server/test/beta-knowledge-resolve.test.mjs` |
| INV-06 | 허용 목록(또는 visibility)이 확인되지 않으면 원천을 읽지 않는다. 읽기 전 거부가 읽기 후 필터보다 우선한다. | 지금 검증(레포 단위) | `server/test/beta-knowledge-public-allowlist.test.mjs` |
| INV-07 | 목록에 있고 레포 상태가 `ok`인데 원천에 파일이 없는(`doc_missing`) 문서는 MCP v2 `excluded`에 `source_removed`로 남긴다. 경고에만 두지 않는다. CLI 출력은 바뀌지 않는다. 실제 GitHub 원천 삭제는 목록이 달라져 레포 전체가 `drift`로 멈추므로 이 경로로 나오지 않는다. 지금은 가짜 원천으로만 재현된다(12.8 Q6). | 지금 검증(메모리 원천 픽스처로만 재현). CLI는 기존 경고를 `scripts/test-knowledge-core.mjs`가 고정한다. | `server/test/beta-knowledge-resolve-v2.test.mjs`(`INV-07`) |
| INV-08 | 같은 (원천, 고정 커밋 SHA, 질의)이면 같은 결과를 낸다. 시각·입력 순서에 의존하지 않는다. | 지금 검증(결정성 테스트는 PR #615(RPL-575)가 추가했고 dev에 병합됐다, a66efe41) | `scripts/test-knowledge-source-contract.mjs` |
| INV-09 | 어댑터 오류·응답·로그에 토큰·비밀값·서명된 URL을 넣지 않는다. | 지금 검증(개별 검사만. 금지 패턴 전역 검사는 없다) | `server/test/beta-knowledge-github.test.mjs`, `server/test/beta-knowledge-resolve.test.mjs`, `server/test/beta-knowledge-public-allowlist.test.mjs` |
| INV-10 | 판정 코어(`judgeSnapshot`)는 파일시스템·네트워크·프로세스를 import하지 않는다. 입력은 source 객체뿐이다. | 지금 검증 | `scripts/test-knowledge-core.mjs` |
| INV-11 | 기존 CLI 출력과 manifest 바이트가 바뀌지 않는다. | 부분: manifest 직렬화 바이트 골든은 있다(`[core] INV-11`). CLI JSON 바이트 골든은 1단계에서 추가했다(`scripts/test-knowledge-resolve-golden.mjs`, 픽스처 2종, 12.9). | `scripts/test-knowledge-source-contract.mjs`(`[core] INV-11`, 약 363행) |
| INV-12 | `isIgnored`가 예외를 던지면 서버는 그 원천을 `structure_error`로 제외한다(fail-closed). 고정 커밋을 읽는 로컬 조회는 그 저장소를 `unreachable`로 제외한다(fail-closed). 작업 폴더를 읽는 `manifest`·`check`는 경고 후 계속한다(fail-open). 세 동작의 차이는 테스트에 명시한다. | 부분: 서버와 로컬 조회의 fail-closed 테스트는 있다. 작업 폴더 fail-open 테스트(`[local-git] INV-12`, 약 254행)는 임시 디렉터리가 git 작업 트리 안이면 skip되므로 PASS로 세지 않는다. | `server/test/beta-knowledge-github.test.mjs`, `scripts/test-knowledge-source-contract.mjs`, `scripts/test-knowledge-candidates.mjs`, `scripts/test-knowledge-in-review.mjs` |
| INV-13 | 출력이 `contracts/knowledge-resolve.schema.json`에 맞지 않으면 응답하지 않는다. `coverage.state`는 5종 enum이다. | 지금 검증(v2 스키마. 이전 `KNOWN_GAP` skip은 해제했다). | `server/test/beta-knowledge-source-contract.test.mjs` |
| INV-14 | 원천이 바뀌어 같은 문서의 `revision`이 달라지면, 이전 `revision`으로 만든 인용은 "이전 버전"으로 표시한다. 새 내용을 덮어 쓴 것처럼 보이면 안 된다. | 미래 기능 필요(NOT_RUN). 인용 저장 기능이 없다. | 미정 |

- 현재 레포 단위 허용 목록 거부는 INV-06이 검증한다. 이 검증은 INV-03·INV-04(문서 단위 접근 범위)를 대신하지 않는다.
- 외부 문서·내장 Knowledge 원천은 어댑터가 없어 모든 불변식이 NOT_RUN이다.
- 미실행은 3개(INV-03·INV-04·INV-14)다. 전부 미래 기능이 필요한 부류이며 NOT_RUN을 유지한다.
- INV-02·INV-07은 `server/test/beta-knowledge-resolve-v2.test.mjs`가, INV-08은 `scripts/test-knowledge-source-contract.mjs`가 실행한다.
- INV-07은 가짜 원천으로만 재현된다는 한계가 남는다(실제 GitHub 원천 삭제는 drift로 먼저 멈춘다, 12.8 Q6).

추가 계약 규칙(표에 없는 것도 구현 테스트에 같이 넣는다):
- 비-`ok` 레포의 항목은 `results`와 `excluded` 어디에도 없다.
- v2 출력의 v1 필드는 이름·타입·의미가 같고, 값도 같다. 스냅샷으로 비교한다. 예외(영향받는 필드 전부): `excluded`와 `counts.excluded`에 `source_removed` 추가분이 생기고, 새 경고 `effective_from_invalid`가 생긴다. 그래서 `counts.warnings`, `truncated_results.excluded`(추가분이 상한을 넘을 때), `truncated_results.warnings`도 바뀔 수 있다. 추가 필드 `effective_from`과 coverage의 `source_kind`·`source_revision`은 승인된 추가다.
- `effective_from`이 없거나 형식이 틀리면 그 문서의 값은 `null`이다. 형식 오류는 경고를 낸다. git 날짜나 파일명에서 온 값은 없다.
- 미래 `effective_from`은 `eligibility`를 바꾸지 않는다.
- CLI JSON 골든 출력은 이 전환으로 바뀌지 않는다.
- 서버는 출력 스키마 검사를 통과한 응답만 보낸다(`server/src/tools/knowledge-resolve.mjs`의 `outputErrors`).
- 본문 검색 재설계에서 벡터 DB, 임베딩, 새 검색 인프라 의존은 0건이다.

### 12.8 결정된 질문 (2026-12-22 Owner 승인, RPL-573 코멘트 12097)

- 결정 기록: 12.1 4건과 함께 PR #29에 기록한다(병합 전). 위치는 `shared-ai-architecture`의 `docs/decisions/README.md`다. 이 절 밖의 후속 항목은 RPL-604에서 다룬다.
- Q1 (5종 밖 CLI 상태): MCP `coverage.state`는 5종만 낸다. `remote_mismatch`·`stale_clone`·`offline`은 CLI 전용 이름으로 유지하고 MCP로 매핑하지 않는다. (추천 채택)
- Q2 (CLI JSON·골든·`schema_version`): 바꾸지 않는다. CLI `schema_version`은 1이고 CLI JSON에 `effective_from`·`rank`를 넣지 않는다. (추천 채택)
- Q3 (v1 소비자와 전환 방식): 한 번에 전환한다. (추천 채택) 전환 전 확인 결과(2026-12-22):
  - 저장소 안에서 버전 값에 의존하는 곳은 서버 도구, 계약 파일, 서버 테스트, 입력 오류 문구(`server/src/app.mjs` `validateInput` 분기)뿐이다.
  - 배포 점검 스크립트(`scripts/deploy/build-package.sh`, `server/deploy/lambda-pilot.sh`)는 도구 이름만 본다.
  - 연결된 다른 저장소의 로컬 사본 13개에서는 문서 언급만 있고 코드 호출은 없었다(작업 시점 확인이며 이 PR에서 재확인하지 않았다).
  - 저장소 밖 MCP 클라이언트는 UNKNOWN이다.
  - 추가 확인: `server/src/app.mjs` `validateInput` 분기의 입력 오류 문구가 `tool_schema_version 1`을 고정해 썼다(전환 전). 이 문구도 소비자 목록에 들었다. 구현 PR(#621)에서 도구별 버전을 쓰게 바꿨다(`tool.toolSchemaVersion`).
  - 호환 문제가 나오면 전환 방식을 다시 제안한다. 공존 기간은 없다.
- Q4 (`effective_from` 형식 오류): 그 문서의 `effective_from`만 `null`로 두고 경고한다. 레포는 제외하지 않는다. 옛 추천("레포를 `structure_error`로 제외")을 대체한다. 바뀐 이유: 표시용 필드 하나의 형식 오류 때문에 레포 전체 결과(다른 문서 포함)를 지우지 않기 위해서다. 판정(`eligibility`)은 status 기반 그대로라 이 경우 결과가 바뀌지 않는다.
- Q5 (미래 `effective_from`의 표시): 날짜만 표시한다. 유효성 판정과 별도 플래그는 없다. `effective_from`은 `eligibility`를 바꾸지 않는다.
- Q6 (`doc_missing`): MCP v2 `excluded`에 `source_removed` 이유로도 남긴다. 대상은 `doc_missing`(레포 상태 `ok`, 목록에는 있고 원천에 파일이 없는 문서)으로 한정한다. 기존 경고는 유지한다. CLI 출력은 바꾸지 않는다.
  - 한계: 실제 GitHub 원천에서 문서를 지우면 목록이 달라져 레포 전체가 `drift`로 먼저 멈추므로 `source_removed`는 나오지 않는다. 지금은 가짜 원천으로만 재현된다.
  - drift인 레포에서 삭제 문서를 보여 주는 안은 승인되지 않은 별도 제안이다.
  - 항목 값: `id`·`path`·`title`·`status`는 목록 값을 쓰고, 목록에 없으면 `title`·`status`는 `null`이다. `type`은 스키마 enum(`spec`·`adr`·`decision`·`history`)이어야 하므로 목록에서 정할 수 없으면 항목을 만들지 않고 기존 `doc_missing` 경고만 남긴다. `effective_from`은 `null`이고 경고가 없다. `superseded_by`와 `status_raw`는 목록 값이다. 정렬은 `id`, `path` 순이다(12.5 기준과 같다). 기존 `excluded`와 같은 `types`·`topic` 필터를 적용한다. `verified`는 `true`다(레포 `ok` 조건).
  - v1 필드 값 동일 규칙의 예외: `excluded`와 `counts.excluded`에 `source_removed` 추가분이 생기고, 새 경고 `effective_from_invalid`가 생긴다. 이에 따라 `counts.warnings`, `truncated_results.excluded`·`warnings`도 영향받는다(12.7).
- Q7 (coverage 필드): MCP coverage 항목은 `{state, reason, manifest_sha, verified, source_kind, source_revision}`로 고정하고 추가 속성을 거부한다. CLI 전용 `fetched`는 CLI에만 둔다.
- Q8·Q9 (정렬과 `rank`): 기본 정렬만 둔다. `rank` 입력은 없고, 응답 `query`에도 `rank`를 넣지 않는다. 기존 `query` 객체와 필드는 v1 그대로 둔다. 본문 검색은 현재 동작을 유지한다. `resolve`와 MCP 기준이다. 별도 명령은 §13을 따른다.

확인된 차이(배경, 결정 아님):
- 차이 A (CLI 전용 상태 3종, 5종 밖): `remote_mismatch`(`scripts/lib/knowledge-resolve.mjs:156`, `:160`), `stale_clone`(`:173`), `offline`(`:176`). 서버는 이 값을 내지 않는다(Q1).
- 차이 B (coverage 객체 모양): 전환 전 서버는 `{state, reason, manifest_sha, verified}`를 냈다(`server/src/tools/knowledge-resolve.mjs`의 coverage 구성 함수). v2에서 `source_kind`·`source_revision`을 더하고 6개 필드로 고정했다. CLI는 `{state, manifest_sha, fetched}`를 낸다(`scripts/lib/knowledge-resolve.mjs:138`). 전환 전 스키마의 `coverage`는 자유 객체라(`contracts/knowledge-resolve.schema.json:39`) enum이 강제되지 않았다. v2에서 enum과 필드 목록을 고정했다(Q7).
- 차이 C (실패 처리 방식): `.gitignore` 판정에 실패하면 서버는 그 레포를 `structure_error`로, 고정 커밋을 읽는 로컬 조회는 `unreachable`로 제외한다(둘 다 fail-closed). 작업 폴더를 읽는 `manifest`·`check`만 경고 후 계속한다(fail-open). 2026-12-28에 로컬 조회를 fail-closed로 바꿨다(§3, RPL-608).

### 12.9 구현 PR이 지킬 점

- 커밋 순서: 스키마 v2 커밋을 코드 커밋보다 먼저 쌓는다("스키마 먼저, 코드 다음").
- 병합 단위: **스키마와 서버 전환은 같은 PR에서 한 번에 병합한다.** 스키마만 먼저 병합하지 않는다.
  - 이유: 서버는 모든 응답을 계약 스키마로 검사한다(`outputErrors`, `server/src/tools/knowledge-resolve.mjs`). 스키마만 먼저 병합하면 서버는 아직 v1 응답을 내고, 그 응답이 v2 스키마로 검사되어 모든 응답이 거부된다.
- 골든 두 종:
  - CLI JSON은 전환 전후 바이트 동일이다. CLI JSON 바이트 골든은 전환 전에 추가했다(`scripts/test-knowledge-resolve-golden.mjs`, 픽스처 2종). 전환 뒤에도 같은 골든이 통과한다.
  - MCP 출력은 v1 필드 값이 동일하다. 버전 값, 승인된 추가 필드, 그리고 12.7의 예외(`excluded`·`counts.excluded`의 `source_removed` 추가분, 새 경고 `effective_from_invalid`)는 제외한다.
- 스키마 검사기: `server/src/tools/json-schema-lite.mjs`는 객체형 `additionalProperties`를 검사한다(1단계에서 확장했다). 아직 무시하는 키워드(`minimum`, `not`, `oneOf`, `format`, `patternProperties`, 배열형 `items`)는 PR 알려진 한계로 적는다. v2 스키마는 이 키워드에 의존하지 않는다.
- 버전 고정 문구: `server/src/app.mjs` `validateInput` 분기의 입력 오류 문구는 도구별 버전을 쓴다(1단계에서 바꿨다).
- 5종 밖 값이 생기면 스키마 버전을 올린다. 조용히 추가하지 않는다.
- 전환 위험: 버전 값을 `const: 1`로 검사하는 v1 소비자는 전환 순간 거부된다(12.8 Q3). 공존 기간이 없으므로 PR 설명에 소비자 영향을 적는다.

## 13. 본문 후보 명령 (Owner 승인 2026-12-28, RPL-608)

- 상태: **발효.** 2026-12-28에 Owner가 승인했다(RPL-608 코멘트 13124).
- 승인된 것: 명령 계약과 구현 시작.
- 승인되지 않은 것: 이용자 제공과 기본값 켜기.
- 현재: 구현됨, 기본 꺼짐, 이용자 제공 전이다. 채택 조건(13.3)은 충족되지 않았다.
- 목적: 제목·범위·소제목에는 없고 본문에만 있는 내용을 찾게 돕는다. 정본 판정은 지금처럼 `knowledge resolve`만 한다.

### 13.1 명령 계약

1. 별도 로컬 명령 `ohmyai knowledge candidates`(가칭)다. `resolve`의 판정·순서·출력·종료 코드와 MCP 도구는 바꾸지 않는다.
2. 본문이 검색어와 맞는 md 문서를 최대 10개, 정본 목록과 다른 목록으로 낸다. 경로와 상태만 싣고 본문·발췌·점수는 싣지 않는다.
3. 상태 표시: 유효("질문과 관련 있다는 뜻은 아님"), 부분 유효(남은 범위·대체 문서), 불확실(사유, 자동 인용 금지), 초안(확정 결정으로 인용 금지), 미등록(현재 유효성 미확인). 원격과 대조하지 못했으면 `verified: false`다.
4. 후보는 정본이 아니다. 상태를 확인하고 본문을 읽기 전에는 근거로 인용하지 않는다. "후보가 있어도 답이 있다는 뜻은 아니다. 후보가 없어도 문서가 없다는 뜻은 아니다"라는 안내를 항상 출력한다.
5. 후보에서 빼는 문서: 같은 조건의 `resolve`가 `results`로 내는 문서, 전체 대체·폐기 문서.
6. 후보와 점수 계산에서 모두 빼는 문서: `internal: true`, `.gitignore` 대상, Resolver의 제외 폴더, 심볼릭 링크.
7. 무시 여부를 확인하지 못했거나 `resolve`가 결과를 내지 않는 레포(manifest 없음, `drift` 등)에서는 후보도 내지 않는다.
8. 고른 레포의 고정 커밋만 읽는다. 기존 접근 권한과 비공개 범위를 넓히지 않는다.
9. 기본 꺼짐: 환경 변수 `OHMYAI_KNOWLEDGE_CANDIDATES`(가칭)가 정확히 `on`일 때만 실행한다. 그 밖에는 레포를 읽지 않고 사용 오류(2)로 끝낸다. 측정과 시험은 이 값을 켜서 한다. 이 확인을 없애거나, 공유 설정·설치 스크립트·훅·스킬에서 값을 `on`으로 넣거나, 도움말과 문서로 켜는 법을 안내하는 일이 "이용자 제공"이며 별도 Owner 승인을 받는다. 시험과 측정 명령 안에서만 켜는 것은 예외다.
10. 구현, 이용자 제공, 기본값 켜기(스킬이나 `resolve`가 자동으로 부르는 것)는 각각 다른 단계다. 제공과 기본값 켜기는 별도 Owner 승인을 받는다.
11. 옵션, 출력, 종료 코드, 방식은 아래와 같다.
    - 옵션: `--topic`(필수), `--repos`, `--types`, `--include-draft`, `--no-partial`, `--offline`, `--root`, `--format json|text`는 `resolve`와 뜻이 같다.
      - `--types`·`--include-draft`·`--no-partial`은 "같은 조건의 `results`"(5번)를 정하는 데만 쓴다. 후보의 종류를 거르지 않는다.
      - `--sort`는 받지 않는다.
    - 출력: stdout에는 json 또는 text 한 벌만 낸다. 안내와 오류는 stderr로 낸다.
      - json은 이 명령의 자체 형식이며 `coverage`, `candidates`, `note`를 담는다.
      - text도 같은 후보·상태·`verified`를 담는다.
      - 4번의 안내 문장은 `note`에 항상 넣는다.
    - 종료 코드: `resolve`와 같다.
      - 0: 정상. 후보 0건도 정상이다.
      - 1: 일반 오류.
      - 2: 사용 오류. `--topic`이 없거나 환경 변수가 `on`이 아닌 경우를 포함한다.
      - 3: 임시 폴더를 만들 수 없음.
    - 방식: 문서를 하나씩 읽어 단어 횟수와 길이만 남기고 본문은 버린다. 점수를 계산해 상위 10개만 유지한다.
      - 작업 트리의 미커밋 파일은 읽지 않는다.

하지 않는 것: 색인 파일, 캐시, Vector DB, 임베딩, 별도 서버, 상시 프로세스, 새 의존성, 후보를 `results`나 manifest로 자동 승격.

보류(DEFER): **FTS5**(SQLite 전문 검색). 폐기가 아니다. 지금은 쓰지 않고, 아래 조건이 달라지면 다시 비교한다(Owner 결정 2026-12-28, RPL-608).

- 장점: 별도 서버 없이 프로그램 안에서 도는 임베디드 검색이다. 한영 혼합 검색어 비교에서는 정답을 더 앞쪽에 놓았다.
- 지금 쓰지 않는 이유: 짧은 검색어와 한영 혼합 검색어의 정답 수는 같았고 문장 검색어는 서로 엇갈려 정확도 차이를 확인하지 못했다. 지금 방식이 더 단순하고 추가 시간이 짧았다(시제품 약 37ms 대 128ms).
- 재평가 조건: 아래 네 가지다. 근거 있는 임계값이 없어 수치는 모두 **미정**이다.
  - 문서 규모: 문서 수가 늘어 매번 전체를 읽는 비용이 커질 때.
  - 반복 검색량: 같은 문서를 자주 다시 검색해 색인을 만드는 비용을 나눌 수 있을 때.
  - 검색 품질: 상위 10개 안에서 정답을 놓치거나 순서가 문제가 될 때.
  - 리소스 비용: 시간이나 메모리에서 FTS5가 유리해질 때.
- 비교 기록: RPL-608 코멘트 [13081](https://ranikunlabs.atlassian.net/browse/RPL-608?focusedCommentId=13081)·[13083](https://ranikunlabs.atlassian.net/browse/RPL-608?focusedCommentId=13083)(비교표와 한계), [13105](https://ranikunlabs.atlassian.net/browse/RPL-608?focusedCommentId=13105)(한영 혼합 검색어의 순서 비교).
- 재평가는 도입 승인이 아니다. 도입하려면 이 절을 고치고 Owner 승인을 받는다.

### 13.2 개정 이력

- 2026-12-28에 §12.6의 (4)와 (5)를 이 절에 맞춰 고쳤다(RPL-608 코멘트 13124).
- 같은 날 §12.8 Q8·Q9에 "`resolve`와 MCP 기준"이라는 설명을 덧붙였다.
- 같은 날 §13.1의 "하지 않는 것"에서 FTS5를 빼 보류(DEFER)로 구분했다(Owner 결정 2026-12-28, RPL-608).
- 같은 날 §3·§4·§5·§12.7 INV-12·§12.8 차이 C를 고쳤다. 고정 커밋을 읽는 로컬 조회는 무시 여부를 확인하지 못하면 그 저장소를 뺀다(Owner 승인 2026-12-28, RPL-608).

### 13.3 재검토 조건과 현재 상태

**시작 조건** — §12.6 (4)에 적은 네 가지다. 하나라도 충족되면 다시 본다. 두 번째 조건이 **충족**됐다(아래 승인된 결정 1).

**채택 조건(모두 만족)** — 현재 **미충족**이다. 충족 여부는 작성자가 아닌 독립 검수자가 확인한다.

| 조건 | 현재 상태 |
|---|---|
| 후보를 별도 채점표로 잰다. 기존 PASS·PARTIAL·FAIL과 합치지 않는다 | 채점표를 `evals/`에 기록하지 않음 |
| 보충 세트에서 `results`에 없던 기대 문서가 후보에 나온다 | S01·S05에서 나옴. 기존 채점은 FAIL 그대로 |
| 기존 23문항의 `results`·`excluded`·기본 출력이 같다(회귀 확인일 뿐 후보 품질의 근거가 아니다) | 시제품에서 같음 |
| 금지 문서가 나온 문항이 기준 3건보다 늘지 않고, 정답 없는 문항의 후보 수를 기록한다 | Q13·Q14·Q17에서 나옴. S06·S07에도 10개씩 나옴 |
| 응답 크기와 실제 AI 입력 토큰을 잰다. 크기 상한은 측정값을 본 뒤 Owner가 정한다 | 크기 상한 미정. 토큰 증감 UNKNOWN |
| 답변 품질을 비교한다. 맞은 답이 줄지 않고 초안·미등록 문서의 잘못된 인용이 늘지 않는다 | 근거 1건. 독립 검수와 Owner 판단 필요 |
| 측정 결과를 `evals/knowledge-resolve/`에 기록한다 | 기록하지 않음 |

**`evals` 문서와의 관계.** 채택 조건의 정본은 이 절이다. `evals/knowledge-resolve/README.md`와 `supplement-baseline-2026-12-22.md`의 재검토 조건은 평가 당시의 기록으로 남긴다. 두 문서에는 이 절을 가리키는 한 줄만 넣었고, 수치와 문항은 고치지 않았다.

**승인된 결정** (2026-12-28 Owner 승인, RPL-608 코멘트 13124)
1. §12.1 결정 11번(2026-12-22, 별도 평가 세트 분리)은 시작 조건 두 번째의 "Owner 승인으로 확장"에 해당한다.
2. 조건을 "구현 시작 조건"과 "최종 채택 조건"으로 나눈다. 시작 조건의 충족은 채택을 뜻하지 않는다.

### 13.4 측정 요약 (로컬 시제품)

문서를 하나씩 읽어 단어 횟수와 길이만 남기고 상위 10개만 유지하는 방식이다. 새 프로세스, 중앙값.

| 문서 수 | 정본 조회만 | 정본 조회+후보 계산 | 추가 |
|---|---|---|---|
| 162 | 209ms, 최대 메모리 62MB | 239ms, 64MB | +30ms, +2MB |
| 1,620(복제) | 1,613ms, 98MB | 1,960ms, 108MB | +347ms, +10MB |

- 한 프로세스에서 함께 계산한 값이다. 별도 명령은 레포를 다시 읽으므로 두 명령을 차례로 쓰면 162개에서 약 448ms로 추정한다(209+239).
- 1,620개는 다른 부하가 섞여 시간은 참고만 한다.
- 답변 시험: 12문항, 조건별 2회. 33점 중 정본 조회만 21·21, 후보 포함 27·27이다.
- 잘못된 인용과 지어낸 답은 두 조건 모두 0건이다. 점수 차이는 두 문항에서만 났다.
- 답변 시험에서 조회 출력은 18,728자에서 30,110자로 늘었다(+61%, 글자 수이며 토큰이 아니다).
- 점수는 별도 채점자가 매겼고, 다른 검수자가 답안으로 합계를 다시 세어 같음을 확인했다.
- 토큰은 실행마다 차이가 커서 늘었는지 줄었는지 알 수 없다(UNKNOWN).
- 한계: 후보에 유리하게 고른 문항이고 표본이 작으며 채점 때 조건을 완전히 가리지 못했다. 평균 효과로 읽지 않는다.
- 답하는 AI가 연 문서 안에서 검색을 썼고, 시험 규칙이 이를 금지하는지 모호했다.
- 응답 크기: 후보 10개의 text 출력은 짧은 검색어에서 중앙 1,245자, 최대 2,638자다(제외 규칙 전).
- **제외 규칙(13.1의 6번)을 넣으면 정답이 보인 문항이 57개 중 짧은 검색어 48→47, 문장 50→50, 한영 혼합 55→53으로 바뀐다.** 두 명령의 대상 범위를 같게 두려고 이 손실을 받아들이는 안이다.
- 위 57문항 비교를 뺀 나머지 값(비용, 응답 크기, 13.3의 후보 출현, 답변 시험)은 제외 규칙을 넣기 전 시제품으로 쟀다. 규칙을 넣은 뒤의 재측정은 NOT_RUN이다.
