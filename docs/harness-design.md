# 하네스 설계 (harness design)

개인 AI 하네스(oh-my-ai)의 설계·결정·현황 기록.
용어는 생성된 `CLAUDE.md` 또는 `AGENTS.md` 의 "하네스 용어" 참조 (하네스 / 트리거↔플레이북 / cascade).
성격: **개인 의사결정 기록** — WHY 중심, 고민 흔적 포함, 상태표 유지. (Confluence 공유용 아님.)

## 1. 한 줄 정의
모델(Claude)은 못 바꾸니, 그 **주변(컨텍스트·도구·워크플로·진화)을 엔지니어링**해 같은 모델로 더 안정적·유용하게 만든다.

## 2. 아키텍처
```
상황/입력
  └─ 트리거(CLAUDE.md, 항상 켜짐) ──매칭──> 플레이북(스킬, 필요시) ──> 산출
        (라우팅 표 / 규칙)                  (상세 절차)

  커스텀 스킬을 만들거나 바꾸면
  └─ SKILL.md metadata ──make──> 트리거 엔트리 + MINE.md + AI별 instruction  (자동 projection)
```
- **트리거 = 결정적**(항상 로드되니 확실히 발동). **플레이북 = 확률적**(description 매칭).
- 그래서 **반드시 떠야 하는 건 트리거(CLAUDE.md)/훅에, 두꺼운 절차는 플레이북에.**

## 3. 구성요소 (상태표)

| 요소 | 역할 | 종류 | 상태 |
|------|------|------|------|
| `CLAUDE.md` (하네스용어·표현원칙·품질기준·작업라우팅·배치규칙·자동화트리거·스킬출처) | 트리거 + 원칙(상시 규칙) | 결정적(항상 로드) | 운영 |
| `skills/harness-automation` | toil 자동화 판단·구조화 플레이북 | 확률적(description) | 운영, **미검증** |
| `skills/execution-recovery` | 도구 장애 재시도 폭주 차단·대피 플레이북 | 상시 트리거 + 스킬 | 운영, 실사용 검증 대기 |
| `skills/release-note` | Jira 릴리즈를 사용자 체감 릴리즈 노트로 정리 | 확률적(description) + 명시적 호출 | 운영 |
| `automation-backlog.md` + SessionStart 훅 | toil 후보 누적 + 세션 주입 | 결정적(훅) | 운영, **데이터 0** |
| `skills/project-context` + SessionStart 훅 | 세션 간 컨텍스트 단절 해소: docs/context/ living doc 감지·주입 | 결정적(훅) + 확률적(스킬) | 운영, **미검증** |
| 공용 SkillStart 이벤트 + XDG state | Claude/Codex 사용을 Git 저장소 단위로 측정 | Claude 훅 + Codex 명시 emit | 운영, Codex는 soft |
| `docs/devcontainer-workflow.md` | oh-my-ai/심링크/계정 워크플로 상세 | 레퍼런스(트리거로 강등) | 운영 |
| `MINE.md` | SKILL.md 메타데이터로 생성되는 커스텀 산출물 인덱스 | 생성물 | 운영 |
| 스킬 출처(provenance) 컨벤션 | born-here vs 외부 파생 | 규칙 | 정의됨, born-here 5건 적용 |

### 4계층 Path Mapping (transition layout)

현재 레포 레이아웃은 transition 상태다. `core/`, `library/`, `extensions/` 같은 최상위 물리 디렉토리 분리는 아직 하지 않는다. 역할 분리는 이 표로 명시한다.

| 계층 | 역할 | 현재 물리 위치 | Git tracking |
|------|------|---------------|--------------|
| **Core Harness** | 원칙·라우팅·생성 파이프라인 | `instructions/`, `Makefile`, `setup.sh`, generated `CLAUDE.md`/`AGENTS.md`/`MINE.md` | 추적 |
| **Shared Library / Workflows** | 공용 스킬·자동화 backlog | `skills/`, `automation-backlog.md` | 추적 |
| **Personal Profile** | 개인 설정·계정 정책·로컬 스크립트 | `profiles/example/` (공유 템플릿), `profiles/local/<name>/` (사용자 생성, gitignored) | example만 추적 |
| **Ecosystem Extension** | 런타임 adapter·hook·측정 스크립트 | `claude/`, `scripts/` | 추적 |

