# ohmyai CLI (사용자용 명령 파사드)

사용자가 Makefile·setup.sh 내부를 몰라도 플랫폼을 관리하도록 하는 얇은 명령 계층이다.
공식 이름은 `ohmyai`, 하위 호환 별칭은 `oh-my-ai`다. 두 이름은 같은 진입점
`scripts/oh-my-ai.mjs`와 같은 구현(`scripts/lib/oh-my-ai-facade.mjs`)을 공유한다. 별도 CLI 엔진은 없다.

## 처음 설치 (ohmyai가 아직 없는 환경)

`ohmyai` 명령은 설치 후에야 생긴다. 처음에는 저장소의 스크립트를 직접 실행한다.

```bash
git clone <oh-my-ai 저장소 URL> && cd oh-my-ai
./setup.sh --install-shared --dry-run     # 변경 없이 무엇이 만들어질지 확인
./setup.sh --install-shared               # 적용 (기존 사용자 파일은 덮어쓰지 않는다)
ohmyai status                             # 설치 결과 확인 (또는 node scripts/oh-my-ai.mjs status)
```

- **PATH 확인**: 링크는 `~/.local/bin`(`LOCAL_BIN`으로 변경 가능)에 만들어진다.
  `echo $PATH` 에 이 디렉터리가 없으면 셸 설정(`~/.bashrc`, `~/.zshrc` 등)에 추가하고 새 셸을 연다.
  `ohmyai status` 의 `PATH` 줄이 이 상태를 보여 준다.
- **플랫폼**: `install`, `doctor`, `update --apply` 는 bash가 필요하다.
  - Windows Native에서는 `UNSUPPORTED`를 출력하고 종료 코드 1로 끝난다(조용히 실패하지 않는다).
- `status` 는 Windows Native에서도 동작한다.
  - 생성물 drift 확인만 건너뛰고 `instructions WARN (unsupported)`로 표시하며 종료 코드는 0이다.
  - drift까지 보려면 WSL을 쓴다.
- **Windows에서는 WSL 안에서 위 절차를 실행한다.**
- `ohmyai doctor` 는 진입점 링크(`ohmyai`, `oh-my-ai`)가 둘 다 없으면 이 부트스트랩 안내를 함께 출력한다.

## 설치 링크

`setup.sh --install-shared` 가 기존 `safe_link` 정책으로 `~/.local/bin/ohmyai` 와
`~/.local/bin/oh-my-ai` 두 링크를 만든다. 기존 사용자 파일은 덮어쓰지 않는다.
`LOCAL_BIN` 환경 변수로 위치를 바꿀 수 있다. 셸 alias에 의존하지 않는다.

## 명령

