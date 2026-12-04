# OpenAI Codex 하네스 기능의 실행·집행 위치와 Rust 선택 이유 (수집 결과)

- 관찰 날짜: 2026-12-04
- 관찰 대상: `main` 브랜치 (커밋 SHA는 raw URL로 확인하지 못해 "main, 2026-12-04 관찰"로 기록)
- 역할: 사실 수집만 함. 아키텍처 추천·채택 판단은 하지 않음.
- 수집 방법: Bash curl만 사용. 레포 수정·설치·다운로드 코드 실행 없음.

## 접근 메모

- `https://developers.openai.com/codex/llms.txt`는 308 리다이렉트로 `https://learn.chatgpt.com/docs/` 아래로 이동한다. 이 파일은 `learn.chatgpt.com` 기준으로 수집했다.
- 각 문서는 `.md`를 붙여 받았다 (예: `https://learn.chatgpt.com/docs/hooks.md`).
- `https://learn.chatgpt.com/docs/security.md`는 Codex Security(코드 취약점 스캐너) 문서이고, 샌드박스·승인 문서가 아니다. 샌드박스 사실은 `sandboxing.md`와 `agent-approvals-security.md`에서 가져왔다.
- GitHub README와 `docs/install.md`, `codex-rs/Cargo.toml`은 raw URL로 받았다. `codex-rs/README.md`는 문서 링크 한 줄뿐이다.

## 항목별 사실

### 1. 샌드박스·승인 정책

| 사실 | 원문 인용 (30단어 이하) | URL |
|---|---|---|
| 샌드박스는 로컬 CLI·IDE·데스크톱 앱에서 OS 수준으로 집행된다. | "Codex uses platform-native enforcement on each OS." | https://learn.chatgpt.com/docs/sandboxing.md |
| macOS는 Seatbelt 사용. | "sandboxing works out of the box using the built-in Seatbelt framework." | https://learn.chatgpt.com/docs/sandboxing.md |
| Linux는 bwrap + seccomp 기본 사용. Landlock은 레거시 옵션. | "**Linux** uses `bwrap` plus `seccomp` by default." | https://learn.chatgpt.com/docs/codex-manual.md (라인 12362 부근) |
| Linux용 레거시 Landlock은 app-server Unix 소켓을 격리하지 못해 파일시스템 제한 정책에서 거부된다. | "The legacy Landlock option can't isolate app-server Unix sockets and is rejected for filesystem-restricted policies." | https://learn.chatgpt.com/docs/codex-manual.md (라인 13346 부근) |
| Windows는 네이티브 샌드박스(PowerShell), WSL2는 Linux 구현 사용. | "Codex uses the native Windows sandbox when you run in PowerShell and the Linux sandbox implementation when you run in WSL2." | https://learn.chatgpt.com/docs/sandboxing.md |
| 샌드박스 모드 3종: `read-only`, `workspace-write`, `danger-full-access`. | "`danger-full-access`: The agent runs without sandbox restrictions." | https://learn.chatgpt.com/docs/sandboxing.md |
| 승인 정책: `on-request`, `never`, granular(세분화). `untrusted`는 폐지됨. | "Codex and ChatGPT Work no longer support `approval_policy = "untrusted"`." | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| 기본 네트워크는 꺼져 있음. | "By default, the agent runs with network access turned off." | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| workspace-write에서도 `.git`, `.codex`, `.agents`, `.aws`는 읽기 전용으로 보호. | "Protection is recursive, so everything under those paths is read-only." | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| 승인 요청을 사용자 대신 reviewer 에이전트(Auto-review)가 판정할 수 있음. 판정 실패는 닫힘(fail closed). | "Prompt-build, review-session, and parse failures fail closed." | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| 네트워크 정책은 `network_proxy`로 도메인 allowlist 적용. 웹 검색·앱·MCP 연결 등은 이 프록시 범위 밖. | "It does not filter web search, app or connector tool calls, MCP server connections, browser or Computer Use activity" | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| 웹 검색 기본값은 실시간이 아닌 cached 인덱스. | "Codex defaults to using a web search cache to access results." | https://learn.chatgpt.com/docs/agent-approvals-security.md |