Physical migration(`core/`, `library/` 등 상위 디렉토리 생성)은 usage-gated — 현재 레이아웃이 실제로 혼란을 유발할 때 착수한다.

## 4. 설계 결정 + WHY (고민 흔적)
- **트리거=CLAUDE.md / 플레이북=스킬**: 항상 로드는 비싸고 attention 희석 → CLAUDE.md는 얇게, 상세는 on-demand 스킬.
- **backlog + SessionStart 훅**: 세션은 매번 기억 0 → 크로스세션 toil 누적이 사각지대. 훅=읽기 보장(결정적), 쓰기는 사용자 규율(soft). soft를 persistent로 끌어올리는 장치.
- **rule of three / premature vendoring 금지**: 아직 안 굳은 걸 일찍 도구화·소유하면 재작업·유지비. (역설: 하네스 자체를 한 세션에 빨리 지음 → 검증 필요.)
- **스킬 메타데이터를 단일 원본으로**: 라우팅·MINE·AI별 instruction은 `make instructions`가 자동 projection. 수동 cascade는 drift와 토큰 낭비를 만들므로 제거.
- **실행 장애 circuit breaker**: 동일 실패는 최대 1회, 결정적 인프라 오류는 재시도 0회. 대피·승인을 각각 1회로 제한한다.
- **런타임 중립 사용 측정**: 이벤트 schema와 XDG state는 공용으로 두고 Claude/Codex는 얇은 emitter만 가진다. raw 로그는 Git에 커밋하지 않고 repo 필드로 집계한다.
- **명명**: 라우터/핸들러(기계적) 기각 → **트리거/플레이북**(목적 표현). **cascade > wiring** (동작 vs 상태; 원하는 건 "퍼져서 갱신"=동작).
- **portable 경로**: settings.json 심링크를 역추적해 레포 위치 도출 → 머신/홈이 달라도 동작. 절대경로 하드코딩 금지.

## 5. Conversation capture / handoff prompt contract

상태: **설계 contract 단계**. skill, hook, script, make target, sub-agent, 자동 orchestration은 아직 만들지 않는다.

목표는 세션 전환 때 누락되기 쉬운 "현재 브랜치·PR·금지사항·검증·다음 액션"을 안정적으로 넘기는 것이다. 단, 대화 전체를 장기 저장하거나 자동으로 다음 세션에 주입하는 기능이 아니다.

### 책임 경계

| 구성요소 | 책임 | 다루는 입력 | 산출 | 저장 원칙 |
|----------|------|-------------|------|-----------|
| `conversation-capture` | 대화 이벤트 관측 계층. raw event 수집, redaction, summary/decision/todo 후보 생성 | user prompt, assistant response, tool use, session summary 같은 런타임 이벤트 | raw local log, redacted candidate | raw는 local-only. Git tracking 금지. candidate는 truth가 아님 |
| `handoff-prompt` export | 다음 AI 세션에 붙여넣는 단기 실행 프롬프트 생성 | confirmed summary/decision/todo, 현재 repo 상태, 사용자가 명시한 금지사항 | 복붙용 prompt | 기본 저장 안 함. 저장하더라도 local-only 임시 산출물 |
| `project-context` | 장기 맥락 저장소. 설계 배경·결정 로그·파일 맵을 `docs/context/`에 축적 | human-confirmed 결정, 장기 보존할 작업 맥락 | `docs/context/*` living doc | curated 내용만 Git tracking 가능 |
| `automation-backlog` | 반복 업무 후보 누적 | human-confirmed toil 후보 | backlog item | raw 대화가 아니라 확인된 후보만 Git tracking 가능 |

핵심 결정:
- raw event는 `conversation-capture`만 다룬다.
- `handoff-prompt`는 raw log가 아니라 **redacted + confirmed + task-scoped** 정보만 사용한다.
- summary/decision/todo candidate는 자동 summary일 뿐 truth가 아니다.
- human confirmation 전에는 `docs/context`나 `automation-backlog`로 승격하지 않는다.
- `project-context`는 장기 context이고, `handoff-prompt`는 다음 세션용 단기 export다.

### 데이터 흐름

