# Claude Code 하네스 집행 위치 조사 (수집 전용)

- 관찰 날짜: 2026-12-04
- 방법: Bash curl로 공식 문서(`https://code.claude.com/docs/en/*.md`)를 읽음. 시작점은 `https://code.claude.com/docs/llms.txt`. WebFetch 미사용.
- 범위: 사실 수집만 함. 아키텍처 추천·채택 판단 없음.
- 주의: 문서에 적힌 내용만 사실로 적었다. 문서가 명시하지 않은 항목은 "UNKNOWN" 또는 "간접 근거"로 표시했다.
- 원문 인용은 문서 본문 그대로 옮겼고 30단어 이하로 잘랐다.

## 1. 훅 (hooks)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 실행 위치(로컬 세션) | 명령 훅은 Claude Code 프로세스 환경에서 현재 디렉터리 기준으로 실행된다. | "Handlers run in the current directory with Claude Code's environment." | https://code.claude.com/docs/en/hooks.md (실행 절) |
| 실행 위치(클라우드) | 클라우드 세션도 같은 훅 이벤트를 발생시킨다. 단 사용자 로컬 `~/.claude/settings.json`은 읽지 않는다. | "Claude Code fires the same hook events wherever it runs: ... and cloud sessions." / "Cloud sessions don't read your local ~/.claude/settings.json." | https://code.claude.com/docs/en/hooks.md (서두, "Hooks from settings files..." 절) |
| 훅 종류 | `command`, `http`, `mcp_tool`, `prompt`, `agent` 다섯 종류. | "command", "http", "mcp_tool", "prompt", or "agent" | https://code.claude.com/docs/en/hooks.md (Hook types 절, 필드 표) |
| HTTP 훅 | 이벤트 JSON을 HTTP POST로 URL에 보낸다. 응답 본문의 JSON으로 결과를 돌려준다. 원격 훅 존재함. | "send the event's JSON input as an HTTP POST request to a URL." | https://code.claude.com/docs/en/hooks.md (HTTP hook fields 절) |
| HTTP 훅 허용목록 | 관리 설정에서 `allowedHttpHookUrls`를 정의하면 목록과 맞는 URL만 실행한다. | "when defined, Claude Code runs an HTTP hook handler only if its URL matches the merged allowlist" | https://code.claude.com/docs/en/hooks.md (Limit HTTP hooks 절) |
| 기본 타임아웃 | `command`, `http`, `mcp_tool` 600초. `prompt` 30초. `agent` 60초. `UserPromptSubmit`은 30초로 낮아짐. | "Defaults: 600 for command, http, and mcp_tool; 30 for prompt; 60 for agent." | https://code.claude.com/docs/en/hooks.md (Common fields 표, `timeout`) |
| 차단 방식(명령 훅) | exit 0 + JSON `permissionDecision: "deny"`, 또는 exit 2로 차단. | "To enforce a policy, use `exit 2`." | https://code.claude.com/docs/en/hooks.md (Exit code 절) |
| 차단 방식(HTTP 훅) | 2xx + JSON 본문으로 결정. 연결 실패나 non-2xx는 기본적으로 차단하지 않음. `onFailure: "block"`을 설정해야 차단. | "To block the action when the request fails or returns a non-2xx status, set onFailure: "block"." | https://code.claude.com/docs/en/hooks.md (HTTP response handling 절) |
| 타임아웃 시 PreToolUse | 타임아웃된 훅은 기본적으로 도구 호출을 막지 않는다. 그래서 "stalled hook"을 게이트로 믿으면 안 된다고 문서가 말한다. | "so don't count on a stalled hook to act as a gate." | https://code.claude.com/docs/en/hooks.md (Timeouts 절) |
| 허용 결정의 한계 | 훅이 allow를 내도 deny·ask 규칙은 그대로 평가된다. | "Claude Code evaluates deny and ask rules regardless of what the hook returns" | https://code.claude.com/docs/en/permissions.md (Precedence among rules, hooks, and mods 절) |
| 샌드박스 네트워크 요청 | 샌드박스 명령의 네트워크 요청에는 PermissionRequest 훅이 실행되지 않는다. | "Claude Code doesn't run PermissionRequest hooks for a sandboxed command's network request" | https://code.claude.com/docs/en/hooks.md (PermissionRequest 절) |
| 훅 실행 방식 | 같은 이벤트의 매칭 훅은 병렬로 실행된다. | "When an event fires, its matching hooks run in parallel." | https://code.claude.com/docs/en/hooks.md (Hook types 절 다음 단락) |
| 관리 훅 제한 | `allowManagedHooksOnly`로 관리자가 허용된 훅만 실행하게 할 수 있다. | "Administrators can use allowManagedHooksOnly in managed settings to restrict which hooks run" | https://code.claude.com/docs/en/hooks.md (Hooks from settings files 절) |
| 훅 환경변수 | 훅 프로세스는 부모 환경을 상속하지만 `OTEL_*` 익스포터 변수는 제거된다. | "apart from the OTEL_* exporter variables that Claude Code removes from every subprocess" | https://code.claude.com/docs/en/hooks.md (Common input fields 절) |