| 명령 | 하는 일 | 위임 대상 |
|------|---------|-----------|
| `ohmyai version` / `--version` | `VERSION` + git 짧은 SHA(+dirty) | 직접 |
| `ohmyai status [--json]` | 한 화면 요약 (읽기 전용). OK/WARN/FAIL 집계 후 `doctor` 안내 | skill-discovery, merge-runtime-hooks, render-instructions(임시 복사본) |
| `ohmyai doctor [--strict]` | 점검 결과 + 상태별 수정 안내 + 안전 훅 보장 절(RPL-214). `--strict`에서는 `oh-my-ai` CLI가 실행 가능한 ready 상태가 아니면(absent·dangling·conflict·not-executable) 실패로 본다 | `setup.sh --doctor`, `setup.sh --doctor-dev-main-flow` |
| `ohmyai install [--profile N] [--dev-main-flow [--with-handoff] [--with-record-sync] [--with-spec]] [--apply]` | 기본은 dry-run. `--apply` 해야 변경 | `setup.sh --install-shared` / `--install-profile` / `--install-dev-main-flow` |
| `ohmyai update [--ref REF] [--apply]` | `git fetch` 후 기준 ref와 비교. 기준은 `--ref`, 없으면 현재 브랜치 upstream(`origin/dev`·`origin/main`·`origin/master`, 이름이 같을 때만), 그 밖엔 `origin/master` | git; `--apply` 시 render + shared + Core 링크 + doctor |
| `ohmyai config list|get|set` | 사용자 설정 조회·저장 | 직접 (`config.json`) |
| `ohmyai skills [--core\|--library\|--all] [--json]` | Skill 목록, 출처, explicit-only, 노출 상태 | skill-discovery |
| `ohmyai models status [--show-approver]\|validate\|diff\|check\|default\|apply\|rollback` | model policy 위임. `apply`·`rollback`은 `--apply` 필요(파사드 게이트, 스크립트로는 넘기지 않음). `status --show-approver`는 승인자 전체 표시를 스크립트에 그대로 넘긴다(기본은 스크립트가 마스킹). `default --role R --runtime RT --risk low\|medium\|high`(검수는 `--role reviewer --grade G`)는 지금 요청할 모델·강도를 출력하고, DENY면 1로 끝난다. 상태 줄(`ohmyai status`)은 `policy_status`(ACTIVE/DRAFT_*)를 그대로 읽고, 필드가 없는 구버전 #227에서만 `status`로 추론하며 `(inferred)`로 표시한다. 승인자는 스크립트가 준 값만 보여준다. 종료 코드는 스크립트 그대로. `scripts/model-policy.mjs`(#227)가 없으면 status는 "not available" 안내 후 0, 변경 명령은 2 | `scripts/model-policy.mjs` (정책 로직 없음) |
| `ohmyai knowledge init\|manifest\|check <docs-repo> [--apply]` | docs 레포에 AI 지식 구조(ADR-0008 §3.2 4칸, 머리말 템플릿, `knowledge-manifest.json`)를 갖춘다. `init`은 기본 계획만, `--apply`일 때 없는 파일만 생성(덮어쓰기 없음). `manifest`는 기본 stdout, `--apply`일 때 목록 파일 쓰기. `check`는 구조 오류·목록 drift면 exit 1. CI 예시: `templates/knowledge/knowledge-check.yml` | `scripts/lib/knowledge.mjs` |
| `ohmyai knowledge show <문서 id> [--offset N] [--format json\|text]` | 판정된 문서의 본문을 판정된 고정 커밋에서 읽는다. 모든 유형에서 찾는다. 긴 본문은 `--offset`으로 이어 읽고, 잘림 때 다음 명령을 출력한다. 경로 인자는 받지 않는다. | `scripts/lib/knowledge-show.mjs` |
| `ohmyai devai status [--json]` | devai 공개 주소 3곳(웹 화면, 로그인 연결 서버 `.well-known/oauth-authorization-server`, MCP `/mcp`)에 GET 한 번씩 보내 응답 여부를 본다(RPL-661). 결과는 응답함 / 응답 없음(시간 초과·연결 실패) / 예상과 다름으로 나뉜다. 세 곳 모두 응답 없음이면 인터넷 연결을 먼저 확인하라고 안내한다. 주소는 코드에 고정되어 환경변수·인자로 바꿀 수 없다. 쿠키·토큰·계정 정보를 보내지 않고, 리다이렉트는 따라가지 않으며, 저장하지 않는다. **응답함은 로그인이나 연결 성공을 뜻하지 않는다.** 한계: Node 22의 기본 fetch는 `HTTPS_PROXY`를 자동으로 쓰지 않는다(실측: 지정한 로컬 프록시로 CONNECT 0회). 프록시가 필수인 PC에서는 직접 연결이 막혀 세 곳 모두 "응답 없음"으로 나올 수 있다. 이것은 서비스 장애가 아니라 이 PC의 설정 문제다. 종료 코드 0(모두 응답), 1(하나라도 아님), 2(잘못된 인자). `--json`은 `schemaVersion`·`checkedAt`·`services[{name,state,httpStatus,ms}]`를 낸다 | 직접 (`scripts/lib/devai-status.mjs`, fetch 주입 시험) |
| `ohmyai help` / `--help` / `-h` | 사용법 | 직접 |

내부 명령 `hook`, `context-checkpoint`, `work-start`, `jira-ticket`, `work-view` 는 기존과 바이트 단위로 같게 동작한다.
Hook 설정과 스크립트가 `oh-my-ai <internal>` 형태로 호출하는 경로도 그대로다.

### status 출력 예 (정직성 구간)

저장된 설정 값, 실제 동작, 설치된 것, 이 소스를 구분해서 보여 준다. **저장된 값이 곧 실행된 값은 아니다.**

아래는 빈 HOME(임시 디렉터리)에서 이 소스를 대상으로 실행한 실제 출력 형식이다(RPL-214 시점). 값은 환경마다 다르다.

```
ohmyai status
  version       1.0.0 (git 23a414f, dirty)
  source        <repo path>  branch=<branch>  dirty=yes
  instructions  OK (generated files match sources)
  policy        execution=patch-with-approval (default)
  policy        approval=report (default)
  policy        run_mode=goal (default)
  policy        preset=standard (default)
  runtimes      claude: not detected (<CLAUDE_DIR>)  codex: not detected (<CODEX_DIR>)
  core skills   claude 0/14 · codex 0/14 (ready/total)
  hooks         claude: incomplete/enabled · codex: incomplete/enabled (configured/enabled)
  entrypoints   ohmyai=absent oh-my-ai=absent
  config        update.policy=CHECK · context.inject=on · preload=0
  update.policy    CHECK (default)
  context.inject   on (default)
  context.preload  0개 (default)
  integration   default: dev · ranikun-labs/oh-my-ai: master,dev (policy-file)
  merge method  rebase (policy-file)
  review policy <repo>/config/review-policy.json (기준: origin/dev)
  model policy  not configured
  -- setting vs effective (저장된 값과 실제 동작은 다를 수 있음) --
  update.policy    CHECK → 수동 · 자동 실행 동작 안 함
  context.inject   on → not effective: hooks not installed/other source
  context.preload  [] → not injected (empty list)
  -- 자동 갱신 (원격은 부르지 않음) --
  설치 SHA         확인 안 됨 (체크아웃 <설치본 SHA 12자리>) · 설치 미확정
  대상 SHA         확인 안 됨
  채널             미설정
  방식             수동 · 자동 실행 동작 안 함
  마지막 확인      기록 없음
  마지막 결과      기록 없음
  -- installed vs this source --
  entrypoint ohmyai    absent
  entrypoint oh-my-ai  absent
  core links    claude this=0 other=0 absent=14 · codex this=0 other=0 absent=14
  PATH          local bin NOT on PATH (see bootstrap in docs/harness/cli.md)
  -- discovery and guards --
  skill files   14/14 Core present in this source
  discovery     NOT_VERIFIED (requires runtime E2E)
  hook entries  claude configured=incomplete enabled=enabled · codex configured=incomplete enabled=enabled (registration is not protection)
  git-identity  not installed [현재 폴더의 저장소 기준]
  checks        OK 6 · WARN 37 · FAIL 0
  next          ohmyai doctor  (details and fix hints)
```