```text
Claude / Codex / GPT 대화
        ↓
conversation-capture
        ↓
raw local log
  - local-only
  - Git tracking 금지
  - 외부 승격 금지
        ↓
redacted summary / decision / todo candidates
  - 아직 truth 아님
  - 자동 승격 금지
        ↓
human confirmation
        ↓
curated artifacts
  - docs/context: 장기 설계·작업 맥락
  - automation-backlog: 반복 업무 후보
        ↓
handoff-prompt export
  - 다음 AI 세션에 붙여넣는 단기 실행 프롬프트
  - raw log 주입 금지
        ↓
다음 AI 세션
```

`handoff-prompt`는 반드시 `docs/context`를 거쳐야만 만들 수 있는 것은 아니다. 현재 repo 상태, PR 상태, 검증 결과, 사용자가 명시한 금지사항, confirmed summary만으로도 만들 수 있어야 한다.

### 저장 모델

| 데이터 | 저장 위치 | Git tracking | 다음 AI 세션 주입 | 정책 |
|--------|-----------|--------------|-------------------|------|
| raw conversation log | XDG state 또는 profile-local private path | 금지 | 금지 | 외부 승격 금지 |
| conversation event | raw local log 내부 | 금지 | 금지 | tool output 원문 포함 가능성 있음 |
| summary candidate | local-only queue/cache | 기본 금지 | 직접 주입 금지 | human confirmation 전 truth 아님 |
| decision candidate | local-only queue/cache | 기본 금지 | 직접 주입 금지 | 확인 후에만 승격 |
| todo candidate | local-only queue/cache | 기본 금지 | 직접 주입 금지 | 자동 backlog 반영 금지 |
| curated context | `docs/context/*` | 가능 | 가능 | redacted + confirmed 내용만 |
| automation candidate | `automation-backlog.md` | 가능 | 가능 | confirmed toil 후보만 |
| handoff prompt | 기본 미저장. 필요 시 local temp | 기본 금지 | 가능 | redacted + confirmed + task-scoped only |

### 계층 분류

| 계층 | 포함 | 제외 |
|------|------|------|
| Core Harness | event schema, redaction contract, raw log vs curated summary 분리 원칙, human confirmation requirement, handoff prompt contract | 특정 런타임 transcript 포맷 의존 |
| Ecosystem Extension | Claude hook, Codex hook, GPT export adapter, 실제 capture 구현, event logger script, handoff prompt generator | shared core 강제 활성화 |
| Personal Profile | capture enable/disable, 저장 경로, retention 기간, 회사 repo 정책, 개인 handoff 선호 포맷 | shared instruction에 개인 정책 포함 |

Core는 **계약과 안전 경계**만 가진다. 실제 hook/script/generator는 런타임별 extension으로 둔다. enable 여부와 보존 기간은 profile/local 정책이다.

### MVP 범위

v1 MVP는 구현이 아니라 문서화된 contract다.

포함:
- event schema 초안
- redaction contract
- raw log local-only 원칙
- raw log / candidate / curated context / handoff prompt 분리 원칙
- human confirmation requirement
- handoff prompt export contract
- handoff prompt template 초안