분류: 훅 실행과 차단 판정은 **로컬 집행**(명령 훅 기준). HTTP 훅은 호출 주체가 문서에 "Claude Code"로 되어 있어 **로컬 집행 추정**이다. 정확한 호출 위치는 문서에 명시 없음(UNKNOWN). 클라우드 세션의 훅은 **클라우드 VM에서 집행**(repo `.claude/settings.json` 훅은 클론에 포함되므로 전달됨).

## 2. 권한·샌드박스

### 2-1. 권한 규칙

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 평가 순서 | deny → ask → allow 순서. 첫 매치가 결과. | "Rules are evaluated in order: deny, then ask, then allow." | https://code.claude.com/docs/en/permissions.md (Rule evaluation 절, 약 line 56) |
| 설정 계층 우선순위 | managed > 명령줄 > project local > shared project > user. | "Settings precedence, highest first: managed settings, command line, project local, shared project, user." | https://code.claude.com/docs/en/settings.md (Settings precedence 절) |
| deny 우선 | 어느 scope에서든 deny는 allow를 이긴다. | "a user-level deny blocks a project-level allow" | https://code.claude.com/docs/en/permissions.md (Settings precedence 절) |
| 규칙 평가 위치 | 문서는 규칙 엔진의 코드 위치를 명시하지 않는다. 클라우드 세션은 Anthropic VM에서, 원격 제어는 로컬 프로세스에서 실행된다는 설명으로 간접 추정한다. | 아래 3절의 security.md 인용 참조 | 간접 근거: https://code.claude.com/docs/en/security.md |

### 2-2. 자동 모드 분류기 (서버 판정)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 서버 측 검토 | 자동 모드에서 Claude Code는 분류기 요청 대신 서버에 행동 검토를 요청할 수 있다. | "Claude Code can ask the server to check the actions ... in place of sending its own classifier request" | https://code.claude.com/docs/en/permission-modes.md (Server-side classifier review 절) |
| 서버 판정이 결정 | 서버 판정이 있으면 그 판정이 행동을 결정한다. | "Where the server reviews the actions, its verdicts decide them." | https://code.claude.com/docs/en/permission-modes.md (Server-side classifier review 절) |
| 판정 없음 | 서버가 판정을 주지 않으면 클라이언트가 실행하지 않고 거부한다. | "The server gives no verdict for an action: Claude Code denies the action rather than run it unreviewed." | https://code.claude.com/docs/en/permission-modes.md (Server-side classifier review 절) |
| 분류기 실패 | 분류기 요청이 실패하면 `unavailable`로 기록되고 호출은 거부된다. | "the request to the classifier failed ... so Claude Code denied the call" | https://code.claude.com/docs/en/monitoring-usage.md (classifier verdict 설명) |

분류: 자동 모드 판정은 **서버가 정하고 로컬이 집행**(판정 없으면 로컬이 거부).