`status`는 안전 훅 보장 여부를 아직 별도 절로 판정하지 않는다. 그 판정은 `ohmyai doctor`의 `=== 안전 훅 보장 (등록 ≠ 보장) ===` 절이 한다(아래 doctor 절 참고).

- **설정 vs 실제**: `context.inject=on` 은 설치된 훅이 **이 소스**의 `oh-my-ai` 진입점을 가리킬 때만
  `effective: hook reads config (vX @ HEAD)` 가 된다. 아니면 `not effective`.
  `update.policy` 줄은 저장된 값과 실제 방식(자동·수동·끔, 자동 실행이 동작하는지)을 함께 보여 준다. `AUTO` 만 저장하고 `OH_MY_AI_AUTO_UPDATE=1` 이 없으면 동작 안 함이다.
- **설치 vs 이 소스**: 진입점과 Core 링크 대상이 이 체크아웃인지(`this`), 다른 체크아웃인지(`other`, 그 HEAD 포함) 보여 준다.
- **native discovery**: Skill 파일이 소스에 있어도 런타임이 실제로 발견·호출하는지는 확인하지 않는다.
  항상 `NOT_VERIFIED (requires runtime E2E)` 로 출력한다.
- **guard**: 훅 등록은 보호가 켜졌다는 뜻이 아니다. `git-identity` 는 현재 폴더의 저장소를 guard doctor와 같은 기준으로 읽는다(쓰기·네트워크 없음, 매핑 값 미출력).
  - `active`: 두 훅(pre-commit·pre-push)이 guard이고 매핑이 유효하며 `origin`에 맞는 규칙이 있다. 인증된 계정의 증명은 아니다.
  - `규칙 없음`: 훅과 매핑은 갖춰졌지만 `origin`에 맞는 규칙이 없다. 커밋은 경고만 하고 통과하며 push는 막힌다.
  - `규칙 확인 못 함`: 훅과 매핑은 갖춰졌지만 `origin`이 없거나 주소를 해석할 수 없다.
  - `inactive`: 일부만 갖춰졌거나 다른 도구의 훅이다. 괄호에 훅별 상태와 매핑 상태 코드를 적는다.
  - `not installed`: 두 훅이 모두 없다.
  - `확인 못 함`: 저장소 밖이거나 훅·매핑을 읽지 못했다. 함께 나오는 doctor 명령으로 확인한다.
- `status --json` 에는 같은 내용이 `honesty` 객체로 들어 있다.
- **자동 갱신**: `status --json` 의 `auto_update` 객체와 같은 내용이다. 로컬 기록과 이미 받아 둔 ref 만 읽는다.
  - `installed_sha`: 자동 갱신이 설치까지 확인한 버전. 기록이 없으면 `null`(확인 안 됨)이다. `checkout_sha` 는 지금 체크아웃된 버전이고 설치됐다는 뜻이 아니다.
  - `install_state`: 지금 체크아웃된 버전의 설치 확인 여부. `confirmed`·`running`(설치 진행 중)·`unconfirmed`(설치 미확정: 두 SHA가 다르거나, 실패했거나, 기록이 없거나, 코드만 옮겨짐).
  - `target_sha`: 채널 기준 ref 의 로컬 값. 채널을 정하지 않았거나 받아 둔 것이 없으면 `null` 이고 `target_note` 가 `확인 안 됨` 이다.
  - `mode.value`: `auto`(자동)·`manual`(수동)·`off`(끔)·`unknown`(설정을 읽지 못함). `mode.active` 는 이 명령을 실행한 환경의 설정으로 자동 갱신이 도는지이고, 아니면 `mode.reason` 에 이유가 있다.
  - `last_checked_at`: 마지막으로 확인을 시도한 시각.
  - `last_result.outcome`: `success`(성공)·`failed`(실패)·`skipped`(건너뜀)·`deferred`(미룸). `reason` 에 이유가 있다. 미룸과 작업 트리·브랜치 때문에 건너뛴 결과는 상태 파일이 아니라 안내 기록(`auto-update-skip-notice` 의 `last_skip`)에 남는다.
  - `honesty.settings` 와 `checks` 의 `auto-run NOT IMPLEMENTED` 값은 기존 소비자를 위해 그대로 둔다. 실제로 도는지는 `mode.active` 로 본다.