### 2. 관리형 정책 (managed policy)

| 사실 | 원문 인용 | URL |
|---|---|---|
| 관리자 강제 제약(requirements)은 사용자가 덮어쓸 수 없다. | "**Requirements**: admin-enforced constraints that users can't override." | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| 시스템 파일 위치: Unix는 `/etc/codex/requirements.toml`, Windows는 `%ProgramData%\OpenAI\Codex\requirements.toml`. | "System `requirements.toml` (`/etc/codex/requirements.toml` on Unix systems" | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| 우선순위(낮음→높음): 시스템 파일 → 클라우드 Agent Security 번들 → 레거시 `managed_config.toml` → macOS MDM(`com.openai.codex:requirements_toml_base64`). | "Higher-precedence layers override ordinary scalar and list values from lower layers." | 같은 URL |
| ChatGPT 로그인 + 지원 플랜이면 워크스페이스 요구사항을 서버에서 받아 로컬 클라이언트가 합성한다. | "supported local clients can receive admin-enforced requirements associated with the workspace." | 같은 URL |
| 값이 강제 규칙과 충돌하면 로컬 클라이언트가 호환 값으로 낮추고 사용자에게 알린다. | "if a value conflicts with an enforced rule, the local client falls back to a compatible value and notifies the user." | https://learn.chatgpt.com/docs/config-file/config-reference.md 및 managed-configuration.md (requirements 절) |
| 클라우드 정책 번들을 못 받고 캐시도 없으면 요구사항 없이 시작하지 않고 오류를 낸다. | "the cloud config bundle load returns an error rather than silently starting without the cloud-managed requirements layer." | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| ChatGPT 로그인을 쓰지 않는 조직은 자체 HTTPS 엔드포인트로 defaults·requirements를 배포할 수 있다. | "distribute defaults and requirements to Codex CLI and the desktop app from an HTTPS endpoint you operate." | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| managed defaults(`managed_config.toml`)는 시작 시 사용자의 `config.toml`과 CLI `--config`를 덮어쓰지만, 실행 중 사용자가 바꿀 수 있다. | "At startup, they override the user's local `config.toml` and any CLI `--config` overrides. Users can still change those settings during the current run" | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| managed defaults의 파일 위치: Unix `/etc/codex/managed_config.toml`. | "Linux/macOS (Unix): `/etc/codex/managed_config.toml`" | 같은 URL |
| 기본값(defaults)과 강제 요구(requirements)는 구분된다. 기본값은 사용자가 바꿀 수 있다. | "Defaults give members a starting configuration. They don't enforce a restriction" | 같은 URL |
| 로컬 설정은 관리 거부를 완화할 수 없다. | "Local configuration can't relax a managed denial." | 같은 URL |
| 관리형 hook은 사용자가 비활성화할 수 없다. `allow_managed_hooks_only`로 사용자·프로젝트 hook을 무시할 수 있다. | "Managed hooks from system, MDM, cloud, or `requirements.toml` sources are marked as managed, trusted by policy, and can't be disabled from the user hook browser." | https://learn.chatgpt.com/docs/hooks.md |
| OpenTelemetry 설정도 `requirements.toml`의 `[otel]`로 강제할 수 있다. | "Use `[otel]` in `requirements.toml` to configure log, trace, and metrics exporters independently" | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |

### 3. 훅·알림