### 2-3. 샌드박스 (bash)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 지원 OS | macOS, Linux, WSL2. 네이티브 Windows는 샌드박스 없이 실행. | "On native Windows, Claude Code runs commands unsandboxed." | https://code.claude.com/docs/en/sandboxing.md (서두) |
| macOS 구현 | 내장 Seatbelt 프레임워크. | "macOS: sandboxing uses the built-in Seatbelt framework" | https://code.claude.com/docs/en/sandboxing.md (Set up 절) |
| Linux/WSL2 구현 | `bubblewrap`(파일 격리) + `socat`(프록시 중계). seccomp 필터는 선택 사항(Unix 소켓 차단 추가). | "the sandbox relies on bubblewrap and socat" | https://code.claude.com/docs/en/sandboxing.md (Set up Linux and WSL2 절) |
| 네트워크 격리 | 샌드박스 명령은 직접 외부 경로가 없고 로컬 프록시를 거친다. 허용 도메인은 비어 시작. | "Connections go through a proxy on your machine that checks each host against your allowed domains, which start empty." | https://code.claude.com/docs/en/sandboxing.md (표, Network 행) |
| 파일 격리 | 쓰기·읽기 경로를 OS 수준에서 제한. | "These paths are enforced at the OS level, so all commands running inside the sandbox ... respect them." | https://code.claude.com/docs/en/sandboxing.md (파일 경로 절) |
| 샌드박스 밖 재시도 | 실패 시 샌드박스 밖 실행을 요청할 수 있음. `allowUnsandboxedCommands: false`로 끌 수 있고, 관리 설정에서 끄면 저장소 설정이 샌드박스를 느슨하게 하는 것을 무시. | "You can disable the unsandboxed retry by setting allowUnsandboxedCommands: false" | https://code.claude.com/docs/en/sandboxing.md (The unsandboxed retry escape hatch 절) |
| 자격 증명 마스크 | 샌드박스 프록시가 허용 호스트로 나가는 요청에서 실제 값을 치환한다(sentinel 방식). | "the sandbox proxy substitutes the real value on outbound requests to hosts you allow" | https://code.claude.com/docs/en/sandboxing.md (Mask credential files 절) |

분류: 샌드박스 격리 자체는 **로컬 집행**(OS 기능 + 로컬 프록시). 샌드박스 설정 중 프록시·격리를 약화하는 항목은 관리형 설정에서 **서버 또는 관리자가 정하고 로컬이 집행**하는 구조다(server-managed 승인 대화 절 참조).