- instruction drift: 원본 레포를 쓰지 않는다. 임시 디렉터리에 복사한 뒤 `render-instructions.sh`를 돌리고
  생성물 5개(`CLAUDE.md`, `claude/CLAUDE.md`, `AGENTS.md`, `MINE.md`, `skills/skill-index.json`)를 비교한다.
- runtime 경로: Claude는 `CLAUDE_DIR`(기본 `~/.claude`), Codex 설정은 `CODEX_DIR`(기본 `~/.codex`),
  Codex Skill 루트는 `AGENT_DIR`(기본 `~/.agents`)을 쓴다. `setup.sh`와 같은 규칙이다.
- execution mode: `HARNESS_EXECUTION_MODE` → `HARNESS_PROFILE`의 local profile → 기본 `patch-with-approval` 순서다.

### doctor 수정 안내 매핑

| 상태 | 의미 | 안내 |
|------|------|------|
| stale-source | 이동 전 옛 경로(`skills/<id>`)를 가리키는 링크 | 링크를 직접 제거 후 `ohmyai install --apply` |
| dangling | 대상이 없는 깨진 링크 | 출력의 `rm` 안내대로 제거 후 재설치 |
| legacy-dir-link | skills 디렉터리 전체가 repo 링크 | 직접 제거 후 재설치 |
| conflict / exists-local | 사용자 파일과 충돌 | 설치기는 보존한다. 내용을 확인해 직접 옮기거나 유지 |
| missing | 아직 설치되지 않음 | `ohmyai install --apply` (프로필은 `make init-profile PROFILE=<name>`) |
| incomplete | 구성 요소 미완성 | `ohmyai install --apply` 재실행 |

### 성공·경고·실패 판정 (RPL-205)

| 명령 | 상태 | 끝에 나오는 내용 | 종료 코드 |
|------|------|------------------|-----------|
| `install --apply`, `update --apply` | 필수 Skill 모두 연결 (정책상 일부러 뺀 Codex Skill은 `skip:`) | `OK (...)` | 0 |
| `install --apply`, `update --apply` | 단계는 끝났지만 필수 Skill 원본이 체크아웃에 없음 (또는 확인 불가) | `WARN (...)` 에 빠진 이름과 다음 행동 | 0 |
| `install --apply`, `update --apply` | 단계 실패. 같은 이름의 사용자 파일이 있어 연결하지 못한 경우와 `work-start`·`work-assignment`·`ci-watch` 원본 누락 포함 | stderr 에 `PARTIAL` 과 실패 사유 목록 | 1 |
| `install --apply`, `update --apply` | 단계는 끝났지만 커밋 전 훅(`.git/hooks/pre-commit`)을 연결하지 못함 (원본 없음, 훅 폴더에 쓸 수 없음) | `WARN (...)` | 0 |
| `setup.sh --install-shared` (`make install-shared`) | 위와 같이 커밋 전 훅을 연결하지 못함 | `Git pre-commit hook: incomplete`, `done with warnings` | 0 |
| `setup.sh --install-shared` (`make install-shared`) | 커밋 전 훅 원본은 있는데 훅 자리에 깨진 링크가 있음 (보존하고 `FAIL:` 로 보고) | `=== incomplete: ...` | 1 |
| `setup.sh --install-shared` (`make install-shared`) | 필수 Skill 일부만 연결 (아래 줄의 세 Skill 을 뺀 나머지의 원본 누락·이름 충돌) | `Core skills: incomplete`, `done with warnings` | 0 |
| `setup.sh --install-shared` (`make install-shared`) | `work-start`·`work-assignment`·`ci-watch` 중 하나라도 원본 누락·이름 충돌 | `=== incomplete: ...` | 1 |
| `install`, `doctor --strict` | 커밋 전 훅을 일부러 걸지 않음: 사용자 훅 보존, 연결된 worktree, git 저장소 아님, `core.hooksPath` 등 체크아웃 밖의 훅 폴더 | 안내 줄 | 훅 때문에 실패하지 않음 |
| `doctor` | 누락·충돌이 있어도 보고만 함 | `doctor exit: ...` 와 위쪽의 상태별 안내 | 0. 단 Codex 쪽 `dev-main-flow`·`adaptive-goal-closure`·`engineering-communication-ko` 가 연결되지 않았으면 1 |
| `doctor --strict` | 누락·충돌·CLI 미준비·커밋 전 훅 미연결 | `doctor exit: ... (strict)` | 1 |

- `WARN` 이 종료 0 인 이유: 원본 누락은 다시 설치해도 풀리지 않는다. 종료 코드로 성공을 판정하는 호출자가 재설치를 반복하지 않게 한다. 스크립트에서 엄격히 막으려면 `doctor --strict` 를 쓴다.
- 자동 갱신은 고정(detached) 설치본과 브랜치 설치본 모두 켜 두었을 때(`OH_MY_AI_AUTO_UPDATE=1`) 새로 시작한 세션(훅 입력의 `source` 가 `startup`)에서만 한다. 재개·정리·압축·분기와 알 수 없는 시작 종류에서는 바꾸지 않는다.
- 브랜치 설치본도 고정 설치본과 같은 절차(임시 시험 → 백업 → 이동 → `make install-shared` → 확인, 실패하면 되돌림)로 갱신한다. 코드만 옮기고 설치를 빠뜨리지 않는다.
  기본 브랜치에 있고, 작업 트리가 깨끗하고, 로컬 전용 커밋이 없을 때만 fast-forward 한다. 다른 Claude·Codex 프로세스가 있으면 미룬다. 실패하면 브랜치를 이전 커밋으로 되돌리고 추적 설정은 그대로 둔다.
  이전 버전의 하네스가 코드만 옮기고 남긴 설치본은 다음 확인 때 지금 버전을 설치한다. 그 전에 막히거나 원격 확인에 실패해도 표시(`last_update_result.code_only_sha`)를 지우지 않는다.
  원격 확인 실패나 로컬 커밋으로 건너뛰면 이유와 다음 명령을 하루 1회 알린다.