| 사실 | 원문 인용 | URL |
|---|---|---|
| 훅 설정 위치: 시스템 `/etc/codex/hooks.json`, 사용자 `$CODEX_HOME/hooks.json`, 신뢰된 프로젝트 `.codex/hooks.json`, 그리고 `config.toml`의 `[hooks]`. | "Local Codex looks for `hooks.json` in the locations below." | https://learn.chatgpt.com/docs/hooks.md |
| 비관리형 훅은 실행 전 검토·신뢰가 필요하며, 훅 정의의 해시 기준으로 신뢰된다. | "Non-managed hooks must be reviewed and trusted before they run." | https://learn.chatgpt.com/docs/hooks.md |
| 훅 이벤트: SessionStart, PreToolUse, PermissionRequest, PostToolUse, PreModelRequest, PostModelRequest, PreCompact, PostCompact, UserPromptSubmit, SubagentStart, SubagentStop, Stop, Interrupt, SessionEnd. | (표 기준 목록) | https://learn.chatgpt.com/docs/hooks.md |
| 훅은 로컬 CLI에서 실행된다. 클라우드 오케스트레이션(Work + 로컬 컴퓨터 접근)에서는 Global MCP 훅만 서버에서 호출된다. | "Cloud orchestration supports only Global MCP hooks, even when a tool runs on a connected computer." | https://learn.chatgpt.com/docs/hooks.md |
| 원격 MCP 훅은 실패가 허용 쪽으로 열린다. | "A `PreToolUse` error, timeout, or malformed response can let the tool run." | https://learn.chatgpt.com/docs/hooks.md |
| 명령 훅은 `async: true`로 백그라운드 실행 가능. | "Set `async` to `true` to run a command hook in the background while Codex continues." | https://learn.chatgpt.com/docs/hooks.md |
| CLI 알림(`notify`)은 외부 프로그램을 실행한다. 현재 지원 이벤트는 `agent-turn-complete`뿐이다. | "Use `notify` to trigger an external program whenever Codex emits supported events (currently only `agent-turn-complete`)." | https://learn.chatgpt.com/docs/config-file/config-advanced.md (Notifications 절) |

### 4. MCP

| 사실 | 원문 인용 | URL |
|---|---|---|
| 전송 방식: STDIO(로컬 프로세스)와 Streamable HTTP. | "**Streamable HTTP servers**: Servers that you access at an address." | https://learn.chatgpt.com/docs/extend/mcp.md |
| Streamable HTTP는 Bearer 토큰, OAuth(CIMD·DCR 포함), ChatGPT 세션 인증을 지원한다. | "OAuth authentication, including Client ID Metadata Documents (CIMD) and Dynamic Client Registration (DCR)" | https://learn.chatgpt.com/docs/extend/mcp.md |
| OAuth 로그인 명령: `codex mcp login <server-name>`, 브라우저가 없으면 `--no-browser`. | "For a server that supports OAuth, run `codex mcp login <server-name>`." | https://learn.chatgpt.com/docs/extend/mcp.md |
| OAuth 토큰 저장소 설정: `mcp_oauth_credentials_store` = `auto \| file \| keyring`. 기본값은 문서에 명시되지 않음. | "Preferred store for MCP OAuth credentials." | https://learn.chatgpt.com/docs/config-file/config-reference.md |
| MCP 토큰 저장 파일 위치는 문서에 명시되지 않음 (UNKNOWN). CLI 로그인 자격 증명은 `auth.json`에 저장된다. | (해당 없음) | — |
| `startup_timeout_sec` 기본 10초, `tool_timeout_sec` 기본 60초. | "Timeout (seconds) for the server to run a tool. Default: `60`." | https://learn.chatgpt.com/docs/extend/mcp.md |
| OAuth 클라이언트 secret은 `config.toml`에 평문으로 저장된다. 문서가 private 파일 유지를 권고함. | "Codex saves the secret as `mcp_servers.example.oauth.client_secret` in `config.toml`. Keep that file private" | https://learn.chatgpt.com/docs/extend/mcp.md |
| 관리자는 `mcp_servers` 허용 목록으로 사용할 MCP 서버를 제한할 수 있다. 목록이 비어 있으면 모든 MCP가 비활성화된다. | "If `mcp_servers` is present but empty, the local client disables all MCP servers." | https://learn.chatgpt.com/docs/enterprise/managed-configuration.md |
| MCP 연결은 Codex 네트워크 프록시 정책 밖이다. | (위 1번 표 참조) | https://learn.chatgpt.com/docs/agent-approvals-security.md |