## 3. 관리형 정책 (managed settings)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 우선순위 | 관리형 설정이 모든 레벨 위. 사용자·프로젝트·명령줄 값으로 덮어쓸 수 없음(일부 보안 키 예외). | "Claude Code applies them above every other level, so no user, project, local, or --settings value overrides them" | https://code.claude.com/docs/en/managed-settings.md (서두) |
| 출처 순위 | 서버 관리형(원격) > MDM·OS 정책 > 관리형 파일 > HKCU 레지스트리(Windows). | "Remote settings, delivered from claude.ai as server-managed settings ... MDM or OS-level policies ..." | https://code.claude.com/docs/en/managed-settings.md (How Claude Code combines managed sources 절) |
| combine 방식 | 기본은 first-wins. 가장 높은 출처 하나만 쓰고 나머지는 병합하지 않는다. | "Claude Code uses the highest-ranked source that delivers at least one policy key and ignores the rest rather than merging them" | https://code.claude.com/docs/en/managed-settings.md (How Claude Code combines managed sources 절) |
| 파일 경로 | macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`. Linux/WSL: `/etc/claude-code/managed-settings.json`. | (경로 표) | https://code.claude.com/docs/en/managed-settings.md (파일 위치 절) |
| 서버 관리형 전달 | 시작 시 가져오고 시간당 폴링(세션 중에도). | "Claude Code fetches settings from Anthropic's servers at startup and polls for updates hourly during active sessions." | https://code.claude.com/docs/en/server-managed-settings.md (Fetch and caching behavior 절) |
| 서버 관리형 캐시 | 마지막 성공 fetch 후 24시간이면 캐시 만료 계획. `~/.claude/remote-settings.json`에 캐시. | "Plan for cached settings to expire 24 hours after the last successful fetch" | https://code.claude.com/docs/en/server-managed-settings.md (Fetch and caching behavior 절) |
| 오프라인 시(캐시 있음) | 만료 전 캐시가 적용됨. 단 `modelPricing`·`managedMcpServers` 등은 fetch 확인 전까지 적용되지 않음. | "Cached settings apply immediately at startup, except for the cached modelPricing and managedMcpServers values" | https://code.claude.com/docs/en/server-managed-settings.md (Subsequent launches 절) |
| 오프라인 시(첫 실행·캐시 없음) | 시작 시 최대 5초 기다리고 실패하면 관리형 설정 없이 세션이 시작될 수 있음(경고 표시). | "If the fetch fails, a session that does start runs without server-managed settings" | https://code.claude.com/docs/en/server-managed-settings.md (First launch 절) |
| 오프라인 시(캐시 만료) | 저장된 Team·Enterprise 로그인은 세션 시작이 보통 불가. `forceRemoteSettingsRefresh`·fail-closed 설정으로 강제 가능. | "a developer on a saved Team or Enterprise claude.ai login usually can't start a session" | https://code.claude.com/docs/en/server-managed-settings.md (Fetch and caching 절, 표 "API is unavailable") |
| 사용자 승인 | 서버가 내려준 셸 명령 설정·훅은 대부분의 대화형 세션에서 사용자 승인을 거친다. Team·Enterprise 로그인 + 조직 UUID 조건이면 승인 대화를 건너뛴다(v2.1.315+). | "Because hooks execute shell commands, users approve them first when Claude Code asks for approval." | https://code.claude.com/docs/en/server-managed-settings.md (Security approval dialogs 절) |
| 클라우드 세션 | 기기 MDM·관리 파일은 클라우드 VM에 적용되지 않음. 정책은 서버 관리형으로만 전달. | "Settings deployed to your device through MDM or managed settings files don't apply, because the session runs on an Anthropic-managed VM" | https://code.claude.com/docs/en/claude-code-on-the-web.md (What carries over 표, cloud-environments.md 내) |

분류: 정책 내용은 **서버(또는 관리자)가 정하고 로컬이 집행**. 로컬 집행 시점은 시작 시 + 시간당 폴링이며, 사용자 설정이 관리형 키를 덮지 못한다.

## 4. 원격 MCP

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| OAuth 흐름 | `/mcp`에서 브라우저 로그인. 토큰은 자동 갱신된다. | "Authentication tokens are stored securely and refreshed automatically" | https://code.claude.com/docs/en/mcp.md (OAuth 설명 팁 절) |
| 토큰 저장 위치 | MCP OAuth 토큰의 구체 저장 위치(키체인 여부 등)는 MCP 문서에 명시 없음. 일반 자격 증명은 macOS 키체인 또는 `~/.claude/.credentials.json`(0600)에 저장. | "Stored securely" (MCP 문서) / "On macOS, credentials are stored in the encrypted macOS Keychain." (인증 문서) | UNKNOWN (MCP 전용): https://code.claude.com/docs/en/mcp.md / 일반: https://code.claude.com/docs/en/authentication.md (Credential management 절) |
| 토큰 삭제 | 서버 제거 시 로컬 OAuth 토큰·클라이언트 등록을 지우지만 권한 서버에서 토큰을 폐기하지는 않음. | "Claude Code doesn't revoke the tokens at the authorization server that issued them." | https://code.claude.com/docs/en/mcp.md (remove 절) |
| 허용·차단 목록 | `allowedMcpServers`(허용 목록), `deniedMcpServers`(차단 목록), `allowManagedMcpServersOnly`(허용 목록 잠금). | "Approved catalog: allowedMcpServers + allowManagedMcpServersOnly: true" | https://code.claude.com/docs/en/managed-mcp.md (Policy patterns 표) |
| 고정 서버 집합 | `managed-mcp.json`을 배포하면 그 서버만 로드. 서버 설정으로 전달할 수 없는 독립 파일. | "managed-mcp.json is a standalone file, so it cannot be delivered through server-managed settings" | https://code.claude.com/docs/en/managed-mcp.md (Deploy managed-mcp.json 절) |
| 파일 경로 | macOS `/Library/Application Support/ClaudeCode/managed-mcp.json`, Linux/WSL `/etc/claude-code/managed-mcp.json`, Windows `C:\Program Files\ClaudeCode\managed-mcp.json`. | (경로 표) | https://code.claude.com/docs/en/managed-mcp.md (Deploy managed-mcp.json 절) |
| 허용 목록 적용 주체 | 로컬 클라이언트가 세션 시작 시 체크. 클라우드 세션에서는 서버 관리형으로 도달한 항목이 적용됨. | "Cloud sessions: allowedMcpServers and deniedMcpServers entries that reach the session, for example through server-managed settings" | https://code.claude.com/docs/en/mcp.md (Cloud sessions 항목) |
| claude.ai 커넥터 경로 | 커넥터는 세션 종류에 따라 다른 경로로 도달한다. 클라우드 환경에서는 Anthropic 서버를 통해 연결. | "MCP connectors you enable in your own environments, through Anthropic's servers" | https://code.claude.com/docs/en/cloud-environments.md (Access levels 절) |

분류: 허용·차단 목록은 **서버(관리자)가 정하고 로컬이 집행**. 토큰 저장은 로컬(UNKNOWN 세부). 커넥터 OAuth 토큰이 Anthropic 서버에 있는지는 문서 명시 없음(UNKNOWN).

## 5. 클라우드 실행 (Claude Code on the web)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 실행 단위 | 각 클라우드 세션은 클라우드 환경에서 실행. | "Each cloud session runs in a cloud environment." | https://code.claude.com/docs/en/cloud-environments.md (서두) |
| VM 격리 | 셸 명령과 파일 편집은 Anthropic 관리 VM에서 실행. | "a session runs its shell commands and file edits in an isolated, Anthropic-managed VM" | https://code.claude.com/docs/en/security.md (Cloud execution security 절) |
| 자격 증명 | GitHub 자격 증명은 Anthropic 서버에 암호화 보관되고 VM에 들어가지 않음. GitHub 트래픽은 Anthropic 프록시가 서버 측에서 자격 증명을 붙임. | "GitHub credentials are stored encrypted on Anthropic's servers and never enter the session VM." | https://code.claude.com/docs/en/security.md (Cloud execution security 절) |
| 네트워크 프록시 | 접근 수준 None / Limited / Full. Limited는 기본 허용목록과 지정 도메인. | "None: No outbound network access through the session's network" / "Full: Any domain" | https://code.claude.com/docs/en/cloud-environments.md (Access levels 절) |
| 네트워크 시크릿 | 에이전트 프록시가 지정 호스트 요청에 키를 붙인다. 세션 환경변수·파일에는 키가 없다. | "Anthropic's agent proxy adds the key to requests for the hosts you list" | https://code.claude.com/docs/en/cloud-environments.md (Add network secrets 절) |
| 세션 저장 | 대화 기록은 Anthropic 측에 있으나 상세 보관 정책은 data-usage 문서 참조(본 조사 미확인). | "Deletion: You can delete a session at any time." | https://code.claude.com/docs/en/security.md (Deletion 항목) |
| 원격 제어 대비 | 원격 제어는 로컬 Claude Code 프로세스에 웹 UI를 연결. 코드 실행과 파일 접근은 로컬에 머문다. | "the web interface connects to a Claude Code process running on your local machine. All code execution and file access stays local" | https://code.claude.com/docs/en/security.md (Cloud execution security 절 다음 단락) |
| 원격 제어 통신 | 로컬은 아웃바운드 HTTPS만 사용. 연결 중 세션 기록은 Anthropic 서버에 저장. | "Your local Claude Code session makes outbound HTTPS requests only and never opens inbound ports on your machine." / "the session transcript ... is stored on Anthropic servers" | https://code.claude.com/docs/en/remote-control.md (Connection and security 절) |

분류: 클라우드 세션 실행·VM·네트워크 프록시·자격 증명 주입은 **서버 집행**. 원격 제어 세션은 **로컬 집행**(UI만 서버 경유).

## 6. 상태·세션 저장·설정 계층

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 대화 기록 | `~/.claude/projects/<project>/<session-id>.jsonl`에 JSONL로 저장. 기본 보관 30일. | "Claude Code stores transcripts as JSONL at ~/.claude/projects/<project>/<session-id>.jsonl" | https://code.claude.com/docs/en/sessions.md (Where transcripts are stored 절) |
| 기록 형식 | 내부 형식이며 버전마다 바뀔 수 있어 직접 파싱하지 말라는 경고. | "The entry format is internal to Claude Code and changes between versions" | https://code.claude.com/docs/en/sessions.md (Where transcripts are stored 절) |
| 재개 | `--resume`로 transcript 경로 또는 세션 ID로 재개. 실행 중 백그라운드 작업은 재개 시 정책에 따름. | "claude --resume <transcript-path> resumes the session stored in the .jsonl transcript file" | https://code.claude.com/docs/en/sessions.md (재개 표) |
| 설정 계층 | managed > 명령줄 > project local > shared project > user. | (2-1 참조) | https://code.claude.com/docs/en/settings.md |
| 설정 파일 위치 | `~/.claude/settings.json`(user), `.claude/settings.json`(project), `.claude/settings.local.json`(local). | (표) | https://code.claude.com/docs/en/settings.md (Settings files 절) |

## 7. 플러그인·스킬 배포

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 플러그인 구조 | 스킬·에이전트·훅·MCP 서버를 한 단위로 묶은 디렉터리. `.claude-plugin/plugin.json` 매니페스트. | "A Claude Code plugin is a directory of skills, agents, hooks, MCP servers, or other components that Claude Code installs and loads as one unit." | https://code.claude.com/docs/en/plugins/overview.md |
| 마켓플레이스 | 카탈로그일 뿐 호스팅 스토어가 아님. `.claude-plugin/marketplace.json`이 목록을 가짐. | "It's a catalog, not a hosted store." | https://code.claude.com/docs/en/plugins/overview.md (Get plugins from a marketplace 절) |
| 설치 위치 | 가져와 설치한 것은 `~/.claude/plugins/`. | "~/.claude/plugins/ holds what Claude Code has fetched and installed." | https://code.claude.com/docs/en/plugins/overview.md (상태 절) |
| 조직 통제 | 관리 설정으로 마켓플레이스 허용·차단, 플러그인 강제 설치 가능. | "an organization can allowlist or block marketplaces, force-install plugins" | https://code.claude.com/docs/en/plugins/overview.md (관리 절) |
| 스킬 로딩 | 스킬 설명(description)은 세션 컨텍스트에 있고, 본문은 호출될 때만 로드. | "In a regular session, skill descriptions are loaded into context so Claude knows what's available, but full skill content only loads when invoked." | https://code.claude.com/docs/en/skills.md (invocation 표 아래) |
| 스킬 본문 유지 | 호출된 스킬 본문은 이후 턴에도 컨텍스트에 남고, 자동 압축 시 최근 호출분만 재첨부(토큰 예산 있음). | "the rendered SKILL.md content enters the conversation as a single message and stays there across later turns." | https://code.claude.com/docs/en/skills.md (Skill content lifecycle 절) |
| 하위 디렉터리 스킬 | 하위 `.claude/skills/`는 세션 시작 시 로드하지 않고, 그 하위 파일을 처음 읽거나 편집할 때 로드. | "They load the first time Claude reads or edits a file in that subdirectory" | https://code.claude.com/docs/en/skills.md (Nested directories 절) |
| 클라우드 스킬 | 사용자 `~/.claude/skills/`는 클라우드 세션에 없음. 저장소 `.claude/skills/` 또는 claude.ai에서 켠 스킬만 로드. | "Your user ~/.claude/skills/ ... No" (cloud-environments 표) | https://code.claude.com/docs/en/cloud-environments.md (What carries over 표) |

분류: 플러그인 설치와 로컬 캐시는 **로컬 집행**. 마켓플레이스 허용·차단과 강제 설치는 **관리자가 정하고 로컬이 집행**.

## 8. 텔레메트리·사용량 (OpenTelemetry)

| 항목 | 사실 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 지원 | OTLP, Prometheus, console 익스포터 지원. 로그 익스포터도 별도 설정. | "OTEL_METRICS_EXPORTER=otlp # Options: otlp, prometheus, console, none" | https://code.claude.com/docs/en/monitoring-usage.md (Quick start 절) |
| 지표 목록 | `session.count`, `lines_of_code.count`, `pull_request.count`, `commit.count`, `cost.usage`, `token.usage`, `code_edit_tool.decision`, `active_time.total`. | "Claude Code exports the following metrics." (표) | https://code.claude.com/docs/en/monitoring-usage.md (Metrics 절) |
| 이벤트 | API 요청·응답·오류·재시도 소진, tool decision, 분류기 판정 등 이벤트 로그가 별도로 있다. | "API retries exhausted event" 등 이벤트 제목 | https://code.claude.com/docs/en/monitoring-usage.md (Events 절) |
| 관리자 설정 | 관리형 설정의 `env`로 OTLP 목적지를 고정할 수 있음. | "How managed settings lock the OTLP destination" | https://code.claude.com/docs/en/monitoring-usage.md (Administrator configuration 절) |
| 클라우드 세션 | 클라우드 텔레메트리는 서버 관리형 `env` 또는 환경변수로 설정. 토큰·자격 증명을 환경변수에 두지 말라는 경고. | "Anyone who uses an environment can read the values." | https://code.claude.com/docs/en/monitoring-usage.md (Telemetry from cloud sessions 절) |

분류: 익스포트는 **로컬 집행**(클라우드 세션은 VM 안에서 익스포트). 목적지·활성화는 **서버 또는 관리자가 정하고 로컬이 집행**.

## 9. 오프라인·서버 장애 시 동작

| 상황 | 문서상 동작 | 원문 인용 | URL |
| :- | :- | :- | :- |
| 관리형 설정 서버 장애 | 캐시가 만료 전이면 적용. 만료 후엔 세션 시작이 막힐 수 있음. | "API is unavailable | Unexpired cached settings apply" | https://code.claude.com/docs/en/server-managed-settings.md (표) |
| 관리형 설정 fail-closed | 설정으로 시작 시 강제 fetch 가능. | "forceRemoteSettingsRefresh: When true, blocks CLI startup until remote managed settings are freshly fetched" | https://code.claude.com/docs/en/managed-settings.md (설정 표) |
| 분류기 장애 | 분류기 요청 실패 시 호출을 거부. | "Claude Code denied the call" | https://code.claude.com/docs/en/monitoring-usage.md (classifier verdict 설명) |
| HTTP 훅 장애 | 연결 실패나 non-2xx는 기본적으로 비차단. `onFailure: "block"`이면 차단. | (9. 훅 항목 인용 참조) | https://code.claude.com/docs/en/hooks.md (HTTP response handling 절) |
| 원격 제어 장애 | Anthropic API 접근이 필요하며, 막히면 "Remote credentials fetch failed" 오류. | "Remote Control requires access to the Anthropic API on port 443." | https://code.claude.com/docs/en/remote-control.md (Troubleshooting 절) |
| 클라우드 VM | 비활성 후 VM 회수. 다시 열면 새 VM 프로비저닝. | "The VM was reclaimed and is rebuilt" | https://code.claude.com/docs/en/cloud-environments.md (Environment 변경 적용 절) |

## 요약표: 집행 위치 3분류

3분류 기준: **로컬 집행** = 사용자 기기 프로세스에서 판정·차단. **서버 집행** = Anthropic 서버·클라우드 VM에서 실행. **서버가 정하고 로컬이 집행** = 정책·판정은 서버 또는 관리자가 내리고 로컬 클라이언트가 적용.

| 기능 | 분류 | 문서 근거 |
| :- | :- | :- |
| 명령 훅 실행·exit 2 차단 | 로컬 집행 | hooks.md, Exit code 절 |
| HTTP 훅 | 로컬 집행 추정 (호출 위치 문서 미명시) | hooks.md, HTTP hook fields 절 |
| 권한 규칙(deny/ask/allow) 평가 | 로컬 집행 (코드 위치는 간접 근거) | permissions.md, Rule evaluation 절 |
| 샌드박스(Seatbelt/bubblewrap) 파일·네트워크 격리 | 로컬 집행 | sandboxing.md, Set up 절 |
| 자동 모드 분류기 판정 | 서버 판정 + 로컬 집행 (판정 없으면 로컬 거부) | permission-modes.md, Server-side classifier review 절 |
| 관리형 설정 값 | 서버 관리형 또는 관리자 정책을 로컬 적용 (시작 시 + 시간당 폴링) | managed-settings.md, server-managed-settings.md |
| 관리형 설정 서버 승인 대화(훅·셸 명령) | 서버가 내려주고 로컬 사용자 승인 | server-managed-settings.md, Security approval dialogs 절 |
| MCP 허용·차단 목록 | 관리자가 정하고 로컬 집행 (클라우드는 서버 전달분 적용) | managed-mcp.md, mcp.md |
| MCP OAuth 토큰 | 로컬 저장(세부 위치 UNKNOWN) | mcp.md, authentication.md |
| 클라우드 세션 실행(VM, 셸, 파일 편집) | 서버 집행 | security.md, Cloud execution security 절 |
| 클라우드 GitHub 자격 증명·프록시 | 서버 집행 | security.md, cloud-environments.md |
| 클라우드 네트워크 접근 수준·네트워크 시크릿 주입 | 서버 집행 | cloud-environments.md, Access levels 절 |
| 원격 제어 코드 실행·파일 접근 | 로컬 집행 (UI·transcript 동기화만 서버) | security.md, remote-control.md |
| 세션 기록(transcript) | 로컬 저장 (기본 ~/.claude/projects). 원격 제어 중에는 서버에도 저장 | sessions.md, remote-control.md |
| 플러그인·스킬 설치 | 로컬 집행 (설치는 ~/.claude/plugins) | plugins/overview.md, skills.md |
| 마켓플레이스 허용·차단·강제 설치 | 서버 또는 관리자가 정하고 로컬이 적용 | plugins/overview.md |
| OpenTelemetry 익스포트 | 로컬 집행 (클라우드는 VM에서 익스포트) | monitoring-usage.md |
| OTel 목적지·활성화 | 관리자 또는 서버 정책을 로컬이 적용 | monitoring-usage.md, server-managed-settings.md |

## UNKNOWN 목록

- 권한 규칙 평가가 코드상 어디서 이뤄지는지(로컬 프로세스 여부) 문서에 명시 없음. 간접 근거만 있음.
- HTTP 훅 요청을 보내는 주체(사용자 기기 프로세스인지, 다른 경로인지) 문서에 명시 없음.
- MCP OAuth 토큰의 구체 저장 위치(macOS 키체인 여부 포함). MCP 문서에는 "securely"만 있음.
- claude.ai 커넥터 OAuth 토큰이 어디에 있는지(Anthropic 서버 vs 로컬) 문서에서 확정하지 못함.
- 클라우드 세션 대화 기록의 서버 보관 기간·정책. 본 조사에서 data-usage 문서를 읽지 않음.
- 샌드박스 seccomp 필터의 구현 세부(Unix 소켓 차단 방식).
- 원격 MCP 서버 연결 시 OAuth 콜백 처리가 로컬 포트를 쓰는 방식의 보안 세부(문서에는 콜백 포트 설정만 있음).
- 자동 모드에서 "Cloud 선택 세션"의 서버 검토가 모든 플랜·버전에 적용되는지(문서는 "as Anthropic rolls it out" 단서를 붙임).
- 본 조사 기간 중 문서가 개정되었는지 여부. 수집 날짜 2026-12-04 기준 문서 본문을 기록한 것이지 문서 버전 기록은 아님.

## 수집 범위와 한계

- 읽은 페이지: hooks, hooks-guide, permissions, permission-modes, sandboxing, managed-settings, server-managed-settings, managed-mcp, mcp, claude-code-on-the-web, cloud-environments, network-config(다운로드만, 세부 미인용), sessions, settings, skills, monitoring-usage, claude-directory(다운로드만, 미인용), remote-control, plugins/overview, plugins/loading(다운로드만), plugins/install(다운로드만), plugins/security(다운로드만), security, env-vars(다운로드만), how-claude-code-works(다운로드만), memory(다운로드만), authentication.
- 로컬 저장 경로: /tmp/claude-0/s/127723048111/scratchpad/cc-docs/ (원문 md 사본).
- 인용 확인: 본문 중 "원문 인용"은 실제 페이지에서 확인한 문장이다. 일부 항목은 표·경로 정보라 인용 대신 "(표)" 또는 "(경로 표)"로 표시했다.