완료 (v1 MVP):
- event schema 초안 (→ 아래 섹션)
- redaction contract (→ 아래 섹션)
- handoff prompt export contract + template (→ 아래 섹션)
- `skills/handoff-prompt/SKILL.md` (PR #4)

보류:
- `skills/session-handoff/SKILL.md`
- Claude/Codex hook 구현
- make target/script 추가
- raw log 자동 요약
- `docs/context` 자동 반영
- `automation-backlog` 자동 반영
- sub-agent runtime
- 자동 orchestration
- PR/stash 자동 추론
- 외부 저장소 동기화
- 민감정보 자동 redaction 완전 자동화

### Handoff prompt export contract

`handoff-prompt`는 저장물이 아니라 다음 세션에 붙여넣는 export 산출물이다. 최소 항목:

```markdown
# Agent Handoff Prompt

## Goal
- <작업 목표와 완료 기준>

## Current Repo State
- Repository: <owner/repo 또는 local path>
- Current branch: <branch>
- Base branch: <base>
- Worktree status: <clean / dirty + 파일 목록>
- Last commit: <sha 제목>
- Remote: <credential 제거한 remote>

## Related Work
- Primary PR: <번호/URL/상태>
- Related PRs: <건드리면 안 되는 PR 포함>
- Tags / release baselines: <있으면>

## Do Not Touch
- <master 직접 push 금지 등>
- <다른 PR 브랜치 금지>
- <stash@{n} 금지>
- <reset/rebase/force push 금지>
- <generated file 직접 수정 금지>

## Local State / Stash
- Stashes: <관련 항목만>
- Must not apply/drop: <주의 stash>
- Local-only files/profiles: <profiles/local 등>

## Completed Work
- <완료된 변경 요약>
- <중요 결정과 이유>

## Verification
- `<command>`: <pass/fail/blocked>
- Known environment issues: <bwrap loopback 등 있으면>
- Generated file drift: <make instructions 후 clean 여부>

## Next Action
1. <정확한 다음 액션>
2. <그 다음 액션>

## Expected Final Report
- Branch:
- Changed files:
- Verification:
- Risks:
- Whether push/merge/tag was done:
```

금지:
- raw log 원문 포함
- tool output 원문 장기 복사
- secret/token/path/user-specific 정보 미검증 포함
- 자동 summary를 사실로 단정
- 민감 정보가 포함된 prompt를 다른 AI 세션에 전달
- next session에 raw log 자동 주입

### Event Schema

conversation-capture가 관측하는 이벤트의 envelope 정의. 특정 런타임(Claude transcript_path, Codex conversation log, GPT export)의 포맷에 **직접 의존하지 않는다.** 각 런타임 adapter가 자기 포맷을 이 schema로 변환한다.

**Envelope 필드 (모든 runtime 공통)**

| 필드 | 타입 | 설명 | 저장 위치 |
|------|------|------|-----------|
| `event_id` | UUID v4 | 이벤트 고유 식별자 | raw log local-only |
| `session_id` | string | 세션 로컬 식별자 (Git 커밋 금지) | raw log local-only |
| `timestamp` | ISO 8601 | 이벤트 발생 시각 | raw log local-only |
| `runtime` | enum | `claude` \| `codex` \| `gpt` \| `unknown` | raw log local-only |
| `repo` | string | 정규화된 저장소 식별자 (`host/owner/repo`, credential 제거) | raw log local-only |
| `event_type` | enum | 아래 목록 | raw log local-only |
| `content_hash` | SHA-256 | raw content의 해시 (deduplication용, content 원문 아님) | raw log local-only |
| `redacted` | boolean | content 마스킹 여부 | raw log local-only |

**Event Type 목록**

| 타입 | 설명 |
|------|------|
| `session.start` | 세션 시작 경계 |
| `session.end` | 세션 종료 경계 |
| `turn.user` | 사용자 입력 |
| `turn.assistant` | 어시스턴트 응답 (completion) |
| `tool.use` | 도구 호출 시작 |
| `tool.result` | 도구 결과 반환 |
| `context.inject` | 외부 컨텍스트 주입 (hook, file read 등) |

**런타임 중립성 원칙**

- raw log 포맷은 runtime-specific이고 local-only다. 이 schema는 envelope만 정의한다.
- content 원문은 raw log 안에만 존재한다. curated artifact에는 포함하지 않는다.
- `content_hash`는 deduplication에만 쓴다. content 재구성에 사용하지 않는다.
- `session_id`는 local-only 식별자다. Git 커밋 대상이 아니다.

---

### Redaction Contract

candidate가 curated artifact(docs/context, automation-backlog)나 handoff prompt로 승격되기 전에 반드시 거쳐야 하는 검토 기준.

**필수 마스킹 대상**

아래 패턴은 candidate 생성 단계에서 자동으로 마스킹해야 한다. 자동화 구현 여부와 무관하게 **사람이 수동으로도 확인해야 한다.**

| 대상 | 예시 패턴 |
|------|-----------|
| API key / token | `sk-*`, `ghp_*`, `glpat-*`, `Bearer <값>`, `Authorization: *` |
| 홈 디렉토리 경로 | `/home/<user>/`, `/Users/<user>/`, `/root/`, `~` |
| 이메일 주소 | `*@*.*` |
| IP 주소 (tool output 내) | `\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}` |
| `transcript_path` 값 | Claude 런타임 특정 경로 |
| `session_id` 값 | local-only 식별자 |
| SSH 비공개 키 내용 | `-----BEGIN * PRIVATE KEY-----` |

**Human confirmation 기준**

candidate → confirmed 승격에 필요한 조건:

1. **명시적 확인**: 사용자가 해당 candidate를 인지하고 "맞다"고 확인해야 한다. 이의 없음(묵시적 동의)은 확인이 아니다.
2. **개별 검토**: 여러 candidate를 한 번에 일괄 승격하지 않는다. 각 candidate를 개별적으로 검토한다.
3. **세션 내 확인**: candidate는 세션 종료 시 만료된다. 세션을 넘긴 candidate는 재확인이 필요하다.
4. **경계 명시**: 확인 대상이 어떤 artifact(docs/context인지 automation-backlog인지)인지 함께 확인한다.

**Candidate ≠ Truth (반복 명시)**

이 항목은 반복해서 명시한다.

- candidate는 `[CANDIDATE]`로 레이블하고, `[FACT]` 또는 `[CONFIRMED]`로 표기하지 않는다.
- 자동 요약은 hallucination을 포함할 수 있고, 중요한 맥락을 생략할 수 있다.
- 동일 세션에서 candidate 간 모순이 생기는 것은 정상이다 (세션 컨텍스트는 진화한다).
- candidate는 자동화된 결정의 입력으로 쓰지 않는다.
- candidate를 그대로 handoff prompt에 붙여넣지 않는다. 사람이 검토하고 rewrite해야 한다.

---

### 이름 결정

구현 산출물 이름은 `handoff-prompt`가 더 정확하다. `session-handoff`는 capture, 저장, context update까지 포함하는 넓은 기능처럼 보인다. 현재 contract에서는:
- `conversation-capture`: 입력/관측 계층
- `handoff-prompt`: 출력/export format
- `project-context`: 장기 저장소

`skills/handoff-prompt/SKILL.md`는 PR #4에서 추가됐다. 3회 이상 수동 사용 후 절차가 안정되면 내용을 다듬는다.

### Local-only Capture MVP 설계

상태: **문서화된 설계**. 구현(hook, script, make target, 자동 저장)은 아직 없다.

이 섹션은 "언젠가 구현할 때 어떤 구조로 할지"를 미리 합의해 두는 것이 목적이다. 실제 구현 시에는 이 설계를 기준으로 별도 승인을 받고 진행한다.

---

#### raw log 저장 경로

```
${XDG_STATE_HOME:-$HOME/.local/state}/oh-my-ai/capture/<runtime>/
```

예시:
```
~/.local/state/oh-my-ai/capture/claude/
~/.local/state/oh-my-ai/capture/codex/
~/.local/state/oh-my-ai/capture/gpt/
```

**원칙:**
- 절대 repo 안에 두지 않는다. `.claude/`, `~/Github/` 등 repo 경로 금지.
- XDG state 디렉토리는 재생성 가능하고, Git tracking 대상이 아니다.
- `~/.gitignore`로 이 경로를 보호하는 것은 profile/local의 선택사항이다.

---

#### 파일명 규칙

```
<YYYY-MM-DD>-<session_id_short>.jsonl
```

- `session_id_short`: session_id UUID의 앞 8자 (예: `a1b2c3d4`)
- 세션당 파일 1개
- JSONL 포맷: 한 줄 = event envelope 1개 (streaming append)
- 예시: `2026-06-26-a1b2c3d4.jsonl`

content 원문은 각 event 라인의 `content` 필드에 저장한다. redacted가 `true`이면 content는 마스킹된 값이다.

```jsonl
{"event_id":"...","session_id":"...","timestamp":"...","runtime":"claude","repo":"github.com/aixion1506/oh-my-ai","event_type":"turn.user","content_hash":"...","redacted":false,"content":"..."}
{"event_id":"...","session_id":"...","timestamp":"...","runtime":"claude","repo":"github.com/aixion1506/oh-my-ai","event_type":"turn.assistant","content_hash":"...","redacted":false,"content":"..."}
```

---

#### Retention 정책

| 항목 | 기본값 | 설정 위치 |
|------|--------|-----------|
| 보존 기간 | 7일 | `HARNESS_CAPTURE_RETENTION_DAYS` (profile/local) |
| 삭제 방식 | 수동 또는 prune script | 자동 삭제 없음 |
| 삭제 전 확인 | 필요 | 자동 삭제 없음 — 사람이 prune 실행 |

- 보존 기간은 개인 정책이므로 shared instruction에 기본값 하드코딩 금지.
- 자동 삭제는 구현하지 않는다. prune script가 있어도 사람이 직접 실행한다.

---

#### Enable / Disable profile 설정

| 설정 | 값 | 위치 |
|------|----|------|
| `HARNESS_CAPTURE_ENABLED` | `true` / `false` (기본: 미설정 = disabled) | profile/local |
| `HARNESS_CAPTURE_RETENTION_DAYS` | 숫자 (기본: 7) | profile/local |
| `HARNESS_CAPTURE_PATH` | 절대 경로 override (기본: XDG state) | profile/local |

**원칙:**
- 기본값은 **disabled**다. opt-in으로만 활성화한다.
- shared instruction에 enable 로직, 경로, 보존 기간을 하드코딩하지 않는다.
- 회사 repo에서의 capture 비활성화도 profile/local로 처리한다.

---

#### Candidate Queue 위치

```
${XDG_STATE_HOME:-$HOME/.local/state}/oh-my-ai/candidates/
```

파일명: `<YYYY-MM-DD>-<session_id_short>-candidates.jsonl`

각 라인 포맷:
```jsonl
{"type":"summary","label":"CANDIDATE","content":"...","timestamp":"...","session_id":"..."}
{"type":"decision","label":"CANDIDATE","content":"...","timestamp":"...","session_id":"..."}
{"type":"todo","label":"CANDIDATE","content":"...","timestamp":"...","session_id":"..."}
```

**원칙:**
- `label`은 항상 `CANDIDATE`다. `CONFIRMED`, `FACT` 금지.
- 기본적으로 세션 종료 시 만료된다. 명시적으로 저장하지 않으면 다음 세션에서 사용할 수 없다.
- candidate 파일도 Git tracking 금지다.

---

#### Human Confirmation Flow

```
세션 중 생성된 candidate 목록
        ↓
사용자가 직접 검토
(capture-review script 또는 AI 세션 내 표시 — 구현 전에는 수동)
        ↓
항목별 명시적 선택
(묵시적 동의, 일괄 승인 금지)
        ↓
승격 대상 artifact 지정
docs/context / automation-backlog 중 하나
        ↓
사람이 내용을 직접 rewrite (candidate 원문 그대로 복붙 금지)
        ↓
commit (curated artifact로 Git tracking 시작)
```

핵심 제약:
- candidate 원문을 그대로 docs/context나 automation-backlog에 쓰지 않는다.
- 사람이 rewrite하는 이유: 자동 요약은 hallucination을 포함하고, 불필요한 맥락을 담을 수 있다.
- handoff prompt도 동일하다 — candidate에서 직접 붙여넣지 않고, 검토 후 rewrite.

---

#### 나중에 필요한 Hook / Script (미구현, 목록만)

아래는 구현 승인 전까지 만들지 않는다. 언젠가 구현할 때 어떤 단위가 필요한지 미리 정의한 것이다.

| 이름 | 형태 | 역할 | 트리거 조건 |
|------|------|------|------------|
| `capture-write` | PostToolUse hook 또는 런타임 adapter | raw event를 JSONL에 append | HARNESS_CAPTURE_ENABLED=true |
| `capture-session-end` | SessionEnd hook | session.end 이벤트 기록, candidate 생성 트리거 | HARNESS_CAPTURE_ENABLED=true |
| `capture-review` | script | candidate 목록 표시, 사람의 항목 선택 수신 | 수동 실행 |
| `capture-prune` | script | retention 기간 초과 파일 삭제 | 수동 실행 (자동 스케줄 없음) |

구현 순서 제약:
1. hook 구현 전에 candidate queue 포맷이 확정돼야 한다.
2. capture-review 구현 전에 human confirmation flow가 실제로 수동 검증돼야 한다.
3. capture-session-end는 candidate 생성 로직이 완성된 뒤에 연결한다.
4. 자동 prune(cron 등)은 구현하지 않는다. 수동 실행만 허용한다.

---

## 6. 현재 한계 (정직)
1. **대부분 soft(프롬프트 기반).** 결정적인 건 훅뿐(SessionStart 주입 + 사용측정). 개인 계정 정책 같은 실행 가드는 shared가 아니라 profile/local hook으로 분리한다.
2. **실사용 검증 0.** 한 세션에 많이 지음 → 한 달 써봐야 살아남는지/죽은 config인지 판별 가능.
3. **Codex SkillStart는 soft.** native Skill 이벤트가 없어 AGENTS 규칙의 명시 emit에 의존한다. 누락률을 본 뒤 wrapper/MCP 승격 여부를 판단한다.

## 7. 다음 단계 (전부 usage-gated — 트리거 전엔 premature)
> 원칙: 당장 더 짓지 말고 **실사용으로 검증·prune 먼저.** 아래는 각 항목을 "언제" 착수할지.

| 항목 | 트리거 (언제 착수) | 메모 (디테일·주의) |
|------|-------------------|-------------------|
| **/insights** (사용 기록 요약) | usage 로그 데이터 쌓이면 | report-only(자동삭제 X). 기록 0건은 미사용 근거가 아니다. `실패횟수` 플래그는 현재 로그에 에러필드 없어 제외 |
| **Skill 변경 검토** | 실제 실패나 중복이 확인될 때 | 로그 횟수는 참고만 한다. 판정은 `skills/harness-automation/references/skill-change-criteria.md`를 따른다 |
| **vendored 스킬 audit** | 외부 스킬(golang·kotlin 등)이 실제 거슬릴 때 | 승격 유지 vs 마켓플레이스로 제거 |
| **must-have 결정적화** | 점진적 (안전·핵심 규칙부터) | soft 규칙 → 훅/스크립트/CI로 이전 |
| **verdict 캡처** | "품질 판단 기록 필요" 느낄 때 | 품질은 사람이 느낌 — 정량 신호 아님(그래서 측정과 분리) |
| **로컬 검색 하네스** | 자연어 단서 기반 파일·문서 탐색에서 raw `rg`/`find` 반복이 3회 이상 보이면 | Jikji는 외부 CLI 기반 optional backend 후보로만 검증한다. `docs/context/` 전용 FTS5는 하위 후보로 유지한다. 코드 심볼·정확 문자열·정규식·config key 검색은 `rg` 우선, 자연어 단서 기반 문서/파일 discovery는 Jikji 우선 검토. Markdown/docs/files가 source of truth이고, SQLite/FTS5/`.jikji/`/`.jikji_agent_map.md`/`.jikji/doc_text/`는 Git·rsync 대상이 아닌 재생성 가능한 검색 index/cache/read model이다. |
| **universal cascade** (git pre-commit) | 생 `git commit`으로 drift 한 번 새면 | shared pre-commit 또는 CI로 승격. 개인 커밋 자동화에 의존하지 않는다. |
| **settings.json wiring 체크** | 훅 만들고 연결 빼먹는 일 실제로 생기면 | 훅 파일 존재 ↔ settings.json 참조 대조 |
| **golden prompts** (회귀 감지) | 큰 하네스 변경 후 | 수동 eyeball (prompt 하네스는 자동 pass/fail 불가). revert는 복구일 뿐 |
| **자동 projection 실사용 검증** | 다음 커스텀 스킬 추가 시 | SKILL.md 한 곳만 수정 → 라우팅·MINE 자동 생성 확인 |
| **측정 emitter 가시화** | /insights 쓰기 전 또는 노트북에서도 로그 0이면 | `make install`이 `harness-event`를 링크하는지 확인. 훅 `; true`가 silent-fail → `make doctor` 류 health check로 가시화 (fail-closed 아님 — 텔레메트리가 작업 막으면 안 됨) |
| **팀 테스트 스택** (bats + CI + install-smoke) | **팀 단위 도입 시** | git 훅은 팀에서 enforcement 안 됨(.git/ 비공유·`--no-verify`) → CI로 이전. PR CI에 blocking 스크립트 테스트 + drift 가드(`make instructions && git diff --exit-code`) + install smoke. solo면 premature |
