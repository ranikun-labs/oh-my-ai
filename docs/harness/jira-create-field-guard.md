# Jira 직접 생성 필수 분류 가드 (RPL-161)

## 목적

`jira-ticket` 스킬에만 있던 분류 규칙(Product, Component 등)을 에이전트가 MCP로
Jira 티켓을 직접 만들 때도 적용한다. 규칙이 스킬 안에만 있어서 에이전트가 스킬을
건너뛰고 만든 티켓 20건에 Product·Component가 비어 있었다.

이 가드는 **AI 생성 경로에서만** 동작한다. Jira 사이트 전체의 필수 필드 설정은
예전에 시도했다가 문제가 생겨서 쓰지 않는다. 웹이나 수동 생성은 막지 않는다.

## 동작

- Claude `PreToolUse` 훅이 `mcp__*__createJiraIssue` 호출을 가로챈다.
- 설정 파일에 등록된 프로젝트(`projectKey`)에 대해서만 검사한다.
- `additional_fields`에서 필수 필드 중 하나라도 비어 있으면 생성을 거부한다(`permissionDecision: deny`).
  거부 메시지는 빈 필드 이름을 한국어로 알려주고, 하위 작업은 제외된다고 안내한다.
- 빈 값: 필드 없음, `null`, 빈 문자열(공백 포함), `{}`, 유효한 항목이 없는 배열(`[]`, `[""]`, `[{}]`).
- 값이 채워진 것으로 보는 기준: 공백이 아닌 문자열, 숫자, 또는 `id`·`value`·`name` 중 하나라도 채워진 객체. 배열은 유효한 항목이 하나라도 있어야 한다.
- 필드는 customfield id 또는 정확한 표시 이름 중 하나로 찾는다.
- 하위 작업 면제(`exempt_issue_types`)는 `issueTypeName`과 `issueType` 중 값이 있는 키가 모두 같은 면제 유형일 때만 적용한다.
  한쪽만 면제 유형이거나 두 값이 다르면(예: `Sub-task` + `Task`) 면제하지 않고 필수 필드를 검사한다. 대소문자와 앞뒤 공백은 무시한다.

## 설정 (개인 로컬, 커밋 금지)

경로: `${XDG_CONFIG_HOME:-~/.config}/oh-my-ai/jira-create-guard.json`

설정 파일이 없으면 가드는 아무 일도 하지 않는다(opt-in). 예시는 placeholder만 쓴다.
실제 사이트 URL, cloud ID, customfield ID, option ID는 이 레포에 넣지 않는다.

```json
{
  "projects": {
    "<PROJECT_KEY>": {
      "required": [
        { "id": "customfield_XXXXX", "name": "<Product field display name>" },
        { "id": "customfield_XXXXX", "name": "<Component field display name>" }
      ],
      "exempt_issue_types": ["하위 작업", "Sub-task", "Subtask"]
    }
  }
}
```

- `required` 항목은 `id` 또는 `name` 중 하나 이상이 있어야 한다.
- 파일 전체의 JSON 구문 오류나 최상위 형식 오류(`projects` 객체 없음)는 경고 한 줄을 stderr에 남기고 모든 생성을 통과시킨다(fail-open).
- 프로젝트 하나의 설정이 잘못된 경우(`required` 형식 오류, `exempt_issue_types` 형식 오류 등)는 그 프로젝트만 건너뛴다.
  경고를 stderr에 남기고, 다른 정상 프로젝트는 계속 검사한다.

## 적용 방법

1. 위 예시로 개인 설정 파일을 만든다(`mkdir -p ~/.config/oh-my-ai`).
2. 가드 로직은 `scripts/lib/jira-create-field-guard.mjs`, 진입점은 `scripts/oh-my-ai.mjs`의 `hook claude PreToolUse`다.
3. 등록 위치는 `claude/settings.json`의 `PreToolUse` matcher `mcp__.*__createJiraIssue`다. 설치된 `~/.claude/settings.json`은 `make doctor`와 설치 절차로 반영한다. 이 가드를 위해 직접 편집하지 않는다.
4. 테스트: `make test-jira-create-field-guard`

## 한계

- **Codex 미지원**: Codex 런타임에는 이 훅이 없다. Codex에서 만든 티켓은 막지 못한다.
- **웹·수동 생성 미지원**: 설계상 제외다. Jira 웹 UI나 다른 클라이언트에서 만든 티켓은 검사하지 않는다.
- **우회 가능**: 에이전트가 MCP 도구 이름을 바꾸거나 다른 생성 경로를 쓰면 통과한다. 실수 차단기이며 보안 통제가 아니다.
- **하위 작업 면제**: 하위 작업은 필수 분류 검사에서 빠진다. 설정의 `exempt_issue_types`로 조정한다.
- **fail-open**: 훅 입력을 읽지 못하거나 설정 파일 전체가 깨지면 생성을 막지 않고 경고만 남긴다. 잘못된 프로젝트 항목 하나는 그 프로젝트만 건너뛴다.
- **숫자 값 허용**: 숫자 값(예: `10100`)은 채워진 값으로 본다. Jira 옵션 id는 문자열로 보내는 것이 정상이며, 숫자는 빈 값이 아니므로 막지 않는다.
- **충돌 유형은 막지 않고 검사만 강화**: `Sub-task` + `Task`처럼 충돌하는 유형은 면제되지 않을 뿐, 필수 필드가 모두 채워져 있으면 통과한다. 유형 충돌 자체를 거부하지는 않는다.
- **미실행(NOT_RUN)**: 실제 Claude 런타임에서 훅이 발동하는 것과 실제 Jira 생성은 이 PR에서 검증하지 않았다. 오프라인 픽스처만 통과했다.