- 이 자동 갱신은 종료 코드만 보지 않는다. `make install-shared` 가 0 으로 끝나고, 필수 Skill 원본이 모두 있고(`--missing-core`), `setup.sh --doctor --strict` 가 통과해야 `succeeded` 다.
  종료 0 이지만 덜 연결됐으면 `warn`, 설치 중 체크아웃이 바뀌었으면 `unknown` 이다. 0 이 아니면 이전 버전으로 되돌리고 `failed`, 되돌리지 못하면 `halted` 로 멈춘다.
  `warn` 과 `halted` 는 스스로 다시 설치하지 않는다. 빠진 이름은 새 세션의 Core Skill 안내와 `doctor` 로 확인하고, 해결한 뒤 `make install-shared` 를 실행한다.
- 마지막 자동 갱신이 실제로 무엇을 했는지는 `doctor` 의 `자동 갱신 결과` 한 줄로 확인한다. 원본은 상태 파일 `auto-update-state.json` 의 `last_update_result`(`result`, `at`, `from_sha`, `to_sha`, `channel`, `reinstalled`, `reason`)다.

  | `result` | 뜻 | `doctor` |
  |---|---|---|
  | `updated` | 버전이 실제로 바뀜(`from_sha` → `to_sha`) | 정상 |
  | `already_latest` | 원격을 확인했고 이미 최신. 같은 버전을 다시 설치했으면 `reinstalled: true` | 정상 |
  | `channel_blocked` | 채널·브랜치·이력이 맞지 않거나 채널 기준을 확인하지 못해 옮기지 않음 | `WARN` |
  | `remote_unknown` | 원격에서 받지 못해 최신인지 모름 | `WARN` |
  | `failed` | 시험·전환·설치 실패, 또는 설치가 덜 됨(`warn`)·멈춤(`halted`) | `WARN` |

  - `channel_blocked`·`remote_unknown` 이어도 지금 버전을 다시 설치했을 수 있다(`reinstalled: true`). `install_status` 의 `succeeded` 는 설치가 끝났다는 뜻일 뿐 갱신됐다는 뜻이 아니다.
  - 진행 중·미룸·미판정은 이 필드에 적지 않는다(미룸·건너뜀은 `status` 의 마지막 결과로 본다). 6시간 안에 다시 열어 확인하지 않은 세션은 앞선 결과와 그 시각을 그대로 둔다.
  - `updated`·`already_latest` 여도 설치가 확정되지 않았거나 그 뒤 설치본이 바뀌었으면 `WARN` 이다.
  - 표시용 값이다. 갱신·재시도 판단과 `doctor` 종료 코드에는 쓰지 않는다. 기록하지 못해도 세션은 그대로 시작한다.
  - 브랜치 설치본은 처음 옮기기 전까지 이 필드만 든 파일이 생긴다. 옮긴 뒤에는 `install_branch` 가 함께 적히며, 이 기록은 고정(detached) HEAD 의 관리 기록으로 쓰지 않는다.

## update 동작

- CHECK(기본): fetch 후 `ahead / behind / dirty` 를 보고한다. 아무것도 바꾸지 않는다.
- `--apply`: 아래 조건을 모두 만족할 때만 `git merge --ff-only` 를 수행한다.
  - 작업 트리가 clean
  - **기준 ref의 브랜치와 현재 브랜치가 같은 경우**: `--ref origin/<현재 브랜치>` 로 명시했거나, `--ref` 없이 현재 브랜치 upstream이 `origin/<같은 이름>`인 경우(dev·main·master만). 그 밖의 브랜치에서 `--ref` 없이 실행하면 거부한다(실수로 feature 브랜치를 옮기지 않도록).
  - **같은 레포의 다른 worktree 중 미커밋 변경이 있는 것이 없음.** 있으면 목록을 보여 주고 거부한다
    (다른 Writer가 작업 중일 수 있다). 현재 worktree는 제외한다.
  - 로컬과 ref가 분기(diverged)되지 않음
  - 실패하면 변경 없이 종료
  - 성공 후 `render-instructions.sh` → `setup.sh --install-shared` → `--install-core` → `--doctor` 를 실행한다.
    새로 가져온 커밋이 없어도 실행한다. 한 단계가 실패해도 나머지를 실행하고 `PARTIAL` 과 exit 1 로 끝난다.
  - `--install-shared` 는 신규 설치와 같은 단계다. 빠진 CLI·지침 링크와 관리 훅을 채우고 사용자 훅·설정은 보존한다.
    직접 지운 관리 훅은 다시 생긴다. Claude 훅을 `disableAllHooks` 로 껐다면 그 값은 보존되고, 결과는 신규 설치처럼 `PARTIAL` 이다.
    `~/.local/bin/oh-my-ai` 자리에 사용자 파일이 있어도 그 파일은 보존되고 결과는 `PARTIAL` 이다.
  - 갱신을 실행한 프로세스는 갱신 전 코드다. 이 단계가 없던 버전에서 올릴 때는 `update --apply` 를 한 번 더 실행해야 훅이 병합된다.
