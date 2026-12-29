# Jira MCP-backed Create Preview

## Jira MCP Capability

- `jira.search`:
- `jira.create`:
- Project: `RPL`
- Connection Evidence:

## Duplicate Search

- Search Attempted:
- Search Result:
- Duplicate Status:
- Reuse Candidate:
- Search Evidence:

## Target

- Product:
- Primary Repository:
- Area (optional; `Not Verifiable` when absent):
- Assignee:
- Priority:
- Technical Labels:
- Issue Type (name and ID):
- Parent (key, or `none` + one-line reason):
- Related issues to link (key + link type, or `none`):
- Product and Component options (§8.3 only: field ID, option ID, value):
- Not on Create Screen (will not be sent):
- Default unknown (§8.3 only: field ID and handling; Assignee account ID when sent):
- Reporter (§8.3, default unknown: expected login account ID; "로그인 계정으로 Jira가 채움, 생성 뒤 같은 계정인지 확인"):

Bug only (§8.3-X):

- Current behavior / Expected behavior / Reproduction:
- Start Date and basis (사용자 지정 or 등록 요청일):
- Assignee basis (사용자 지정) and looked-up account ID:

All Target values except Technical Labels are minimum Create input,
except Priority when it is not on the live Create screen (RPL-569). Missing,
whitespace-only, or `Not Verifiable` values stop with `Mutation: 0`.

## Ticket Card (optional, RPL-198)

Format source: `docs/harness/communication-spec.md` §4. Provide all four or none.

- one_line (💡 한 줄):
- when_done (✨ 끝나면):
- now (🚦 지금):
- owner_todo (🙋 Owner 할 일):

Description order: card, then the metadata header, then the reading body, then
the 14 Contract fields below (machine contract, folded when a card is present).

## Ticket Contract

### Summary

### Context

### Goal

### Source of Truth

### In Scope

### Out of Scope

### Acceptance Criteria

### Repository

### Base Branch

### Expected Branch Name

### Dependencies

### Verification

### Do Not Touch

### Definition of Done

## Mutation Plan

- Mutation: `0`
- Create Attempted: `false`
- Preview Evidence: No Jira Create call has run.

## Approval Boundary

This Preview needs the user's explicit approval for this current Create Preview.
General agreement, earlier-session approval, Contract edits, `검토해줘`, and
`계속해` are not approval.