### 5. 인증

| 사실 | 원문 인용 | URL |
|---|---|---|
| 두 방식: ChatGPT 로그인(구독 접근), API 키(사용량 과금). | "Sign in with ChatGPT for subscription access" / "Sign in with an API key for usage-based access" | https://learn.chatgpt.com/docs/auth.md |
| 자격 증명 저장: `~/.codex/auth.json`(평문 파일) 또는 OS 자격 증명 저장소. | "Codex caches login details locally in a plaintext file at `~/.codex/auth.json` or in your OS-specific credential store." | https://learn.chatgpt.com/docs/auth.md |
| 저장소 선택 키 `cli_auth_credentials_store` = `file \| keyring \| auto \| ephemeral`. 로컬 시스템 requirements 또는 MDM으로만 강제되며 cloud 값은 무시된다. | "Set through the local system requirements file or macOS MDM; cloud-managed values are ignored." | https://learn.chatgpt.com/docs/config-file/config-reference.md |
| ChatGPT 로그인 토큰은 사용 중 자동 갱신된다. | "Codex refreshes tokens automatically during use before they expire" | https://learn.chatgpt.com/docs/auth.md |

### 6. Codex cloud

| 사실 | 원문 인용 | URL |
|---|---|---|
| 클라우드 작업은 OpenAI 관리 컨테이너(환경)에서 실행된다. 레거시 구조는 2단계: 설치(setup)는 네트워크 허용, 에이전트 단계는 기본 오프라인. | "Uses a two-phase runtime model: setup runs before the agent phase and can access the network to install specified dependencies, then the agent phase runs offline by default" | https://learn.chatgpt.com/docs/agent-approvals-security.md |
| 레거시 기준 에이전트 단계 인터넷 기본 차단. 설치 스크립트는 인터넷 접근 가능. | "By default, Codex blocks internet access during the agent phase. Setup scripts still run with internet access so you can install dependencies." | https://learn.chatgpt.com/docs/cloud/internet-access.md |
| 레거시: 클라우드 환경 secret은 설치 단계에만 있고 에이전트 단계 전에 제거된다. | "Secrets configured for cloud environments are available only during setup and are removed before the agent phase starts." | https://learn.chatgpt.com/docs/agent-approvals-security.md (레거시 항목) |
| 현재 환경은 설치 스크립트와 시작 스킬(start skill)을 기록한다. 환경 변수와 네트워크 secret을 구분한다. | "Install script: commands to install dependencies and prepare development assets." | https://learn.chatgpt.com/docs/environments/cloud-environments.md |
| 네트워크 secret은 프로그램에 placeholder를 주고, 프록시가 허용된 도메인에만 실제 값을 치환한다. | "Programs receive a placeholder; the proxy substitutes the real value for allowed destinations." | https://learn.chatgpt.com/docs/environments/cloud-environments.md |
| 기본 허용 도메인 프리셋(Package managers)이 있다. 명시 추가 도메인은 별도로 등록해야 한다. | "Add any other hosts your dependencies require under **Additional allowed domains**." | 같은 URL |
| 새 작업은 게시된 환경의 준비된 파일시스템에서 시작하고, 기존 작업은 자기 저장 상태를 유지한다. | "New task in a published environment: starts from the environment's prepared filesystem." | 같은 URL |
| 로컬 CLI에서 클라우드 작업 시작 가능(`codex cloud`). 로컬 컴퓨터가 오프라인이어도 새 클라우드 작업은 가능하다. | "Your computer can be offline." (새 클라우드 코딩 작업 행) | https://learn.chatgpt.com/docs/codex-manual.md (라인 5516 부근) |
| 로컬 실행과 클라우드 실행은 정책 체계가 다르다. 한쪽 정책이 다른 쪽 접근을 허용하지 않는다. | "A policy for one environment doesn't grant access to another." | https://learn.chatgpt.com/docs/sandboxing.md |

### 7. 상태·세션 저장·AGENTS.md