- `--force-worktrees`: 위 worktree 거부를 무시한다. **사람 전용 override다.** 에이전트나 자동화는 이 플래그를 붙이지 않는다.
  사용하면 경고를 출력하고 진행한다.
- merge·rebase·stash는 자동으로 하지 않는다.
- `update.policy` 는 새 세션의 자동 갱신 방식만 정하고 이 명령에는 영향이 없다. `AUTO` 는 `OH_MY_AI_AUTO_UPDATE=1` 이 함께 있어야 실행된다.

### update 기준 ref 선택 (RPL-612)

| 상황 | 기준 ref | `--apply` |
|---|---|---|
| `--ref REF` 지정 | REF 그대로 | 기존 조건대로 |
| `dev` 가 `origin/dev` 추적 | `origin/dev` | clean fast-forward 허용 |
| `master` 가 `origin/master` 추적 | `origin/master` | clean fast-forward 허용 |
| `main` 이 `origin/main` 추적 | `origin/main` | clean fast-forward 허용 |
| 기능 브랜치(예: `feature/x`) | `origin/master`(보수적 기본값) | `--ref origin/feature/x` 명시가 없으면 거부 |
| detached HEAD / upstream 없음 / origin이 아닌 원격 / upstream 이름 불일치 | `origin/master` | 기존 조건대로 |

- 기준을 고른 이유는 `basis` 줄에 한 줄로 출력한다.
- 추측으로 dev나 main을 고르지 않는다. 기능 브랜치를 `origin/master` 기준으로 두는 이유는 명시 없이 기능 브랜치를 옮기지 않기 위해서다(비교 결과는 master 기준이라 참고용으로만 본다).
- 안전 조건(clean 트리, fast-forward 전용, 다른 worktree 보호, diverged 거부, 실패 시 HEAD 보존)은 기준 ref와 무관하게 그대로다.

## config

- 위치: `${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/config.json`, 권한 0600, 임시 파일 쓰기 후 rename.
- 파일에는 명시적으로 set한 키만 저장한다.

| 키 | 값 | 기본 |
|----|----|------|
| `update.policy` | `OFF` \| `CHECK` \| `AUTO` | `CHECK` |
| `update.channel` | `dev` \| `prod` | 미설정 (`get` 은 `null`, `list` 에는 나오지 않음) |
| `context.inject` | `on` \| `off` | `on` |
| `context.preload` | Core skill id 목록 (`set`은 쉼표 구분, 빈 문자열은 빈 목록) | `[]` |

- 알 수 없는 키나 섹션, 잘못된 값은 거부한다. 깨진 파일은 읽기 단계에서 보고하며 덮어쓰지 않는다.

### 설치 채널 `update.channel` (RPL-481)

설치본이 DEV인지 PROD인지 정하고 확인한다. 정하기: `ohmyai config set update.channel dev`. 확인: `ohmyai doctor` 의 `=== 업데이트 채널 ... ===` 절.

고정(detached) 설치본의 자동 갱신은 이 값으로 기준 브랜치를 정한다. 브랜치를 체크아웃한 설치본은 그 브랜치가 채널의 브랜치와 같을 때만 자동 갱신한다. **수동 명령 `ohmyai update` 는 이 값을 아직 따르지 않는다.** 문서 유효 판정(`knowledge resolve`)과 모델 정책도 채널과 무관하다.

**문서 조회에서 `dev`일 때 달라지는 것은 "검토 중" 표시 하나다(RPL-608).** 문서 저장소 `dev`에만 있거나 `dev`에서 바뀐 문서의 개수를 `knowledge resolve` 끝에 한 줄로 알리고, 목록은 `--include-draft`일 때 보여 준다. `knowledge show`는 main 본문만 보여 주고 `dev` 변경은 있다고만 알린다. json에는 `in_review` 필드가 더해진다. `dev`를 읽지 못하면 "확인 못 함"으로 쓰고 main 결과는 그대로다. 채널이 미설정·`prod`이거나 `doctor`에서 `확인 못 함`이면 출력이 바뀌지 않는다.

| 상황 | `doctor` 표시 |
|---|---|
| 미설정 | `채널 미설정` 과 설치 SHA. 브랜치 이름으로 채널을 추측하지 않는다 |
| `dev` | 기준은 `origin/dev` |
| `prod`, `origin/main` 에 채널 기능이 있음 | 기준은 `origin/main` |
| `prod`, `origin/main` 에 채널 기능이 없음 | `WARN` PROD는 아직 준비되지 않음 |
| 기준 ref 가 로컬에 없거나 읽지 못함 | `WARN` 확인 못 함. 준비됨으로 보지 않는다 |
| 설치 커밋이 기준 브랜치 이력에 없음 | `WARN` 과 두 SHA. 로컬에서 만든 커밋이나 작업 브랜치도 여기에 든다 |
| 설정 파일이 깨짐(직접 적은 잘못된 채널 값 포함) | 미설정과 같게 보고 `WARN` |

고정 설치본의 자동 갱신(`OH_MY_AI_AUTO_UPDATE=1`)은 새 버전을 받은 뒤 다시 판정해 다음과 같이 동작한다.

| 상황 | 자동 갱신 |
|---|---|
| `dev`, 설치본이 `origin/dev` 의 이전 버전 | `origin/dev` 로 갱신 |
| `prod`, 준비됨, 설치본이 `origin/main` 의 이전 버전 | `origin/main` 으로 갱신 |
| 미설정 | 기존 기준 `origin/master`. 설치본이 그 이력에 없으면 옮기지 않고 채널을 정하는 방법을 알린다 |
| PROD 미준비, 기준 확인 못 함, 설치본이 기준 이력에 없음, 설정 파일이 깨짐 | 체크아웃·설치·설정을 바꾸지 않고 이유를 한 줄 알린다 |
| 옮길 버전이나 지금 버전이 `update.channel` 을 아는지 확인되지 않음 | 위와 같음(모르는 버전은 설정 파일 전체를 무시한다) |
| 시험하는 동안 채널 설정이 바뀜 | 미루고 다음 새 세션에 다시 본다 |

- 브랜치를 체크아웃한 설치본에서 채널을 정했는데 브랜치가 다르면(예: `prod` 인데 `dev` 브랜치) 갱신하지 않고 이유를 알린다. 브랜치를 자동으로 바꾸지 않는다. PROD 미준비·확인 못 함·이력 불일치·깨진 설정도 위 표와 같다. 미설정이면 지금 브랜치를 그대로 따라간다.
- 채널을 바꿔도 되돌아가지 않는다. `dev` 에서 `prod` 로 바꾸면 `origin/main` 이 지금 설치본을 포함할 때까지 그대로 있다.
- 한계: 승격이 merge commit 이면 `prod` 에서 `dev` 로 바꿀 때도 막힌다. 그 승격 커밋이 `origin/dev` 에 없기 때문이며, `main` 을 `dev` 로 동기화하면 풀린다.
  바로 풀려면 채널을 되돌리거나, 설치 저장소에서 `git fetch origin dev` → `git checkout --detach origin/dev` → `make install-shared` 를 실행한다. `make install-shared` 가 끝에 새 버전을 자동 갱신 대상으로 기록한다(`record-managed-head`).
- 한계: 승격이 merge commit 이면 승격 전 중간 `dev` 커밋도 `origin/main` 의 이력이다. 그 커밋의 설치본은 `prod` 에서 불일치가 아니라 이전 버전으로 보이고, 다음 갱신 때 `origin/main` 으로 옮겨진다.
- 이력을 일부만 받은(얕은) 클론에서 이력 관계를 확인하지 못하면 옮기지 않는다.
- PROD 준비 여부는 `origin/main` 에 `scripts/lib/update-channel.mjs` 가 있는지로 판단한다.
- 로컬에 이미 받아 둔 ref 만 본다. `doctor` 가 새로 받지 않으므로 기준 SHA 는 최신이 아닐 수 있다.
- 채널 `WARN` 은 `doctor` 와 `doctor --strict` 의 종료 코드를 바꾸지 않는다.
- 이 키를 모르는 옛 버전은 키가 든 설정 파일 전체를 거부하고 기본값으로 동작한다. 옛 버전으로 되돌릴 때는 `config.json` 에서 `update.channel` 항목을 먼저 지운다. 미설정으로 되돌리는 방법도 같다.

### 런타임 동작 (Hook 경로)

`UserPromptSubmit` 과 `SessionStart` 가 이 설정을 읽는다. 설정을 읽지 못하면 **기본값(on, preload 없음)** 으로 동작하고
Hook은 항상 exit 0 이다. `SessionStart` 에서만 세션당 한 번 경고 시스템 메시지를 띄우고, `ohmyai status` 가 config FAIL로 보여 준다.

- `context.inject=off` 가 끄는 것 (advisory 문구만):
  - 스킬 후보(`Skill routing candidates`), toil / handoff / PR / project-context 힌트, work-start 제안
  - `SessionStart` 의 `automation-backlog.md` 주입과 `context.preload` 주입
- `context.inject=off` 가 **끄지 않는 것**:
  - **Jira-first 힌트.** 중복 이슈 방지와 Jira Create/Update 승인 경계를 알리는 안전 문구라서 주입 설정으로 끄지 않는다
    (설정이 꺼져도 Jira 생성 승인과 Git Write 승인은 그대로 필요하다).
  - 라우팅·state 쓰기(toil 후보 기록), 실패 진단 문구, 가드, checkpoint 훅, telemetry.