| 사실 | 원문 인용 | URL |
|---|---|---|
| 세션 전사본: 기본은 `CODEX_HOME` 아래 `history.jsonl`. 비활성화 가능. | "By default, Codex saves local session transcripts under `CODEX_HOME` (for example, `~/.codex/history.jsonl`)." | https://learn.chatgpt.com/docs/config-file/config-advanced.md |
| rollout 파일(세션 상세 기록)의 경로·형식은 문서에서 확인되지 않음 (UNKNOWN). | (해당 없음) | — |
| 로그 디렉터리 기본값 `$CODEX_HOME/log`. SQLite 경로는 `sqlite_home` 키. | "Directory where Codex writes log files; defaults to `$CODEX_HOME/log`." | https://learn.chatgpt.com/docs/config-file/config-reference.md |
| 재개: `/resume` 또는 `codex resume`으로 저장된 채팅을 이어간다. | "Use `/resume` while Codex is open, or run `codex resume`, to continue a saved chat." | https://learn.chatgpt.com/docs/codex-manual.md (라인 3599 부근) |
| AGENTS.md 로딩 순서 1: 전역. `$CODEX_HOME`(기본 `~/.codex`)의 `AGENTS.override.md`가 있으면 그것, 없으면 `AGENTS.md`. 첫 번째 비어 있지 않은 파일만 사용. | "Codex uses only the first non-empty file at this level." | https://learn.chatgpt.com/docs/agent-configuration/agents-md.md |
| 프로젝트 계층: 프로젝트 루트(보통 Git 루트)에서 현재 디렉터리까지 내려가며 디렉터리마다 `AGENTS.override.md` → `AGENTS.md`. 루트에서 아래로 이어 붙이며 가까운 파일이 뒤에 온다. | "Codex concatenates files from the root down, joining them with blank lines." | 같은 URL |
| 결합 크기 상한 기본 32 KiB (`project_doc_max_bytes`). 대체 파일명은 `project_doc_fallback_filenames`로 설정. | "Codex skips empty files and stops adding files once the combined size reaches the limit defined by `project_doc_max_bytes` (32 KiB by default)." | 같은 URL |

### 8. Rust로 다시 쓴 이유

| 사실 | 원문 인용 | URL |
|---|---|---|
| 공식 문서는 CLI가 Rust로 작성되었음을 명시한다. | "Codex is written in Rust, so it honors the `RUST_LOG` environment variable" | https://raw.githubusercontent.com/openai/codex/main/docs/install.md |
| 저장소 구조: `codex-rs/`가 Cargo 워크스페이스이며, `bwrap` 등 샌드박스 관련 크레이트가 워크스페이스에 포함된다. | Cargo.toml `members` 목록에 `"bwrap"`, `"cli"`, `"app-server"` 등이 있음 | https://raw.githubusercontent.com/openai/codex/main/codex-rs/Cargo.toml |
| 릴리스 바이너리는 Linux에서 `x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl` 아카이브로 제공된다. 설치 채널은 셸 스크립트·npm·Homebrew·GitHub Releases. | "Linux - x86_64: `codex-x86_64-unknown-linux-musl.tar.gz`" | https://raw.githubusercontent.com/openai/codex/main/README.md |
| DotSlash 파일을 제공해 개발자 전원이 같은 실행 파일 버전을 쓰도록 고정할 수 있다고 설명한다. | "Using a DotSlash file makes it possible to make a lightweight commit to source control to ensure all contributors use the same version of an executable" | https://raw.githubusercontent.com/openai/codex/main/docs/install.md |

**Rust 선택 이유 판정: 공식 근거 없음.**
- README, `docs/install.md`, `codex-manual.md`, 설정 문서에서 "왜 Rust로 다시 썼는지"를 설명한 문장은 찾지 못했다.
- 성능, 의존성 없는 설치, 샌드박스 바인딩을 이유로 명시한 공식 문장은 없다.
- 위 표의 내용은 "사실(Rust로 작성됨, bwrap 등이 같은 워크스페이스에 있음, 정적 musl 바이너리 제공)"이며, 이유를 뜻하지 않는다.
- 이유를 확인하려면 OpenAI 공식 블로그·릴리스 노트를 별도로 찾아야 한다 (이번 수집 범위 밖, UNKNOWN).

### 9. 텔레메트리(OTel)와 오프라인·장애 동작

| 사실 | 원문 인용 | URL |
|---|---|---|
| OTel 지원: `otel.exporter`는 `none \| otlp-http \| otlp-grpc`. 로그·트레이스·메트릭 exporter를 따로 설정한다. | "Select the OpenTelemetry exporter and provide any endpoint metadata." | https://learn.chatgpt.com/docs/config-file/config-reference.md |
| 원문 프롬프트 로깅은 opt-in (`otel.log_user_prompt`). | "Opt in to exporting raw user prompts with OpenTelemetry logs." | 같은 URL |
| 메트릭 기본 exporter는 `statsig`이며 `analytics.enabled`에 따른다. | "Setting this to `false` disables the built-in Statsig metrics exporter." | 같은 URL |
| 관리자 `[otel]`은 사용자 설정을 덮어쓴다. | "Enforce the specified OpenTelemetry settings. Each exporter replaces the entire corresponding exporter definition." | 같은 URL |
| 서버 장애·오프라인 시 CLI 동작(로컬 캐시, 재시도, 실패 처리)은 공식 문서에서 찾지 못함 (UNKNOWN). 관련 근거: 관리형 정책은 캐시가 없으면 오류로 멈춤(항목 2 참조), 클라우드 작업은 컴퓨터 오프라인에서도 생성 가능(항목 6 참조). | (해당 없음) | — |

## 3분류 요약 (근거가 있는 것만)

| 분류 | 항목 | 근거 |
|---|---|---|
| 로컬 집행 | 샌드박스 OS 집행(Seatbelt, bwrap+seccomp, Windows 샌드박스) | sandboxing.md, codex-manual.md 라인 12362 |
| 로컬 집행 | 승인 프롬프트 표시와 사용자 응답 처리 | agent-approvals-security.md |
| 로컬 집행 | 훅 실행(명령 훅, 비관리형은 신뢰 검토 필요) | hooks.md |
| 로컬 집행 | STDIO MCP 프로세스 실행, 로컬 `notify` 실행 | extend/mcp.md, config-advanced.md |
| 로컬 집행 | 인증 자격 증명 저장(`auth.json` 또는 OS 키링) | auth.md |
| 서버 집행 | 클라우드 작업의 컨테이너 인터넷 차단과 네트워크 secret 치환 프록시 | cloud-environments.md, cloud/internet-access.md |
| 서버 집행 | Work 클라우드 오케스트레이션 훅(Global MCP 훅만) | hooks.md |
| 서버가 정하고 로컬이 집행 | 관리형 requirements(클라우드 번들 → 로컬 클라이언트 합성·강제) | managed-configuration.md |
| 서버가 정하고 로컬이 집행 | 관리형 defaults(사용자가 실행 중 변경 가능) | managed-configuration.md |
| 서버가 판정하고 로컬이 집행 | Auto-review: 모델 기반 reviewer가 판정하고, 승인 대기 행위는 판정 후에만 실행 | agent-approvals-security.md, sandboxing (auto-review) |

## UNKNOWN 목록

1. Rust로 다시 쓴 이유: 공식 근거 없음 (수집한 문서 범위 내).
2. 서버 장애·오프라인 시 CLI의 재시도·캐시·실패 동작.
3. rollout 파일의 정확한 저장 경로와 형식 (문서는 `history.jsonl`만 명시).
4. `mcp_oauth_credentials_store`의 기본값 (`auto`가 기본인지 문서에 명시되지 않음).
5. MCP OAuth 토큰이 실제로 저장되는 파일 경로 (키링일 때 키 이름 포함).
6. `codex-rs/README.md`의 실질 내용 (문서 링크 한 줄뿐이라 확인 불가).
7. 커밋 SHA (raw URL로 확인 불가, "main, 2026-12-04 관찰"로 대체).