- `context.preload` (Core skill id 목록): `SessionStart` 에 **`id — summary` 한 줄씩** 주입한다. 경로는 줄마다 넣지 않고 헤더 한 번으로 안내하며, id → SKILL.md 는 skill discovery 로 해석한다. 본문은 넣지 않는다.
  - 요약은 60자(말줄임 `…` 포함)로 자른다. 항목을 통째로 빼지 않는다.
  - 바이트 상한 **2048 bytes** (블록 전체, 헤더 포함). 그래도 넘으면 빠진 항목을 `+N more not shown` 한 줄로 명시한다.
  - 측정: Core 12개 전부 = 1471 bytes (상한 이내, 단일 항목 약 120 bytes).
  - `inject=off` 이면 preload도 주입하지 않는다. 소스에 없는 id는 `(missing source; not preloaded)` 로 표시한다.

## Core skill 분류 (단일 원본)

Tier 는 `scripts/lib/skill-discovery.mjs` 가 Skill마다 계산한다. 우선순위:

1. 물리 그룹: `skills/core/<n>/` → core, `skills/library/<n>/` → library (그룹이 이긴다)
2. frontmatter `metadata.tier: core | library`
3. `TRANSITIONAL_CORE_IDS` (과도기 목록, 같은 파일). Skill을 그룹으로 옮기면 이 목록에서 뺀다.

`ohmyai install --apply` 는 shared 설치 뒤 Core 를 claude/codex skill 디렉터리에 심볼릭 링크한다.
예외: 명시 전용(`disable-model-invocation: true`) Skill 은 `agents/openai.yaml` 에 `allow_implicit_invocation: false` 가 있을 때만 Codex 루트에 링크한다. 없으면 `skip:` 사유를 출력하고 링크하지 않는다 (Codex 암묵 호출 방지). 정책 파일을 추가한 뒤 다시 install 하면 링크된다.
이미 있는 사용자 파일·디렉터리·옛 링크는 덮어쓰지 않고 `FAIL` 로 보고하며 `PARTIAL` 요약과 exit 1 이 된다. Skill 루트가 옛 디렉터리 링크이거나 디렉터리가 아니면 그 런타임 전체가 `FAIL` 이다.
Library 는 기본으로 링크하지 않고 `--with <id>` 로만 추가한다. `ohmyai update --apply` 는 fast-forward 뒤 render → shared → Core 링크 → doctor 를 같은 방식으로 판정한다.
`batch-report` 처럼 소스가 없는 Core id 는 `missing-source` 로 표시되고 링크되지 않는다. 이때 install·update 의 마지막 줄은 `WARN` 이다.

## 안전 경계

- 파사드는 Hook, guard, 권한 파일을 직접 쓰지 않는다. 쓰기는 `setup.sh`(install/doctor 위임)와 `config.json` 뿐이다.
- `status`, `skills`, `update`(check 모드), `config list/get` 은 읽기 전용이다. 생성물 drift 확인은 임시 복사본에서만 한다.
- `install` 은 기본이 dry-run이다. 기존 사용자 파일과 디렉터리는 `setup.sh` 정책대로 보존된다.
- 설치 경로는 `CLAUDE_DIR`, `CODEX_DIR`, `AGENT_DIR`, `LOCAL_BIN`, `XDG_CONFIG_HOME` 환경 변수로 바꿀 수 있다. 테스트는 모두 임시 디렉터리를 쓴다.

## 플랫폼

- 순수 Node로 구현된 명령: `version`, `status`(drift 제외), `skills`, `config`, `help`.
- `doctor`, `install`, `update --apply` 는 bash·sh 가 필요하다.
- Windows Native에서 `doctor`, `install`, `update --apply` 는 `UNSUPPORTED` 를 출력하고 종료 코드 1로 끝난다. 조용히 실패하지 않는다.
- `status` 는 Windows Native에서도 종료 코드 0으로 끝난다(`--json` 포함).
- `status` 의 drift 확인은 bash·sh 가 필요하다. Windows Native에서는 `instructions WARN (unsupported)` 로 표시한다.
- drift까지 확인하려면 WSL을 쓴다.

## 테스트

```bash
make test-oh-my-ai-cli      # scripts/test-oh-my-ai-cli*.mjs (임시 HOME/XDG, 로컬 bare 원격, 네트워크 없음; doctor·install·update 케이스는 파일을 나눠 러너 300초 제한에 여유를 둠)
make test-skill-discovery
make test-routing-fixtures
make test-work-start-fixtures
```

테스트 범위: version, status JSON 필드와 drift 감지(읽기 전용 확인), config 검증과 파일 모드, update check/apply 의
clean·behind·dirty·diverged·fetch 실패 경우, 비기본 브랜치·다른 worktree 거부와 `--force-worktrees`,
install dry-run 무변경과 두 링크 생성, doctor 위임·수정 안내·부트스트랩 안내,
skills 분류, help/--help 동일성, 내부 명령 호환 smoke,
`context.inject=off` (advisory 제거, Jira-first 유지, backlog 제거), `context.preload` 내용과 2048 바이트 상한,
설정 파일 손상 시 기본값 fallback과 exit 0, status의 AUTO 표시와 effective 판정.
